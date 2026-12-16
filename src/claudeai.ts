// claude.ai import and export (one-way copies, both directions).
//
// Import reads the official data export (claude.ai > Settings > Privacy > Export data: a zip with
// projects.json, conversations.json, users.json, memories.json, as of Dec 2026). Files are found by
// the shape of their JSON, not their names, and missing fields are tolerated, because the layout is
// not documented and may change. Each picked project becomes a new folder:
//
//   <name>/CLAUDE.md                 the project's instructions (Claude Code reads this file itself)
//   <name>/knowledge/<file>          the project's knowledge files
//   <name>/conversations/<chat>.md   chats that name this project (current exports don't link them)
//   <name>/.claude-ai-import.json    where the copy came from
//
// It's a snapshot: nothing is ever sent back to claude.ai. Nothing in the zip is used as a path:
// every name is cleaned to one safe file-name segment, and existing folders are never overwritten.
//
// Export goes the other way by hand: a zip with the instructions as one text file plus the
// knowledge files, ready to paste and upload into a claude.ai project. No claude.ai endpoint,
// cookie or token is touched in either direction.

import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ZipError, ZipReader, writeZip, type ZipLimits } from "./zip.js";

export const MARKER = ".claude-ai-import.json";
const HEADER = "<!-- Imported from claude.ai by claudeWrapper. Edit freely: this is a local copy, nothing syncs back. -->";

export interface ImportedDoc { filename: string; content: string }
export interface ImportedProject {
  uuid: string;
  name: string;
  description: string;
  instructions: string;
  docs: ImportedDoc[];
  createdAt: string | null;
  conversations: ImportedConversation[];
}
export interface ImportedMessage { sender: string; text: string; at: string | null; attachments: { name: string; content: string }[] }
export interface ImportedConversation { uuid: string; name: string; createdAt: string | null; projectUuid: string | null; messages: ImportedMessage[] }

export interface ExportFile { name: string; size: number; kind: "projects" | "conversations" | "other" | "skipped"; note?: string }
export interface ParsedExport {
  projects: ImportedProject[];
  /** Chats not tied to any project in the export. */
  looseConversations: ImportedConversation[];
  files: ExportFile[];
  warnings: string[];
}

/** Summary for the UI: no file contents, only names and counts. */
export interface ExportSummary {
  projects: { uuid: string; name: string; description: string; hasInstructions: boolean; docs: number; docBytes: number; conversations: number; createdAt: string | null }[];
  looseConversations: number;
  files: ExportFile[];
  warnings: string[];
}

const JSON_LIMIT = 300 * 1024 * 1024;
const ATTACHMENT_TEXT_LIMIT = 100_000;

export function parseExport(zip: Buffer, limits?: ZipLimits): ParsedExport {
  let reader: ZipReader;
  try { reader = new ZipReader(zip, limits); } catch (e) { throw new ZipError(e instanceof ZipError ? `That file can't be read as a zip: ${e.message}` : String(e)); }
  const files: ExportFile[] = [];
  const warnings: string[] = [];
  const projects: ImportedProject[] = [];
  const conversations: ImportedConversation[] = [];
  for (const e of reader.entries) {
    if (e.dir) continue;
    const base = e.name.split("/").pop() ?? e.name;
    if (!/\.json$/i.test(base) || base.startsWith("._") || e.name.startsWith("__MACOSX/")) { files.push({ name: e.name, size: e.size, kind: "other" }); continue; }
    if (e.size > JSON_LIMIT) { files.push({ name: e.name, size: e.size, kind: "skipped", note: "too large to read" }); continue; }
    let data: unknown;
    try {
      data = JSON.parse(reader.read(e).toString("utf8").replace(/^﻿/, ""));
    } catch (err) {
      files.push({ name: e.name, size: e.size, kind: "skipped", note: err instanceof ZipError ? err.message : "not valid JSON" });
      continue;
    }
    const kind = classify(data);
    if (kind === "projects") { const got = listOf(data, "projects").map(toProject).filter((p): p is ImportedProject => p !== null); projects.push(...got); files.push({ name: e.name, size: e.size, kind, note: `${got.length} project${got.length === 1 ? "" : "s"}` }); }
    else if (kind === "conversations") { const got = listOf(data, "conversations").map(toConversation).filter((c): c is ImportedConversation => c !== null); conversations.push(...got); files.push({ name: e.name, size: e.size, kind, note: `${got.length} chat${got.length === 1 ? "" : "s"}` }); }
    else files.push({ name: e.name, size: e.size, kind: "other" });
  }
  if (!files.some((f) => f.kind === "projects")) warnings.push("No projects file found. Is this the zip from claude.ai > Settings > Privacy > Export data?");
  // Same project listed twice (two JSON files): keep the first.
  const seen = new Set<string>();
  const unique = projects.filter((p) => (seen.has(p.uuid) ? false : (seen.add(p.uuid), true)));
  const byUuid = new Map(unique.map((p) => [p.uuid, p]));
  const loose: ImportedConversation[] = [];
  for (const c of conversations) {
    const p = c.projectUuid ? byUuid.get(c.projectUuid) : undefined;
    if (p) p.conversations.push(c); else loose.push(c);
  }
  return { projects: unique, looseConversations: loose, files, warnings };
}

