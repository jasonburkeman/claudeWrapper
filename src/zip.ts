// Minimal ZIP reader and writer for the claude.ai import/export (src/claudeai.ts). No dependency.
//
// The reader treats the archive as untrusted: it reads only the central directory, never trusts a
// name as a path (callers get names as plain strings and never write them to disk), refuses
// encrypted and ZIP64 entries, and caps entry count, each entry's size and the total it will
// inflate, so a zip bomb fails fast instead of filling memory.

import { deflateRawSync, inflateRawSync } from "node:zlib";

export interface ZipLimits {
  /** Most entries in the central directory. */
  maxEntries: number;
  /** Largest single entry, uncompressed, in bytes. */
  maxEntryBytes: number;
  /** Most bytes all reads together may inflate. */
  maxTotalBytes: number;
}
export const DEFAULT_ZIP_LIMITS: ZipLimits = { maxEntries: 20_000, maxEntryBytes: 300 * 1024 * 1024, maxTotalBytes: 1024 * 1024 * 1024 };

export interface ZipEntry {
  name: string;
  size: number;
  compressedSize: number;
  method: number;
  dir: boolean;
  /** Offset of the local header. */
  offset: number;
}

export class ZipError extends Error {}

export class ZipReader {
  readonly entries: ZipEntry[];
  private inflated = 0;

  constructor(private readonly buf: Buffer, private readonly limits: ZipLimits = DEFAULT_ZIP_LIMITS) {
    this.entries = readCentralDirectory(buf, limits);
  }

  /** An entry's bytes. Throws ZipError on anything odd. */
  read(e: ZipEntry): Buffer {
    if (e.dir) return Buffer.alloc(0);
    if (e.size > this.limits.maxEntryBytes) throw new ZipError(`${e.name} is too large (${mb(e.size)}; the limit is ${mb(this.limits.maxEntryBytes)})`);
    if (this.inflated + e.size > this.limits.maxTotalBytes) throw new ZipError(`the archive unpacks to more than ${mb(this.limits.maxTotalBytes)}`);
    const b = this.buf;
    if (e.offset + 30 > b.length || b.readUInt32LE(e.offset) !== 0x04034b50) throw new ZipError(`bad local header for ${e.name}`);
    const start = e.offset + 30 + b.readUInt16LE(e.offset + 26) + b.readUInt16LE(e.offset + 28);
    const end = start + e.compressedSize;
    if (end > b.length) throw new ZipError(`${e.name} runs past the end of the archive`);
    const raw = b.subarray(start, end);
    let out: Buffer;
    if (e.method === 0) out = Buffer.from(raw);
    else if (e.method === 8) {
      try { out = inflateRawSync(raw, { maxOutputLength: Math.max(e.size, 1) }); } catch (err) { throw new ZipError(`couldn't unpack ${e.name}: ${(err as Error).message}`); }
    } else throw new ZipError(`${e.name} uses an unsupported compression method (${e.method})`);
    if (out.length !== e.size) throw new ZipError(`${e.name} unpacked to the wrong size`);
    this.inflated += out.length;
    return out;
  }
}

function readCentralDirectory(b: Buffer, limits: ZipLimits): ZipEntry[] {
  // End of central directory: last 22 bytes plus up to 64 KB of comment.
  let eocd = -1;
  for (let i = b.length - 22; i >= Math.max(0, b.length - 22 - 0xffff); i--) {
    if (b.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new ZipError("not a zip file");
  const count = b.readUInt16LE(eocd + 10);
  const cdSize = b.readUInt32LE(eocd + 12);
  const cdOffset = b.readUInt32LE(eocd + 16);
  if (count === 0xffff || cdOffset === 0xffffffff) throw new ZipError("this zip uses ZIP64 (over 4 GB or 65,535 files), which isn't supported");
  if (count > limits.maxEntries) throw new ZipError(`the zip has ${count} files; the limit is ${limits.maxEntries}`);
  if (cdOffset + cdSize > b.length) throw new ZipError("the zip's file list is cut off (incomplete download?)");
  const out: ZipEntry[] = [];
  let p = cdOffset;
  for (let i = 0; i < count; i++) {
    if (p + 46 > b.length || b.readUInt32LE(p) !== 0x02014b50) throw new ZipError("the zip's file list is damaged");
    const flags = b.readUInt16LE(p + 8);
    const method = b.readUInt16LE(p + 10);
    const compressedSize = b.readUInt32LE(p + 20);
    const size = b.readUInt32LE(p + 24);
    const nameLen = b.readUInt16LE(p + 28);
    const extraLen = b.readUInt16LE(p + 30);
    const commentLen = b.readUInt16LE(p + 32);
    const offset = b.readUInt32LE(p + 42);
    const name = b.subarray(p + 46, p + 46 + nameLen).toString(flags & 0x800 ? "utf8" : "latin1");
    if (flags & 0x1) throw new ZipError(`${name} is encrypted`);
    if (size === 0xffffffff || compressedSize === 0xffffffff || offset === 0xffffffff) throw new ZipError("this zip uses ZIP64, which isn't supported");
    out.push({ name, size, compressedSize, method, offset, dir: name.endsWith("/") });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

const mb = (n: number) => `${Math.round(n / 1024 / 1024)} MB`;

// ---------- writer ----------

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(data: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** Build a zip from in-memory files. Names use forward slashes and are stored as UTF-8. */
export function writeZip(files: { name: string; data: Buffer }[], when = new Date()): Buffer {
  const dosTime = ((when.getHours() << 11) | (when.getMinutes() << 5) | Math.floor(when.getSeconds() / 2)) & 0xffff;
  const dosDate = (((when.getFullYear() - 1980) << 9) | ((when.getMonth() + 1) << 5) | when.getDate()) & 0xffff;
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const f of files) {
    const name = Buffer.from(f.name, "utf8");
    const crc = crc32(f.data);
    const deflated = deflateRawSync(f.data);
    const useDeflate = deflated.length < f.data.length;
    const body = useDeflate ? deflated : f.data;
    const method = useDeflate ? 8 : 0;
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x800, 6); lh.writeUInt16LE(method, 8);
    lh.writeUInt16LE(dosTime, 10); lh.writeUInt16LE(dosDate, 12); lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(body.length, 18); lh.writeUInt32LE(f.data.length, 22); lh.writeUInt16LE(name.length, 26); lh.writeUInt16LE(0, 28);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0x800, 8); ch.writeUInt16LE(method, 10);
    ch.writeUInt16LE(dosTime, 12); ch.writeUInt16LE(dosDate, 14); ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(body.length, 20); ch.writeUInt32LE(f.data.length, 24); ch.writeUInt16LE(name.length, 28);
    ch.writeUInt32LE(offset, 42);
    locals.push(lh, name, body);
    centrals.push(ch, name);
    offset += 30 + name.length + body.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}
