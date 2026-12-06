// "Outside the wrapper": sessions Bart ran directly in Claude Code, Claude Code on the web or Cowork,
// so the Today view and each project's Sessions tab show them next to the dashboard's own chats.
// Read-only everywhere. What each source can see:
//
//   - GitHub (local and hosted): branches other than the default and cw/ that are ahead of the
//     default branch, with their PR. claude/ branches come from Claude Code on the web and project
//     threads; other names were pushed from a computer.
//   - Claude Code on this computer (local mode only): session files in ~/.claude/projects, through
//     scanClaudeCode. Terminal, desktop app and IDE sessions all write there.
//   - Cowork on this computer (local mode only): the desktop app's session records,
//     local_<uuid>.json under local-agent-mode-sessions. Only the metadata (title, times, folders,
//     first message) is read, never the conversation.
//
// The hosted dashboard runs in Cloudflare and cannot read the PC's disk, so there only GitHub shows.
// Claude.ai has no API that lists web, desktop or Cowork sessions.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { folderName, pathKey, type DiscoveredProject } from "./discover.js";
import type { OtherBranch } from "./github.js";

export type OutsideSource = "claude-web" | "pushed" | "claude-code" | "cowork";

export interface OutsideItem {
  /** Stable id: source + branch name or session id. */
  id: string;
  source: OutsideSource;
  /** The dashboard project it belongs to, or null when no project matches its folder or repo. */
  projectId: string | null;
  title: string;
  /** Last activity, ISO time. */
  at: string;
  /** One line: commit message, first prompt, or the folder. */
  detail: string;
  /** Where to look at it (GitHub PR or compare page), if anywhere. */
  url: string | null;
  branch: string | null;
  /** Folder on this computer (local sources). */
  folder: string | null;
  /** Claude Code session id, so "Continue with routing" can fork it (claude-code only). */
  sessionId: string | null;
  /** GitHub extras. */
  pr: OtherBranch["pr"];
  aheadBy: number | null;
  /** claude-code: how it was started (cli, claude-desktop, sdk-ts...). */
  via: string | null;
  /** claude-code: already continued in the dashboard. */
  continued?: boolean;
  /** claude-code: the dashboard session that continues it, to open it there. */
  continuedIn?: string | null;
}

export interface ProjectRef { id: string; path: string; repo: string | null }

/** The project whose folder is this folder or contains it. Longest match wins. */
export function projectForFolder(projects: ProjectRef[], folder: string | null | undefined): string | null {
  if (!folder) return null;
  const f = pathKey(folder);
  let best: { id: string; len: number } | null = null;
  for (const p of projects) {
    if (!p.path) continue;
    const k = pathKey(p.path);
    const sep = k.includes("\\") ? "\\" : "/";
    if ((f === k || f.startsWith(k + sep)) && (!best || k.length > best.len)) best = { id: p.id, len: k.length };
  }
  return best?.id ?? null;
}

/** Same folder name as a project (hosted clones live elsewhere than the PC folder). */
function projectByName(projects: ProjectRef[], folder: string): string | null {
  const name = folderName(folder).toLowerCase();
  const hits = projects.filter((p) => p.path && folderName(p.path).toLowerCase() === name || p.repo?.split("/")[1]?.toLowerCase() === name);
  return hits.length === 1 ? hits[0]!.id : null;
}

export function branchItems(projectId: string, branches: OtherBranch[]): OutsideItem[] {
  return branches.map((b) => ({
    id: `gh:${projectId}:${b.name}`, source: b.origin, projectId,
    title: b.pr?.title || b.lastCommitMessage || b.name,
    at: b.lastCommitAt ?? new Date(0).toISOString(),
    detail: b.pr?.title && b.lastCommitMessage ? b.lastCommitMessage : "",
    url: b.url, branch: b.name, folder: null, sessionId: null, pr: b.pr, aheadBy: b.aheadBy, via: null,
  }));
}

/**
 * Claude Code sessions from a scan, active in the last maxAgeDays, without the dashboard's own
 * sessions (they are in the same store) and with ones already continued here marked by the caller.
 */
export function claudeCodeItems(found: DiscoveredProject[], projects: ProjectRef[], own: Set<string>, maxAgeDays = 7, now = Date.now()): OutsideItem[] {
  const cutoff = now - maxAgeDays * 86_400_000;
  const out: OutsideItem[] = [];
  for (const p of found) {
    const projectId = projectForFolder(projects, p.path) ?? projectByName(projects, p.path);
    for (const s of p.sessions) {
      if (s.lastModified < cutoff || own.has(s.sessionId)) continue;
      out.push({
        id: `cc:${s.sessionId}`, source: "claude-code", projectId, title: s.title || "(untitled)",
        at: new Date(s.lastModified).toISOString(), detail: p.path, url: null, branch: s.gitBranch, folder: p.path,
        sessionId: s.sessionId, pr: null, aheadBy: null, via: s.entrypoint ?? null,
      });
    }
  }
  return out;
}

export interface CoworkSession {
  id: string;
  title: string;
  createdAt: number | null;
  lastActivityAt: number;
  folders: string[];
  firstMessage: string;
  archived: boolean;
}