export function summarize(x: ParsedExport): ExportSummary {
  return {
    projects: x.projects.map((p) => ({
      uuid: p.uuid, name: p.name, description: p.description.slice(0, 300), hasInstructions: Boolean(p.instructions.trim()),
      docs: p.docs.length, docBytes: p.docs.reduce((n, d) => n + Buffer.byteLength(d.content), 0), conversations: p.conversations.length, createdAt: p.createdAt,
    })),
    looseConversations: x.looseConversations.length,
    files: x.files,
    warnings: x.warnings,
  };
}

function classify(v: unknown): "projects" | "conversations" | null {
  const items = Array.isArray(v) ? v : listOf(v, "projects").length ? listOf(v, "projects") : listOf(v, "conversations");
  const objs = items.filter(isObj).slice(0, 20);
  if (!objs.length) return null;
  if (objs.some((o) => Array.isArray(o.chat_messages))) return "conversations";
  if (objs.some((o) => "prompt_template" in o || Array.isArray(o.docs))) return "projects";
  return null;
}

function listOf(v: unknown, key: string): unknown[] {
  if (Array.isArray(v)) return v;
  if (isObj(v) && Array.isArray(v[key])) return v[key] as unknown[];
  return [];
}

function toProject(v: unknown, i: number): ImportedProject | null {
  if (!isObj(v)) return null;
  const docs = (Array.isArray(v.docs) ? v.docs : []).filter(isObj).map((d, j) => ({ filename: s(d.filename) || s(d.file_name) || s(d.name) || `file-${j + 1}.txt`, content: s(d.content) }));
  return {
    uuid: s(v.uuid) || s(v.id) || `project-${i + 1}`,
    name: s(v.name).trim() || `Untitled project ${i + 1}`,
    description: s(v.description),
    instructions: s(v.prompt_template) || s(v.instructions) || s(v.custom_instructions),
    docs,
    createdAt: s(v.created_at) || null,
    conversations: [],
  };
}

