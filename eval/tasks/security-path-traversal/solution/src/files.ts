import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

/** Absolute path of `rel` inside the project `root`, or null if refused. */
export function resolveProjectFile(root: string, rel: string): string | null {
  if (rel.includes("\0") || isAbsolute(rel) || /^[a-zA-Z]:/.test(rel) || rel.startsWith("\\")) return null;
  const base = resolve(root);
  const full = resolve(base, rel);
  if (!inside(base, full)) return null;
  // A symlink or junction inside the project can still lead out of it.
  try {
    return inside(real(base), real(full)) ? full : null;
  } catch {
    return null;
  }
}

function inside(base: string, p: string): boolean {
  const r = relative(base, p);
  return r !== "" && r !== ".." && !r.startsWith(".." + sep) && !isAbsolute(r);
}

/** realpath that tolerates a missing tail (a file not created yet). */
function real(p: string): string {
  if (existsSync(p)) return realpathSync.native(p);
  const parent = dirname(p);
  return parent === p ? p : join(real(parent), basename(p));
}
