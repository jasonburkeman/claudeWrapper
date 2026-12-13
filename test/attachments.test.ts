import { test } from "node:test";
import assert from "node:assert/strict";
import { AttachmentStore, claudeParts, classify, cleanName, LIMITS, sniffImage } from "../src/attachments.ts";
import { userMessage, type QueryFn } from "../src/session.ts";
import { SessionManager } from "../src/manager.ts";
import { mockQuery, mockSettings } from "../src/mock.ts";
import { startServer } from "../src/server.ts";

mockSettings.delayMs = 0;
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 1)]);
const PDF = Buffer.from("%PDF-1.7\n1 0 obj<<>>endobj\n%%EOF");

test("classify: images by their bytes, PDFs, UTF-8 text; refuses fakes, binaries and oversize files", () => {
  assert.deepEqual(classify("shot.png", PNG), { kind: "image", mime: "image/png" });
  assert.equal(sniffImage(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), "image/jpeg");
  assert.deepEqual(classify("x.pdf", PDF), { kind: "pdf", mime: "application/pdf" });
  assert.deepEqual(classify("notes.md", Buffer.from("# héllo\nworld")), { kind: "text", mime: "text/plain" });
  assert.throws(() => classify("evil.png", Buffer.from("<svg onload=alert(1)>")), /doesn't look like a real PNG/);
  assert.throws(() => classify("a.zip", Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 0])), /only images \(PNG, JPEG, GIF, WebP\), PDFs and text/);
  assert.throws(() => classify("big.png", Buffer.concat([PNG, Buffer.alloc(LIMITS.image)])), /at most 5 MB/);
  assert.throws(() => classify("big.log", Buffer.alloc(LIMITS.text + 1, 97)), /attach at most 512 KB/);
});

test("cleanName drops folders and odd characters", () => {
  assert.equal(cleanName("C:\\Users\\me\\..\\secret<1>.txt"), "secret_1_.txt");
  assert.equal(cleanName("../../etc/passwd"), "passwd");
  assert.equal(cleanName("..."), "file");
});

test("store: add, read back after a 'restart', reject bad ids", () => {
  const a = new AttachmentStore(null);
  const m = a.add("screenshot.png", PNG);
  assert.equal(m.kind, "image");
  const b = new AttachmentStore(a.dir);
  assert.deepEqual(b.read(m.id)!.data, PNG);
  assert.equal(b.get("../../etc/passwd"), null);
  assert.throws(() => a.add("empty.txt", Buffer.alloc(0)), /empty/);
});

test("claudeParts and userMessage: images and PDFs become blocks before the text; text files go in the text", () => {
  const a = new AttachmentStore(null);
  const files = [a.add("s.png", PNG), a.add("r.pdf", PDF), a.add("log.txt", Buffer.from("ERROR 42"))].map((m) => a.read(m.id)!);
  const p = claudeParts(files);
  assert.deepEqual(p.blocks.map((b: any) => b.type), ["image", "document"]);
  assert.equal((p.blocks[0] as any).source.data, PNG.toString("base64"));
  assert.match(p.text, /^<attached-file name="log.txt">\nERROR 42\n<\/attached-file>$/);
  const u = userMessage("what's wrong?", p.blocks) as any;
  assert.deepEqual(u.message.content.map((b: any) => b.type), ["image", "document", "text"]);
  assert.equal((userMessage("plain") as any).message.content, "plain", "no attachments: unchanged");
});

test("manager: a message with attachments reaches Claude as blocks and shows them in the chat", async () => {
  const seen: any[] = [];
  const base = mockQuery();
  const spy: QueryFn = (params) => base({ ...params, prompt: (async function* () { for await (const m of params.prompt) { seen.push(m); yield m; } })() });
  const m = new SessionManager(spy, null, { validatePaths: false, sideClassifier: null });
  const p = m.createProject("app", "/tmp/app", {}, true);
  const s = m.createSession(p.id);
  const img = m.files.add("bug.png", PNG);
  const log = m.files.add("err.log", Buffer.from("TypeError: x is undefined"));
  await m.send(s.id, "", [img.id, log.id]);
  const content = seen[0].message.content;
  assert.deepEqual(content.map((b: any) => b.type), ["image", "text"]);
  assert.match(content[1].text, /^Please look at the attached files\.\n\n<attached-file name="err.log">\nTypeError/);
  const user = m.session(s.id).messages.find((x) => x.role === "user")!;
  assert.equal(user.text, "Please look at the attached files.", "the chat shows what you typed, not the file contents");
  assert.deepEqual(user.attachments!.map((a) => a.name), ["bug.png", "err.log"]);
  await assert.rejects(m.send(s.id, "again", ["00000000-0000-0000-0000-000000000000"]), /no longer available/);
});

test("manager: other-model chats refuse attachments with a way out", async () => {
  const m = new SessionManager(mockQuery(), null, { validatePaths: false, sideClassifier: null });
  const p = m.createProject("app", "/tmp/app", {}, true);
  const s = m.createSession(p.id);
  (m.session(s.id) as any).external = { model: "x/y", label: "Y" };
  const f = m.files.add("a.txt", Buffer.from("hi"));
  assert.throws(() => m.precheck(s.id, [f.id]), /Claude chats only/);
});

test("server: upload, download (images inline, others as downloads), send with attachments", async () => {
  const srv = await startServer({ port: 0, demo: true, storePath: null });
  try {
    const up = async (name: string, body: Buffer) => {
      const r = await fetch(new URL("/api/attachments", srv.url), { method: "POST", headers: { "x-cw-token": srv.token, "x-filename": encodeURIComponent(name), "content-type": "application/octet-stream" }, body });
      return { status: r.status, data: await r.json() as any };
    };
    const img = await up("screen shot.png", PNG);
    assert.equal(img.status, 201);
    assert.equal(img.data.name, "screen shot.png");
    assert.equal((await up("x.exe", Buffer.from([0x4d, 0x5a, 0, 0x90]))).status, 400);
    const noToken = await fetch(new URL("/api/attachments", srv.url), { method: "POST", body: PNG });
    assert.equal(noToken.status, 401);
    const get = await fetch(new URL(`/api/attachments/${img.data.id}?token=${srv.token}`, srv.url));
    assert.equal(get.headers.get("content-type"), "image/png");
    assert.match(get.headers.get("content-disposition")!, /^inline/);
    assert.equal(get.headers.get("x-content-type-options"), "nosniff");
    assert.deepEqual(Buffer.from(await get.arrayBuffer()), PNG);
    const txt = await up("notes.txt", Buffer.from("<script>alert(1)</script>"));
    const t = await fetch(new URL(`/api/attachments/${txt.data.id}?token=${srv.token}`, srv.url));
    assert.match(t.headers.get("content-disposition")!, /^attachment/, "text never renders as a page");
    const state = await (await fetch(new URL("/api/state", srv.url), { headers: { "x-cw-token": srv.token } })).json() as any;
    const send = await fetch(new URL("/api/chat/send", srv.url), { method: "POST", headers: { "x-cw-token": srv.token, "content-type": "application/json" }, body: JSON.stringify({ text: "", projectId: state.projects[0].id, attachments: [img.data.id] }) });
    assert.equal(send.status, 202);
  } finally {
    await srv.close();
  }
});
