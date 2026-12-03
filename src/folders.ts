// Folder browser for the "add project" dialog. A browser can't hand a page the real path of a
// folder chosen in a file dialog, so the local server lists folders instead. Read-only, folder
// names only (never file names or contents), and served only behind the per-run token on 127.0.0.1.

import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, parse, resolve } from "node:path";

export interface FolderListing {
  /** Folder being shown, or null for the top level (drives and shortcuts). */
  path: string | null;
  /** Folder one level up, or null at a drive root / top level. */
  parent: string | null;
  folders: { name: string; path: string }[];
  /** Drives and handy starting points. */
  places: { label: string; path: string }[];
  truncated: boolean;
  error: string | null;
}

const MAX = 500;
// Noise nobody picks as a project folder.
const HIDE = new Set(["node_modules", "$recycle.bin", "system volume information", "__pycache__"]);

export function places(): { label: string; path: string }[] {
  const out: { label: string; path: string }[] = [];
  const home = homedir();
  const add = (label: string, p: string) => { if (isDir(p) && !out.some((x) => x.path === p)) out.push({ label, path: p }); };
  add("Home", home);
  for (const sub of ["dev", "source\\repos", "source/repos", "projects", "code", "repos", "Documents"]) add(sub.replace(/\\/g, "/"), join(home, sub));
  if (process.platform === "win32") {
    for (const d of ["C:\\dev", "C:\\src", "C:\\projects", "D:\\dev"]) add(d, d);
    for (let c = 65; c <= 90; c++) { const drive = `${String.fromCharCode(c)}:\\`; add(`Drive ${drive}`, drive); }
  } else {
    add("/", "/");
  }
  return out;
}

export function listFolders(path?: string | null): FolderListing {
  const base: FolderListing = { path: null, parent: null, folders: [], places: places(), truncated: false, error: null };
  if (!path || !path.trim()) return base;
  const abs = resolve(path.trim());
  if (!isDir(abs)) return { ...base, path: abs, parent: parentOf(abs), error: existsSync(abs) ? "not a folder" : "folder not found" };
  let names: string[] = [];
  try {
    names = readdirSync(abs, { withFileTypes: true })
      .filter((e) => e.isDirectory() || (e.isSymbolicLink() && isDir(join(abs, e.name))))
      .map((e) => e.name)
      .filter((n) => !n.startsWith(".") && !HIDE.has(n.toLowerCase()));
  } catch (e) {
    return { ...base, path: abs, parent: parentOf(abs), error: (e as NodeJS.ErrnoException).code === "EPERM" || (e as NodeJS.ErrnoException).code === "EACCES" ? "no permission to open this folder" : String((e as Error).message) };
  }
  names.sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base", numeric: true }));
  return {
    ...base,
    path: abs,
    parent: parentOf(abs),
    folders: names.slice(0, MAX).map((name) => ({ name, path: join(abs, name) })),
    truncated: names.length > MAX,
  };
}

function parentOf(p: string): string | null {
  return parse(p).root === p ? null : dirname(p);
}

function isDir(p: string): boolean {
  try { return statSync(p).isDirectory(); } catch { return false; }
}
