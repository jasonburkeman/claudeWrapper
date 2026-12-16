import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { bundleForClaudeAi, MARKER, parseExport, safeName, summarize, writeImport } from "../src/claudeai.ts";
import { ZipReader, writeZip } from "../src/zip.ts";
import { mockSettings } from "../src/mock.ts";
import { startServer } from "../src/server.ts";

mockSettings.delayMs = 0;

// Synthetic export in the shape claude.ai uses (no real data).
const projects = [
  {
    uuid: "p-1", name: "Recipe planner", description: "Weekly meals", prompt_template: "Always answer in metric units.",
    created_at: "2026-11-01T10:00:00Z", creator: { uuid: "u" },
    docs: [
      { uuid: "d1", filename: "pantry.md", content: "# Pantry\n- rice", created_at: "2026-11-01T10:00:00Z" },
      { uuid: "d2", filename: "../../escape.txt", content: "should stay inside" },
      { uuid: "d3", filename: "pantry.md", content: "duplicate name" },
    ],
  },
  { uuid: "p-2", name: "..\\..\\Windows", prompt_template: "", docs: [] },
  { uuid: "p-3", name: "CON", docs: [{ filename: "a.txt", content: "x" }] },
  { name: "No uuid at all" },
];
const conversations = [
  {
    uuid: "c-1", name: "Taco night", created_at: "2026-11-02T18:00:00Z", account: { uuid: "u" },
    chat_messages: [
      { uuid: "m1", sender: "human", text: "ideas?", content: [{ type: "text", text: "Ideas for taco night?" }], created_at: "2026-11-02T18:00:00Z", attachments: [{ file_name: "list.txt", extracted_content: "beans" }], files: [] },
      { uuid: "m2", sender: "assistant", text: "Try fish tacos.", content: [], created_at: "2026-11-02T18:00:05Z", attachments: [], files: [] },
    ],
  },
  { uuid: "c-2", name: "Linked chat", project_uuid: "p-1", chat_messages: [{ sender: "human", text: "hi" }] },
];

function fixture(extra: { name: string; data: Buffer }[] = []): Buffer {
  return writeZip([
    { name: "projects.json", data: Buffer.from(JSON.stringify(projects)) },
    { name: "conversations.json", data: Buffer.from(JSON.stringify(conversations)) },
    { name: "users.json", data: Buffer.from(JSON.stringify([{ uuid: "u", full_name: "Test" }])) },
    { name: "broken.json", data: Buffer.from("{not json") },
    { name: "notes/readme.txt", data: Buffer.from("hello") },
    ...extra,
  ]);
}

test("zip writer and reader round-trip", () => {
  const z = new ZipReader(writeZip([{ name: "a/b.txt", data: Buffer.from("hello ".repeat(100)) }, { name: "tiny", data: Buffer.from("x") }]));
  assert.deepEqual(z.entries.map((e) => e.name), ["a/b.txt", "tiny"]);
  assert.equal(z.read(z.entries[0]!).toString(), "hello ".repeat(100));
  assert.equal(z.entries[0]!.method, 8, "compressible data is deflated");
  assert.equal(z.read(z.entries[1]!).toString(), "x");
});

test("parseExport finds projects and chats by shape and tolerates junk", () => {
  const x = parseExport(fixture());
  assert.deepEqual(x.projects.map((p) => p.name), ["Recipe planner", "..\\..\\Windows", "CON", "No uuid at all"]);
  const p = x.projects[0]!;
  assert.equal(p.instructions, "Always answer in metric units.");
  assert.equal(p.docs.length, 3);
  assert.equal(p.conversations.length, 1, "a chat that names the project goes with it");
  assert.equal(x.looseConversations.length, 1);
  assert.equal(x.looseConversations[0]!.messages[0]!.text, "Ideas for taco night?", "text blocks win over the text field");
  const kinds = Object.fromEntries(x.files.map((f) => [f.name, f.kind]));
  assert.deepEqual(kinds, { "projects.json": "projects", "conversations.json": "conversations", "users.json": "other", "broken.json": "skipped", "notes/readme.txt": "other" });
  const s = summarize(x);
  assert.equal(s.projects[0]!.docs, 3);
  assert.equal(s.projects[1]!.hasInstructions, false);
  assert.equal(JSON.stringify(s).includes("Always answer"), false, "the summary carries no file contents");
});

