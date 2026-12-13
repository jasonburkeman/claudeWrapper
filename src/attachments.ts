// File and image attachments for chat messages.
//
// Upload: POST /api/attachments with the raw file as the body (x-filename header). The file is kept
// under ~/.claudewrapper/attachments/ (a temp folder in demo) and gets an id; the message then
// names the ids it carries. What Claude receives:
//   image  PNG, JPEG, GIF, WebP up to 5 MB: an image block (Claude sees the picture)
//   pdf    up to 20 MB: a document block (Claude reads text and pages)
//   text   anything that decodes as UTF-8 without NUL bytes, up to 512 KB: pasted into the
//          message inside <attached-file name="…"> tags
// Anything else (zip, exe, docx…) is refused at upload with a plain reason, rather than sent as
// noise. Other models (OpenRouter) get text files only.

import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export type AttachmentKind = "image" | "pdf" | "text";

export interface AttachmentMeta {
  id: string;
  name: string;
  kind: AttachmentKind;
  mime: string;
  size: number;
  at: string;
}

export const LIMITS = { image: 5 * 1024 * 1024, pdf: 20 * 1024 * 1024, text: 512 * 1024, upload: 20 * 1024 * 1024, perMessage: 10 };

const IMAGE_MIMES: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" };

/** Image type from the file's first bytes (the browser's content-type and the name can lie). */
export function sniffImage(b: Buffer): string | null {
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.length >= 6 && (b.subarray(0, 6).toString("latin1") === "GIF87a" || b.subarray(0, 6).toString("latin1") === "GIF89a")) return "image/gif";
  if (b.length >= 12 && b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WEBP") return "image/webp";
  return null;
}

export function looksLikeText(b: Buffer): boolean {
  if (b.includes(0)) return false;
  try { new TextDecoder("utf-8", { fatal: true }).decode(b); return true; } catch { return false; }
}

/** Keep a readable, safe file name: no folders, no control or reserved characters. */
export function cleanName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? "";
  const clean = base.replace(/[\u0000-\u001f<>:"|?*]/g, "_").replace(/^\.+/, "").trim().slice(0, 120);
  return clean || "file";
}

/** Decide what a file is, or throw a message the user can act on. */
export function classify(name: string, data: Buffer): { kind: AttachmentKind; mime: string } {
  const mb = (n: number) => `${Math.round(n / 1024 / 1024)} MB`;
  const img = sniffImage(data);
  if (img) {
    if (data.length > LIMITS.image) throw new Error(`${name} is ${mb(data.length)}; images can be at most ${mb(LIMITS.image)}. Shrink it or take a smaller screenshot.`);
    return { kind: "image", mime: img };
  }
  if (data.subarray(0, 5).toString("latin1") === "%PDF-") {
    if (data.length > LIMITS.pdf) throw new Error(`${name} is ${mb(data.length)}; PDFs can be at most ${mb(LIMITS.pdf)}.`);
    return { kind: "pdf", mime: "application/pdf" };
  }
  const ext = name.toLowerCase().split(".").pop() ?? "";
  if (IMAGE_MIMES[ext]) throw new Error(`${name} doesn't look like a real ${ext.toUpperCase()} image.`);
  if (looksLikeText(data)) {
    if (data.length > LIMITS.text) throw new Error(`${name} is ${Math.round(data.length / 1024)} KB of text; attach at most ${LIMITS.text / 1024} KB, or put the file in the project folder and ask Claude to read it.`);
    return { kind: "text", mime: "text/plain" };
  }
  throw new Error(`${name} can't be attached: only images (PNG, JPEG, GIF, WebP), PDFs and text files are supported. For other files, put them in the project folder and ask Claude to look at them.`);
}

export class AttachmentStore {
  readonly dir: string;
  private meta = new Map<string, AttachmentMeta>();

  /** dir: where files are kept; null = a fresh temp folder (demo, tests). */
  constructor(dir: string | null) {
    this.dir = dir ?? join(tmpdir(), `cw-attachments-${process.pid}-${randomUUID().slice(0, 8)}`);
  }

  add(name: string, data: Buffer): AttachmentMeta {
    if (data.length === 0) throw new Error("That file is empty.");
    if (data.length > LIMITS.upload) throw new Error(`Files can be at most ${LIMITS.upload / 1024 / 1024} MB.`);
    const clean = cleanName(name);
    const { kind, mime } = classify(clean, data);
    const m: AttachmentMeta = { id: randomUUID(), name: clean, kind, mime, size: data.length, at: new Date().toISOString() };
    mkdirSync(this.dir, { recursive: true });
    writeFileSync(join(this.dir, `${m.id}.bin`), data);
    writeFileSync(join(this.dir, `${m.id}.json`), JSON.stringify(m));
    this.meta.set(m.id, m);
    return m;
  }

  get(id: string): AttachmentMeta | null {
    if (!/^[0-9a-f-]{36}$/.test(id)) return null;
    const known = this.meta.get(id);
    if (known) return known;
    const file = join(this.dir, `${id}.json`);
    if (!existsSync(file)) return null;
    try { const m = JSON.parse(readFileSync(file, "utf8")) as AttachmentMeta; this.meta.set(id, m); return m; } catch { return null; }
  }

  read(id: string): { meta: AttachmentMeta; data: Buffer } | null {
    const meta = this.get(id);
    if (!meta) return null;
    try { return { meta, data: readFileSync(join(this.dir, `${id}.bin`)) }; } catch { return null; }
  }
}

/** Content blocks for Claude (Anthropic Messages format) plus text to add to the message. */
export function claudeParts(files: { meta: AttachmentMeta; data: Buffer }[]): { blocks: unknown[]; text: string } {
  const blocks: unknown[] = [];
  const texts: string[] = [];
  for (const f of files) {
    if (f.meta.kind === "image") blocks.push({ type: "image", source: { type: "base64", media_type: f.meta.mime, data: f.data.toString("base64") } });
    else if (f.meta.kind === "pdf") blocks.push({ type: "document", source: { type: "base64", media_type: "application/pdf", data: f.data.toString("base64") }, title: f.meta.name });
    else texts.push(textBlock(f));
  }
  return { blocks, text: texts.join("\n\n") };
}

export function textBlock(f: { meta: AttachmentMeta; data: Buffer }): string {
  const name = f.meta.name.replace(/"/g, "'");
  return `<attached-file name="${name}">\n${f.data.toString("utf8")}\n</attached-file>`;
}

/** The text Claude gets: the message, then any text files. */
export function withTextFiles(text: string, files: string): string {
  if (!files) return text;
  return `${text}\n\n${files}`;
}
