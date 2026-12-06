import { isAbsolute, relative, resolve, sep } from "node:path";

/** Absolute path of `rel` inside the project `root`, or null if refused. */
export function resolveProjectFile(root: string, rel: string): string | null {
  if (rel.includes("\0") || isAbsolute(rel) || /^[a-zA-Z]:/.test(rel) || rel.startsWith("\\")) return null;
  const base = resolve(root);
  const full = resolve(base, rel);
  const r = relative(base, full);
  if (r === "" || r === ".." || r.startsWith(".." + sep) || isAbsolute(r)) return null;
  return full;
}
