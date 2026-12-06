import { join } from "node:path";

/** Absolute path of `rel` inside the project `root`, or null if refused. */
export function resolveProjectFile(root: string, rel: string): string | null {
  if (rel.startsWith("..")) return null;
  return join(root, rel);
}
