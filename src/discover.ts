// Read-only discovery of existing Claude Code projects and sessions on this machine.
// Nothing here writes to Claude Code's files.
//
// Three sources, merged by folder:
//   1. Session files: <config>/projects/<encoded>/<id>.jsonl, read directly. The folder comes from
//      the "cwd" recorded inside the file, because the encoded directory name is lossy
//      (C:\dev\my-app and C:\dev\my\app encode the same way).
//   2. The Agent SDK's listSessions(), for titles and archived flags.
//   3. The "projects" map in .claude.json: every folder Claude Code was opened in, including ones
//      whose session files were deleted by Claude Code's cleanup (30 days by default).
// <config> is CLAUDE_CONFIG_DIR when set, plus ~/.claude (both are scanned).

import { existsSync, openSync, readSync, closeSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { listSessions, type SDKSessionInfo } from "@anthropic-ai/claude-agent-sdk";

export interface DiscoveredSession {
  sessionId: string;
  title: string;
  lastModified: number;
  createdAt: number | null;
  gitBranch: string | null;
  /** Started from a script, the SDK, the desktop app, etc. rather than the terminal. */
  entrypoint?: string | null;
}

export interface DiscoveredProject {
  path: string;
  name: string;
  sessionCount: number;
  lastModified: number;
  sessions: DiscoveredSession[];
  /** false when the folder no longer exists on disk. */
  exists?: boolean;
  /** Where it was found: "sessions" (session files) and/or "config" (.claude.json). */
  sources?: string[];
}

export interface ScanReport {
  configDirs: { path: string; exists: boolean; projectDirs: number; sessionFiles: number }[];
  globalConfigs: { path: string; exists: boolean; folders: number; error?: string }[];
  foldersFound: number;
  foldersMissingOnDisk: number;
  foldersOnlyInConfig: number;
  sessionsFound: number;
  skipped: { reason: string; count: number; examples: string[] }[];
  listSessionsError: string | null;
  durationMs: number;
  /** Added by the server: the projects folders and how many subfolders each contributed. */
  projectRoots?: { path: string; exists: boolean; subfolders: number; addedByRoot: number; error: string | null }[];
}

export interface ScanResult {
  projects: DiscoveredProject[];
  report: ScanReport;
}

export type ListSessionsFn = (opts: { limit?: number; dir?: string; includeProgrammatic?: boolean }) => Promise<SDKSessionInfo[]>;

export interface ScanOptions {
  /** Only this folder (the per-project "Claude Code sessions" list). */
  dir?: string;
  list?: ListSessionsFn;
  /** Override the folders scanned (tests). Default: CLAUDE_CONFIG_DIR and ~/.claude. */
  configDirs?: string[];
  /** Override the .claude.json files read (tests). Default: next to each config dir, and ~/.claude.json. */
  globalConfigs?: string[];
  /** Check whether each folder exists (default true). */
  checkExists?: boolean;
}

const HEAD_BYTES = 64 * 1024;

/** Find every Claude Code folder and session on this machine, with a report of what was scanned. */
export async function scanClaudeCode(opts: ScanOptions = {}): Promise<ScanResult> {
  const t0 = Date.now();
  const home = homedir();
  const envDir = process.env.CLAUDE_CONFIG_DIR?.trim();
  const configDirs = uniq(opts.configDirs ?? [envDir, join(home, ".claude")].filter((x): x is string => Boolean(x)));
  const globalConfigs = uniq(opts.globalConfigs ?? [envDir ? join(envDir, ".claude.json") : "", join(home, ".claude.json")].filter(Boolean));
  const want = opts.dir ? pathKey(opts.dir) : null;

  const skipped = new Map<string, { count: number; examples: string[] }>();
  const skip = (reason: string, example: string) => {
    const e = skipped.get(reason) ?? { count: 0, examples: [] };
    e.count += 1;
    if (e.examples.length < 3) e.examples.push(example);
    skipped.set(reason, e);
  };

  // 1. Session files, read directly.
  interface RawSession { id: string; cwd: string; mtime: number; entrypoint: string | null; gitBranch: string | null; firstPrompt: string | null }
  const raw = new Map<string, RawSession>();
  const report: ScanReport = {
    configDirs: [], globalConfigs: [], foldersFound: 0, foldersMissingOnDisk: 0, foldersOnlyInConfig: 0,
    sessionsFound: 0, skipped: [], listSessionsError: null, durationMs: 0,
  };
  for (const root of configDirs) {
    const projectsDir = join(root, "projects");
    const entry = { path: projectsDir, exists: isDir(projectsDir), projectDirs: 0, sessionFiles: 0 };
    report.configDirs.push(entry);
    if (!entry.exists) continue;
    for (const enc of safeReaddir(projectsDir)) {
      const dirPath = join(projectsDir, enc);
      if (!isDir(dirPath)) continue;
      entry.projectDirs += 1;
      const files = safeReaddir(dirPath).filter((f) => f.endsWith(".jsonl"));
      const pending: { id: string; mtime: number; head: ReturnType<typeof readHead> }[] = [];
      let dirCwd: string | null = null;
      for (const f of files) {
        entry.sessionFiles += 1;
        const full = join(dirPath, f);
        let mtime = 0;
        try { mtime = statSync(full).mtimeMs; } catch { skip("session file unreadable", full); continue; }
        const head = readHead(full);
        if (head.cwd) dirCwd ??= head.cwd;
        pending.push({ id: f.slice(0, -".jsonl".length), mtime, head });
      }
      for (const p of pending) {
        // A file with no cwd of its own (e.g. only a summary line) takes its siblings' folder.
        const cwd = p.head.cwd ?? dirCwd;
        if (!cwd) { skip("no folder recorded in the session file", join(dirPath, `${p.id}.jsonl`)); continue; }
        if (want && pathKey(cwd) !== want) continue;
        const prev = raw.get(p.id);
        if (prev && prev.mtime >= p.mtime) continue; // same session under two config dirs: keep the newest
        raw.set(p.id, { id: p.id, cwd, mtime: Math.round(p.mtime), entrypoint: p.head.entrypoint, gitBranch: p.head.gitBranch, firstPrompt: p.head.firstPrompt });
      }
    }
  }

  // 2. listSessions() for titles and archived flags. No limit: a cap here silently dropped older folders.
  const info = new Map<string, SDKSessionInfo>();
  try {
    const list = opts.list ?? (listSessions as ListSessionsFn);
    for (const s of await list({ includeProgrammatic: true, ...(opts.dir ? { dir: opts.dir } : {}) })) info.set(s.sessionId, s);
  } catch (e) {
    report.listSessionsError = e instanceof Error ? e.message : String(e);
  }
  // Sessions listSessions knows about but the file scan didn't see (e.g. a config dir we don't know).
  for (const s of info.values()) {
    if (raw.has(s.sessionId)) continue;
    if (!s.cwd) { skip("no folder recorded in the session file", s.sessionId); continue; }
    if (want && pathKey(s.cwd) !== want) continue;
    raw.set(s.sessionId, { id: s.sessionId, cwd: s.cwd, mtime: s.lastModified, entrypoint: null, gitBranch: s.gitBranch ?? null, firstPrompt: s.firstPrompt ?? null });
  }

  const byPath = new Map<string, DiscoveredProject>();
  const projectFor = (cwd: string, source: string): DiscoveredProject => {
    const key = pathKey(cwd);
    let p = byPath.get(key);
    if (!p) {
      p = { path: cwd.replace(/[\\/]+$/, "") || cwd, name: folderName(cwd), sessionCount: 0, lastModified: 0, sessions: [], sources: [] };
      byPath.set(key, p);
    }
    if (!p.sources!.includes(source)) p.sources!.push(source);
    return p;
  };

  for (const r of raw.values()) {
    const s = info.get(r.id);
    const p = projectFor(r.cwd, "sessions");
    // The folder counts even when the session itself isn't listed, so no project is lost.
    p.lastModified = Math.max(p.lastModified, r.mtime);
    if (s?.archived) { skip("archived in Claude Code (folder still listed)", r.id); continue; }
    p.sessionCount += 1;
    report.sessionsFound += 1;
    p.sessions.push({
      sessionId: r.id,
      title: (s?.customTitle || s?.summary || s?.firstPrompt || r.firstPrompt || "(untitled)").slice(0, 120),
      lastModified: s?.lastModified ?? r.mtime,
      createdAt: s?.createdAt ?? null,
      gitBranch: s?.gitBranch ?? r.gitBranch,
      entrypoint: r.entrypoint,
    });
  }

  // 3. Folders Claude Code was opened in, from .claude.json.
  for (const file of globalConfigs) {
    const entry: ScanReport["globalConfigs"][number] = { path: file, exists: existsSync(file), folders: 0 };
    report.globalConfigs.push(entry);
    if (!entry.exists) continue;
    try {
      const cfg = JSON.parse(readFileSync(file, "utf8")) as { projects?: Record<string, { lastSessionId?: string }> };
      for (const folder of Object.keys(cfg.projects ?? {})) {
        if (!folder.trim()) continue;
        if (want && pathKey(folder) !== want) continue;
        entry.folders += 1;
        const known = byPath.has(pathKey(folder));
        const p = projectFor(folder, "config");
        if (!known) report.foldersOnlyInConfig += 1;
        if (!known && p.lastModified === 0) p.lastModified = 0;
      }
    } catch (e) {
      entry.error = e instanceof Error ? e.message : String(e);
    }
  }

  const out = [...byPath.values()];
  for (const p of out) {
    p.sessions.sort((a, b) => b.lastModified - a.lastModified);
    if (opts.checkExists !== false) {
      p.exists = isDir(p.path);
      if (!p.exists) report.foldersMissingOnDisk += 1;
    }
  }
  out.sort((a, b) => b.lastModified - a.lastModified || a.name.localeCompare(b.name));
  report.foldersFound = out.length;
  report.skipped = [...skipped.entries()].map(([reason, v]) => ({ reason, ...v }));
  report.durationMs = Date.now() - t0;
  return { projects: out, report };
}

/** Back-compatible wrapper: just the projects. */
export async function discoverClaudeCode(opts: ScanOptions = {}): Promise<DiscoveredProject[]> {
  return (await scanClaudeCode(opts)).projects;
}

/** First 64 KB of a session file: the folder, entrypoint, branch and first prompt. */
function readHead(file: string): { cwd: string | null; entrypoint: string | null; gitBranch: string | null; firstPrompt: string | null } {
  const out = { cwd: null as string | null, entrypoint: null as string | null, gitBranch: null as string | null, firstPrompt: null as string | null };
  let text = "";
  try {
    const fd = openSync(file, "r");
    try {
      const buf = Buffer.alloc(HEAD_BYTES);
      const n = readSync(fd, buf, 0, HEAD_BYTES, 0);
      text = buf.subarray(0, n).toString("utf8");
    } finally { closeSync(fd); }
  } catch { return out; }
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let o: Record<string, unknown>;
    try { o = JSON.parse(line) as Record<string, unknown>; } catch { continue; } // last line may be cut off
    if (!out.cwd && typeof o.cwd === "string" && o.cwd) out.cwd = o.cwd;
    if (!out.entrypoint && typeof o.entrypoint === "string") out.entrypoint = o.entrypoint;
    if (!out.gitBranch && typeof o.gitBranch === "string" && o.gitBranch) out.gitBranch = o.gitBranch;
    if (!out.firstPrompt && o.type === "user" && !o.isMeta) {
      const c = (o.message as { content?: unknown } | undefined)?.content;
      const t = typeof c === "string" ? c : Array.isArray(c) ? (c.find((x: { type?: string }) => x?.type === "text") as { text?: string } | undefined)?.text : undefined;
      if (t && !t.startsWith("<")) out.firstPrompt = t.replace(/\s+/g, " ").trim();
    }
    if (out.cwd && out.entrypoint && out.gitBranch && out.firstPrompt) break;
  }
  return out;
}