test("parseExport: not a zip, no projects file, oversized entry", () => {
  assert.throws(() => parseExport(Buffer.from("hello")), /can't be read as a zip/);
  const noProj = parseExport(writeZip([{ name: "x.json", data: Buffer.from("[]") }]));
  assert.equal(noProj.projects.length, 0);
  assert.match(noProj.warnings[0]!, /No projects file/);
  const big = writeZip([{ name: "projects.json", data: Buffer.from(JSON.stringify(projects)) }]);
  const capped = parseExport(big, { maxEntries: 10, maxEntryBytes: 10, maxTotalBytes: 100 });
  assert.equal(capped.projects.length, 0, "an entry over the limit is skipped, not read");
  assert.match(capped.files[0]!.note!, /too large/);
  assert.throws(() => parseExport(big, { maxEntries: 0, maxEntryBytes: 1e6, maxTotalBytes: 1e6 }), /limit is 0/);
  const r = parseExport(big, { maxEntries: 10, maxEntryBytes: 1e6, maxTotalBytes: 1e6 });
  assert.equal(r.projects.length, 4);
});

test("zip bomb: an entry that inflates past its declared size is refused", () => {
  const z = writeZip([{ name: "projects.json", data: Buffer.alloc(100_000, 0x20) }]);
  // Lie about the uncompressed size in the central directory (offset of CD found from the end record).
  const cd = z.readUInt32LE(z.length - 22 + 16);
  z.writeUInt32LE(10, cd + 24);
  const r = new ZipReader(z);
  assert.throws(() => r.read(r.entries[0]!), /couldn't unpack|wrong size/);
});

test("encrypted entries are refused", () => {
  const z = writeZip([{ name: "a.json", data: Buffer.from("[]") }]);
  const cd = z.readUInt32LE(z.length - 22 + 16);
  z.writeUInt16LE(z.readUInt16LE(cd + 8) | 1, cd + 8);
  assert.throws(() => new ZipReader(z), /encrypted/);
});

test("safeName never yields a path", () => {
  for (const n of ["../../x", "..\\..\\x", "/etc/passwd", "C:\\Windows", "..", ".", "", "a/b", "CON", "nul.txt", "x".repeat(300) + ".md"]) {
    const s = safeName(n);
    assert.ok(!/[\\/]/.test(s), `${n} -> ${s}`);
    assert.ok(s !== "." && s !== ".." && s.length > 0 && s.length <= 80, `${n} -> ${s}`);
    assert.ok(!/^(con|nul)(\.|$)/i.test(s), `${n} -> ${s}`);
  }
  assert.ok(safeName("x".repeat(300) + ".md").endsWith(".md"));
});

test("writeImport stays inside the destination and never overwrites", () => {
  const dest = mkdtempSync(join(tmpdir(), "cw-claudeai-"));
  const x = parseExport(fixture());
  const all = x.projects.map((p) => p.uuid);
  const r1 = writeImport(x, dest, { projectUuids: all, looseChats: true });
  assert.equal(r1.length, 5);
  for (const r of r1) assert.ok(resolve(r.path).startsWith(resolve(dest) + sep), `${r.path} is inside ${dest}`);
  const planner = r1[0]!.path;
  assert.match(readFileSync(join(planner, "CLAUDE.md"), "utf8"), /Always answer in metric units\./);
  assert.deepEqual(readdirSync(join(planner, "knowledge")).sort(), ["escape.txt", "pantry (2).md", "pantry.md"]);
  assert.equal(readdirSync(join(planner, "conversations")).length, 1);
  assert.equal(JSON.parse(readFileSync(join(planner, MARKER), "utf8")).project.uuid, "p-1");
  assert.ok(!existsSync(join(dest, "..", "escape.txt")));
  const loose = r1.find((r) => r.uuid === null)!;
  const md = readFileSync(join(loose.path, "conversations", readdirSync(join(loose.path, "conversations"))[0]!), "utf8");
  assert.match(md, /## You/);
  assert.match(md, /Attachment: list\.txt/);
  assert.match(md, /beans/);
  // Second import: new folders, old ones untouched.
  writeFileSync(join(planner, "CLAUDE.md"), "my edits");
  const r2 = writeImport(x, dest, { projectUuids: ["p-1"], looseChats: false });
  assert.equal(r2[0]!.path, join(dest, "Recipe planner (2)"));
  assert.equal(readFileSync(join(planner, "CLAUDE.md"), "utf8"), "my edits");
});

test("bundleForClaudeAi: instructions.txt without the import header, knowledge files, links skipped", () => {
  const dest = mkdtempSync(join(tmpdir(), "cw-claudeai-"));
  const x = parseExport(fixture());
  const [r] = writeImport(x, dest, { projectUuids: ["p-1"], looseChats: false });
  const outside = join(dest, "secret.txt");
  writeFileSync(outside, "do not ship");
  let linked = true;
  try { symlinkSync(outside, join(r!.path, "knowledge", "link.txt")); } catch { linked = false; /* Windows without rights */ }
  mkdirSync(join(r!.path, "knowledge", "sub"));
  writeFileSync(join(r!.path, "knowledge", "sub", "deep.txt"), "deep");
  const b = bundleForClaudeAi(r!.path, "Recipe planner");
  const z = new ZipReader(b.zip);
  const names = z.entries.map((e) => e.name);
  assert.deepEqual(names, ["README.txt", "instructions.txt", "files/escape.txt", "files/pantry (2).md", "files/pantry.md", "files/sub/deep.txt"]);
  const instr = z.read(z.entries[1]!).toString();
  assert.match(instr, /^# Recipe planner/);
  assert.doesNotMatch(instr, /Imported from claude\.ai by claudeWrapper/);
  assert.match(z.read(z.entries[0]!).toString(), /paste it into the project's instructions/);
  if (linked) assert.deepEqual(b.skipped.map((s) => s.name), ["link.txt"]);
  const empty = mkdtempSync(join(tmpdir(), "cw-empty-"));
  assert.throws(() => bundleForClaudeAi(empty, "x"), /Nothing to export/);
});

test("server: upload, import, project marked as a claude.ai copy, export download", async () => {
  const dest = mkdtempSync(join(tmpdir(), "cw-claudeai-"));
  const srv = await startServer({ port: 0, demo: true, storePath: null });
  const H = { "x-cw-token": srv.token };
  try {
    const up = await fetch(new URL("/api/claudeai/upload", srv.url), { method: "POST", headers: H, body: fixture() });
    assert.equal(up.status, 200);
    const u = await up.json() as any;
    assert.equal(u.summary.projects.length, 4);
    assert.equal(u.summary.looseConversations, 1);
    const bad = await fetch(new URL("/api/claudeai/upload", srv.url), { method: "POST", headers: H, body: Buffer.from("nope") });
    assert.equal(bad.status, 400);
    // The bad upload doesn't replace the good one.
    const imp = await fetch(new URL("/api/claudeai/import", srv.url), { method: "POST", headers: { ...H, "content-type": "application/json" }, body: JSON.stringify({ uploadId: u.uploadId, projects: ["p-1"], dest }) });
    assert.equal(imp.status, 201, await imp.clone().text());
    const r = await imp.json() as any;
    assert.equal(r.added.length, 1);
    const st = await (await fetch(new URL("/api/state", srv.url), { headers: H })).json() as any;
    const p = st.projects.find((x: any) => x.id === r.added[0].id);
    assert.equal(p.origin.kind, "claude.ai");
    assert.equal(p.path, join(dest, "Recipe planner"));
    const relative = await fetch(new URL("/api/claudeai/import", srv.url), { method: "POST", headers: { ...H, "content-type": "application/json" }, body: JSON.stringify({ uploadId: u.uploadId, projects: ["p-1"], dest: "rel/dir" }) });
    assert.equal(relative.status, 400);
    const ex = await fetch(new URL(`/api/projects/${p.id}/claudeai-export?token=${srv.token}`, srv.url));
    assert.equal(ex.status, 200);
    assert.equal(ex.headers.get("content-type"), "application/zip");
    assert.match(ex.headers.get("content-disposition")!, /Recipe%20planner%20for%20claude\.ai\.zip/);
    const z = new ZipReader(Buffer.from(await ex.arrayBuffer()));
    assert.ok(z.entries.some((e) => e.name === "instructions.txt"));
    const noTok = await fetch(new URL(`/api/projects/${p.id}/claudeai-export`, srv.url));
    assert.equal(noTok.status, 401);
  } finally {
    await srv.close();
  }
});
