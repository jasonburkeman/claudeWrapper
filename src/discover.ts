// Read-only discovery of existing Claude Code projects and sessions on this machine.
// Uses the Agent SDK's listSessions(), which reads ~/.claude/projects (or CLAUDE_CONFIG_DIR).
// Nothing here writes to Claude Code's files.

import { listSessions, type SDKSessionInfo } from "@anthropic-ai/claude-agent-sdk";

export interface DiscoveredSession {
  sessionId: string;
  title: string;
  lastModified: number;
  createdAt: number | null;
  gitBranch: string | null;
}

export interface DiscoveredProject {
  path: string;
  name: string;
  sessionCount: number;
  lastModified: number;
  sessions: DiscoveredSession[];
}

export type ListSessionsFn = (opts: { limit?: number; dir?: string; includeProgrammatic?: boolean }) => Promise<SDKSessionInfo[]>;

/** Group Claude Code sessions by working folder, newest first. */
export async function discoverClaudeCode(opts: { dir?: string; limit?: number; list?: ListSessionsFn } = {}): Promise<DiscoveredProject[]> {
  const list = opts.list ?? (listSessions as ListSessionsFn);
  // includeProgrammatic: false hides SDK-started sessions, including the wrapper's own.
  const infos = await list({ limit: opts.limit ?? 1000, includeProgrammatic: false, ...(opts.dir ? { dir: opts.dir } : {}) });
  const byPath = new Map<string, DiscoveredProject>();
  for (const s of infos) {
    if (!s.cwd || s.archived) continue;
    const key = pathKey(s.cwd);
    let p = byPath.get(key);
    if (!p) {
      p = { path: s.cwd, name: folderName(s.cwd), sessionCount: 0, lastModified: 0, sessions: [] };
      byPath.set(key, p);
    }
    p.sessionCount += 1;
    p.lastModified = Math.max(p.lastModified, s.lastModified);
    p.sessions.push({
      sessionId: s.sessionId,
      title: (s.customTitle || s.summary || s.firstPrompt || "(untitled)").slice(0, 120),
      lastModified: s.lastModified,
      createdAt: s.createdAt ?? null,
      gitBranch: s.gitBranch ?? null,
    });
  }
  const out = [...byPath.values()];
  for (const p of out) p.sessions.sort((a, b) => b.lastModified - a.lastModified);
  return out.sort((a, b) => b.lastModified - a.lastModified);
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
  const mk = (path: string, titles: string[]): DiscoveredProject => ({
    path, name: folderName(path), sessionCount: titles.length, lastModified: now - 3_600_000,
    sessions: titles.map((t, i) => ({ sessionId: `demo-cc-${folderName(path)}-${i}`, title: t, lastModified: now - (i + 1) * 3_600_000, createdAt: now - (i + 2) * 3_600_000, gitBranch: "main" })),
  });
  return [
    mk("C:\\dev\\claudeWrapper", ["Build the command center UI", "Fix Windows install steps"]),
    mk("C:\\dev\\inventory-service", ["Add pagination to the items endpoint", "Investigate slow query on orders", "Write migration for SKU column"]),
  ];
}

/** Last path segment, for either slash style (Windows paths can show up on any OS in tests). */
export function folderName(p: string): string {
  return p.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || p;
}