function isDir(p: string): boolean {
  try { return statSync(p).isDirectory(); } catch { return false; }
}

function safeReaddir(p: string): string[] {
  try { return readdirSync(p); } catch { return []; }
}

function uniq(xs: string[]): string[] {
  const seen = new Set<string>();
  return xs.filter((x) => { const k = pathKey(x); if (seen.has(k)) return false; seen.add(k); return true; });
}

/** Compare folder paths the way the OS does: case-insensitive with either slash on Windows. */
export function pathKey(p: string): string {
  const trimmed = p.trim().replace(/[\\/]+$/, "");
  return process.platform === "win32" || /^[a-zA-Z]:[\\/]/.test(trimmed)
    ? trimmed.replace(/\//g, "\\").toLowerCase()
    : trimmed;
}

/** Sample data so the Import dialog can be tried in demo mode. */
export function demoDiscovered(): DiscoveredProject[] {
  const now = Date.now();
  const mk = (path: string, titles: string[], exists = true, sources = ["sessions", "config"]): DiscoveredProject => ({
    path, name: folderName(path), sessionCount: titles.length, lastModified: titles.length ? now - 3_600_000 : 0, exists, sources,
    sessions: titles.map((t, i) => ({ sessionId: `demo-cc-${folderName(path)}-${i}`, title: t, lastModified: now - (i + 1) * 3_600_000, createdAt: now - (i + 2) * 3_600_000, gitBranch: "main", entrypoint: "cli" })),
  });
  return [
    mk("C:\\dev\\claudeWrapper", ["Build the command center UI", "Fix Windows install steps"]),
    mk("C:\\dev\\inventory-service", ["Add pagination to the items endpoint", "Investigate slow query on orders", "Write migration for SKU column"]),
    mk("C:\\dev\\old-prototype", [], true, ["config"]),
    mk("D:\\archive\\retired-tool", ["Port to Node 22"], false),
  ];
}

export function demoReport(projects: DiscoveredProject[]): ScanReport {
  return {
    configDirs: [{ path: "C:\\Users\\you\\.claude\\projects", exists: true, projectDirs: 3, sessionFiles: 7 }],
    globalConfigs: [{ path: "C:\\Users\\you\\.claude.json", exists: true, folders: 4 }],
    foldersFound: projects.length,
    foldersMissingOnDisk: projects.filter((p) => p.exists === false).length,
    foldersOnlyInConfig: projects.filter((p) => p.sources?.length === 1 && p.sources[0] === "config").length,
    sessionsFound: projects.reduce((n, p) => n + p.sessionCount, 0),
    skipped: [{ reason: "archived in Claude Code (folder still listed)", count: 1, examples: ["demo-archived"] }],
    listSessionsError: null,
    durationMs: 12,
  };
}

/** Last path segment, for either slash style (Windows paths can show up on any OS in tests). */
export function folderName(p: string): string {
  return p.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || p;
}