/** Where the Claude desktop app keeps Cowork session records on this computer. */
export function coworkRoots(env: NodeJS.ProcessEnv = process.env, platform = process.platform): string[] {
  const home = homedir();
  const roots: string[] = [];
  if (platform === "win32") {
    if (env.APPDATA) roots.push(join(env.APPDATA, "Claude", "local-agent-mode-sessions"));
    if (env.LOCALAPPDATA) roots.push(join(env.LOCALAPPDATA, "Claude", "local-agent-mode-sessions"), join(env.LOCALAPPDATA, "Packages", "Claude_pzs8sxrjxfjjc", "LocalCache", "Roaming", "Claude", "local-agent-mode-sessions"));
  } else if (platform === "darwin") {
    roots.push(join(home, "Library", "Application Support", "Claude", "local-agent-mode-sessions"));
  } else {
    roots.push(join(env.XDG_CONFIG_HOME || join(home, ".config"), "Claude", "local-agent-mode-sessions"));
  }
  return roots;
}

/**
 * Cowork session records (local_<uuid>.json), newest first. Reads only files changed in the last
 * maxAgeDays, at most 4 folders deep, and only these fields; tolerant of missing or renamed ones.
 */
export function scanCowork(roots = coworkRoots(), maxAgeDays = 14, now = Date.now()): { sessions: CoworkSession[]; rootsFound: string[] } {
  const cutoff = now - maxAgeDays * 86_400_000;
  const sessions: CoworkSession[] = [];
  const rootsFound: string[] = [];
  const walk = (dir: string, depth: number) => {
    let names: string[];
    try { names = readdirSync(dir); } catch { return; }
    const records = names.filter((n) => /^local_[0-9a-f-]{8,}\.json$/i.test(n));
    // Each record has a working folder beside it (its first 8 characters, or local_<uuid>) holding
    // uploads and outputs. Those can be big, so don't walk into them.
    const workDirs = new Set(records.flatMap((n) => { const id = n.slice(6, -5).toLowerCase(); return [id.slice(0, 8), `local_${id}`]; }));
    for (const n of names) {
      const full = join(dir, n);
      let st;
      try { st = statSync(full); } catch { continue; }
      if (st.isDirectory()) {
        if (depth < 4 && !workDirs.has(n.toLowerCase())) walk(full, depth + 1);
        continue;
      }
      if (!records.includes(n) || st.mtimeMs < cutoff || st.size > 2_000_000) continue;
      const s = readCowork(full, st.mtimeMs);
      if (s && !s.archived && s.lastActivityAt >= cutoff) sessions.push(s);
    }
  };
  for (const r of roots) {
    try { if (!statSync(r).isDirectory()) continue; } catch { continue; }
    rootsFound.push(r);
    walk(r, 0);
  }
  const seen = new Set<string>();
  return {
    sessions: sessions.filter((s) => (seen.has(s.id) ? false : (seen.add(s.id), true))).sort((a, b) => b.lastActivityAt - a.lastActivityAt),
    rootsFound,
  };
}

function readCowork(file: string, mtime: number): CoworkSession | null {
  let o: Record<string, unknown>;
  try { o = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>; } catch { return null; }
  if (!o || typeof o !== "object") return null;
  const time = (v: unknown): number | null => typeof v === "number" && v > 0 ? v : typeof v === "string" && Date.parse(v) ? Date.parse(v) : null;
  const folders = Array.isArray(o.userSelectedFolders) ? o.userSelectedFolders.filter((x): x is string => typeof x === "string") : [];
  const first = typeof o.initialMessage === "string" ? o.initialMessage : "";
  const id = typeof o.sessionId === "string" ? o.sessionId : file.replace(/^.*[\\/]/, "").replace(/\.json$/, "");
  return {
    id: id.slice(0, 120),
    title: (typeof o.title === "string" && o.title.trim() ? o.title : first || "(untitled Cowork task)").replace(/\s+/g, " ").trim().slice(0, 160),
    createdAt: time(o.createdAt),
    lastActivityAt: time(o.lastActivityAt) ?? time(o.updatedAt) ?? mtime,
    folders,
    firstMessage: first.replace(/\s+/g, " ").trim().slice(0, 200),
    archived: o.isArchived === true,
  };
}

export function coworkItems(sessions: CoworkSession[], projects: ProjectRef[]): OutsideItem[] {
  return sessions.map((s) => {
    let projectId: string | null = null;
    for (const f of s.folders) { projectId = projectForFolder(projects, f) ?? projectByName(projects, f); if (projectId) break; }
    return {
      id: `cowork:${s.id}`, source: "cowork" as const, projectId, title: s.title,
      at: new Date(s.lastActivityAt).toISOString(),
      detail: s.firstMessage && s.firstMessage !== s.title ? s.firstMessage : s.folders.join(", "),
      url: null, branch: null, folder: s.folders[0] ?? null, sessionId: null, pr: null, aheadBy: null, via: null,
    };
  });
}

/** Demo mode: sample local sessions so the view can be tried. */
export function demoOutside(projects: ProjectRef[]): OutsideItem[] {
  const p = projects[0];
  const q = projects[1] ?? p;
  const at = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString();
  const base = { url: null, sessionId: null, pr: null, aheadBy: null, via: null, branch: null };
  return [
    { ...base, id: "cc:demo-1", source: "claude-code", projectId: p?.id ?? null, title: "Investigate flaky settlement test", at: at(1), detail: p?.path ?? "", folder: p?.path ?? null, branch: "main", via: "cli", sessionId: "demo-cc-1" },
    { ...base, id: "cowork:demo-2", source: "cowork", projectId: q?.id ?? null, title: "Draft launch checklist from the spec", at: at(5), detail: "Turn the spec into a checklist I can share", folder: q?.path ?? null },
    { ...base, id: "cc:demo-3", source: "claude-code", projectId: null, title: "Clean up dotfiles", at: at(26), detail: "C:\\dev\\dotfiles", folder: "C:\\dev\\dotfiles", via: "claude-desktop", sessionId: "demo-cc-3" },
  ];
}