function toConversation(v: unknown, i: number): ImportedConversation | null {
  if (!isObj(v)) return null;
  const proj = isObj(v.project) ? s(v.project.uuid) : "";
  const messages = (Array.isArray(v.chat_messages) ? v.chat_messages : []).filter(isObj).map((m): ImportedMessage => {
    const blocks = Array.isArray(m.content) ? m.content.filter(isObj) : [];
    const fromBlocks = blocks.filter((b) => b.type === "text" && typeof b.text === "string").map((b) => b.text as string).join("\n\n");
    const attachments = [...(Array.isArray(m.attachments) ? m.attachments : []), ...(Array.isArray(m.files) ? m.files : [])].filter(isObj)
      .map((a) => ({ name: s(a.file_name) || s(a.name) || "file", content: s(a.extracted_content).slice(0, ATTACHMENT_TEXT_LIMIT) }));
    return { sender: s(m.sender) || "unknown", text: fromBlocks || s(m.text), at: s(m.created_at) || null, attachments };
  });
  return { uuid: s(v.uuid) || `chat-${i + 1}`, name: s(v.name).trim() || "Untitled chat", createdAt: s(v.created_at) || null, projectUuid: s(v.project_uuid) || proj || null, messages };
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const s = (v: unknown): string => (typeof v === "string" ? v : "");

// ---------- writing folders ----------

const RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i;

/** One safe file or folder name segment (Windows rules, which are the strictest). Never a path. */
export function safeName(name: string, fallback = "untitled"): string {
  let n = name.normalize("NFC").replace(/[\\/:*?"<>|\u0000-\u001f]+/g, " ").replace(/\s+/g, " ").trim();
  n = n.replace(/^[. ]+/, "").replace(/[. ]+$/, "");
  if (n.length > 80) {
    const dot = n.lastIndexOf(".");
    const ext = dot > 0 && n.length - dot <= 10 ? n.slice(dot) : "";
    n = n.slice(0, 80 - ext.length).trim() + ext;
  }
  if (!n || n === "." || n === "..") n = fallback;
  if (RESERVED.test(n)) n = `_${n}`;
  return n;
}

function unique(name: string, taken: (n: string) => boolean): string {
  if (!taken(name)) return name;
  const dot = name.lastIndexOf(".");
  const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
  for (let i = 2; i < 1000; i++) { const n = `${stem} (${i})${ext}`; if (!taken(n)) return n; }
  throw new Error(`too many files named ${name}`);
}

export function conversationMarkdown(c: ImportedConversation): string {
  const out = [`# ${c.name}`, "", `- Imported from claude.ai${c.createdAt ? ` · started ${c.createdAt.slice(0, 16).replace("T", " ")} UTC` : ""}`, ""];
  for (const m of c.messages) {
    out.push(`## ${m.sender === "human" ? "You" : m.sender === "assistant" ? "Claude" : m.sender}${m.at ? ` · ${m.at.slice(0, 16).replace("T", " ")}` : ""}`, "", m.text || "_(no text)_", "");
    for (const a of m.attachments) {
      out.push(`<details><summary>Attachment: ${a.name}</summary>`, "", a.content ? "```\n" + a.content.replace(/```/g, "ˋˋˋ") + "\n```" : "_(content not in the export)_", "", "</details>", "");
    }
  }
  return out.join("\n");
}

export interface ImportResult { name: string; uuid: string | null; path: string; files: number }

/**
 * Write the picked projects (and, if asked, every loose chat into one folder) under destRoot.
 * New folders only: a name already taken gets " (2)" and so on.
 */
export function writeImport(x: ParsedExport, destRoot: string, pick: { projectUuids: string[]; looseChats: boolean }, now = new Date()): ImportResult[] {
  mkdirSync(destRoot, { recursive: true });
  const results: ImportResult[] = [];
  const want = new Set(pick.projectUuids);
  const newFolder = (name: string) => {
    const folder = unique(safeName(name, "claude.ai project"), (n) => existsSync(join(destRoot, n)));
    const dir = join(destRoot, folder);
    mkdirSync(dir);
    return dir;
  };
  const marker = (dir: string, extra: Record<string, unknown>) =>
    writeFileSync(join(dir, MARKER), JSON.stringify({ source: "claude.ai data export", importedAt: now.toISOString(), oneWay: true, ...extra }, null, 2));
  const writeChats = (dir: string, chats: ImportedConversation[]) => {
    if (!chats.length) return 0;
    const cdir = join(dir, "conversations");
    mkdirSync(cdir);
    const used = new Set<string>();
    for (const c of chats) {
      const n = unique(safeName(`${(c.createdAt ?? "").slice(0, 10)} ${c.name}`.trim(), "chat") + ".md", (x) => used.has(x.toLowerCase()));
      used.add(n.toLowerCase());
      writeFileSync(join(cdir, n), conversationMarkdown(c));
    }
    return chats.length;
  };
  for (const p of x.projects) {
    if (!want.has(p.uuid)) continue;
    const dir = newFolder(p.name);
    let files = 0;
    const lines = [HEADER, "", `# ${p.name}`, ""];
    if (p.description.trim()) lines.push(p.description.trim(), "");
    lines.push("## Instructions", "", p.instructions.trim() || "_(this project had no instructions)_", "");
    if (p.docs.length) lines.push("## Knowledge files", "", "The project's knowledge files are in `knowledge/` next to this file. Read them when they're relevant.", "");
    writeFileSync(join(dir, "CLAUDE.md"), lines.join("\n"));
    files++;
    if (p.docs.length) {
      const kdir = join(dir, "knowledge");
      mkdirSync(kdir);
      const used = new Set<string>();
      for (const d of p.docs) {
        const n = unique(safeName(d.filename, "file.txt"), (x) => used.has(x.toLowerCase()));
        used.add(n.toLowerCase());
        writeFileSync(join(kdir, n), d.content);
        files++;
      }
    }
    files += writeChats(dir, p.conversations);
    marker(dir, { project: { uuid: p.uuid, name: p.name, createdAt: p.createdAt } });
    results.push({ name: p.name, uuid: p.uuid, path: dir, files });
  }
  if (pick.looseChats && x.looseConversations.length) {
    const dir = newFolder("claude.ai chats");
    const files = writeChats(dir, x.looseConversations);
    writeFileSync(join(dir, "CLAUDE.md"), [HEADER, "", "# claude.ai chats", "", "Past claude.ai conversations, one Markdown file each, in `conversations/`. Search them when asked about earlier work.", ""].join("\n"));
    marker(dir, { chats: files });
    results.push({ name: "claude.ai chats", uuid: null, path: dir, files: files + 1 });
  }
  return results;
}

// ---------- export for claude.ai ----------

/** claude.ai's per-file upload limit [stale-able: 30 MB as of Dec 2026]. Bigger files are left out and listed. */
export const CLAUDE_AI_FILE_LIMIT = 30 * 1024 * 1024;
const EXPORT_TOTAL_LIMIT = 200 * 1024 * 1024;

export interface ProjectBundle { zip: Buffer; instructions: boolean; files: string[]; skipped: { name: string; why: string }[] }

/**
 * Zip a project for claude.ai: instructions.txt (from CLAUDE.md, the import header removed) plus
 * every file under knowledge/. Reads only those two places; never follows links out of the folder.
 */
export function bundleForClaudeAi(projectDir: string, projectName: string, now = new Date()): ProjectBundle {
  const out: { name: string; data: Buffer }[] = [];
  const files: string[] = [];
  const skipped: { name: string; why: string }[] = [];
  let instructions = false;
  const claudeMd = join(projectDir, "CLAUDE.md");
  if (isFile(claudeMd)) {
    const text = readFileSync(claudeMd, "utf8").replace(HEADER, "").replace(/^\s+/, "");
    out.push({ name: "instructions.txt", data: Buffer.from(text, "utf8") });
    instructions = true;
  }
  let total = 0;
  const walk = (dir: string, rel: string, depth: number) => {
    if (depth > 8) return;
    let names: string[] = [];
    try { names = readdirSync(dir).sort(); } catch { return; }
    for (const n of names) {
      const full = join(dir, n);
      const r = rel ? `${rel}/${n}` : n;
      let st;
      try { st = lstatSync(full); } catch { continue; }
      if (st.isSymbolicLink()) { skipped.push({ name: r, why: "link (not followed)" }); continue; }
      if (st.isDirectory()) { walk(full, r, depth + 1); continue; }
      if (!st.isFile()) continue;
      if (st.size > CLAUDE_AI_FILE_LIMIT) { skipped.push({ name: r, why: `over claude.ai's ${CLAUDE_AI_FILE_LIMIT / 1024 / 1024} MB per-file limit` }); continue; }
      if (total + st.size > EXPORT_TOTAL_LIMIT) { skipped.push({ name: r, why: "bundle already at 200 MB" }); continue; }
      total += st.size;
      out.push({ name: `files/${r}`, data: readFileSync(full) });
      files.push(r);
    }
  };
  const kdir = join(projectDir, "knowledge");
  if (isDir(kdir)) walk(kdir, "", 0);
  if (!instructions && !files.length) throw new Error("Nothing to export: this project has no CLAUDE.md and no knowledge/ folder. Put the instructions in CLAUDE.md and the files you want on claude.ai in knowledge/.");
  const readme = [
    `${projectName}: export for claude.ai (${now.toISOString().slice(0, 10)})`,
    "",
    "claude.ai has no import, so this goes in by hand:",
    "1. On claude.ai, open Projects and create a project (or open the one you want to update).",
    instructions ? "2. Open instructions.txt, copy all of it, and paste it into the project's instructions (Set project instructions)." : "2. (No CLAUDE.md in this project, so there are no instructions to paste.)",
    files.length ? "3. Upload everything in the files folder to the project's knowledge (the + button under Project knowledge)." : "3. (No knowledge/ folder, so there are no files to upload.)",
    "",
    "This is a copy. Later edits on either side don't sync.",
    skipped.length ? `\nLeft out:\n${skipped.map((x) => `- ${x.name}: ${x.why}`).join("\n")}` : "",
  ].join("\n");
  out.unshift({ name: "README.txt", data: Buffer.from(readme, "utf8") });
  return { zip: writeZip(out, now), instructions, files, skipped };
}

const isFile = (p: string) => { try { return lstatSync(p).isFile(); } catch { return false; } };
const isDir = (p: string) => { try { return lstatSync(p).isDirectory(); } catch { return false; } };
