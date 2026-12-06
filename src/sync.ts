// PC → hosted dashboard sync of the session list (Bart chose "titles only", 2026-12-06).
//
// `cw sync` runs on the PC, reads the Claude Code and Cowork session lists there (src/outside.ts)
// and POSTs a snapshot to the hosted dashboard's /api/outside/sync. What is sent, per session:
// source, id, title, last-activity time, folder, git branch and how it was started. Never the
// conversation, the first message beyond the title, or any file content.
//
// Auth: a Cloudflare Access service token (CF-Access-Client-Id / -Secret headers). Access turns it
// into a login token whose common_name is the client id; the Worker accepts that only when it equals
// SYNC_CLIENT_ID and only for POST /api/outside/sync (deploy/cloudflare/worker.ts).

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { hostname, homedir } from "node:os";
import { dirname, join } from "node:path";
import { scanClaudeCode, type DiscoveredProject } from "./discover.js";
import { claudeCodeItems, coworkItems, scanCowork, type CoworkSession, type OutsideItem, type ProjectRef } from "./outside.js";

export interface SyncSession {
  source: "claude-code" | "cowork";
  id: string;
  title: string;
  at: string;
  folder: string | null;
  branch: string | null;
  via: string | null;
}

export interface SyncSnapshot {
  device: string;
  sentAt: string;
  /** When the hosted dashboard received it. */
  receivedAt: string;
  sessions: SyncSession[];
}

const MAX_SESSIONS = 500;
const SOURCES = new Set(["claude-code", "cowork"]);

const clip = (v: unknown, n: number): string | null => (typeof v === "string" && v.trim() ? v.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, n) : null);

/** Check and trim what a PC sent. Throws on anything that isn't a snapshot. */
export function validateSnapshot(body: Record<string, unknown>, now = Date.now()): SyncSnapshot {
  if (!Array.isArray(body.sessions)) throw new Error("sessions must be a list");
  const sessions: SyncSession[] = [];
  for (const raw of body.sessions.slice(0, MAX_SESSIONS)) {
    if (!raw || typeof raw !== "object") continue;
    const r = raw as Record<string, unknown>;
    const source = String(r.source);
    const id = clip(r.id, 120);
    const at = typeof r.at === "string" ? Date.parse(r.at) : NaN;
    if (!SOURCES.has(source) || !id || !Number.isFinite(at)) continue;
    sessions.push({
      source: source as SyncSession["source"], id, title: clip(r.title, 160) ?? "(untitled)",
      at: new Date(Math.min(at, now)).toISOString(), folder: clip(r.folder, 400), branch: clip(r.branch, 200), via: clip(r.via, 40),
    });
  }
  return { device: clip(body.device, 80) ?? "PC", sentAt: new Date(now).toISOString(), receivedAt: new Date(now).toISOString(), sessions };
}

/** What the PC sends: recent sessions from both sources, titles and folders only. */
export function snapshotFrom(found: DiscoveredProject[], cowork: CoworkSession[], ownSessionIds: Set<string>, now = Date.now(), maxAgeDays = 14): Omit<SyncSnapshot, "receivedAt"> {
  // Project matching happens on the dashboard, so no projects here.
  const cc = claudeCodeItems(found, [], ownSessionIds, maxAgeDays, now);
  const cw = coworkItems(cowork, []);
  const sessions: SyncSession[] = [...cc, ...cw].map((x) => ({
    source: x.source as SyncSession["source"], id: x.id.replace(/^(cc|cowork):/, ""), title: x.title, at: x.at,
    folder: x.folder, branch: x.branch, via: x.via,
  })).sort((a, b) => b.at.localeCompare(a.at)).slice(0, MAX_SESSIONS);
  return { device: hostname().slice(0, 80), sentAt: new Date(now).toISOString(), sessions };
}

/** On the dashboard: turn a PC's snapshot into Today/Sessions items, matched to projects by folder or repo name. */
export function syncedItems(snap: SyncSnapshot | null, projects: ProjectRef[]): OutsideItem[] {
  if (!snap) return [];
  const asFound: DiscoveredProject[] = [];
  const cowork: CoworkSession[] = [];
  for (const s of snap.sessions) {
    if (s.source === "cowork") {
      cowork.push({ id: s.id, title: s.title, createdAt: null, lastActivityAt: Date.parse(s.at), folders: s.folder ? [s.folder] : [], firstMessage: "", archived: false });
    } else {
      const folder = s.folder ?? "";
      let p = asFound.find((x) => x.path === folder);
      if (!p) { p = { path: folder, name: folder, sessionCount: 0, lastModified: 0, sessions: [] }; asFound.push(p); }
      p.sessions.push({ sessionId: s.id, title: s.title, lastModified: Date.parse(s.at), createdAt: null, gitBranch: s.branch, entrypoint: s.via });
    }
  }
  // Already filtered by age on the PC; keep everything it sent.
  return [...claudeCodeItems(asFound, projects, new Set(), 3650), ...coworkItems(cowork, projects)]
    .map((x) => ({ ...x, sessionId: null, detail: x.folder ? `on ${snap.device}: ${x.folder}` : `on ${snap.device}` }));
}

// ---------- the PC side ----------

export interface SyncConfig { url: string; clientId: string; clientSecret: string }

export function syncConfigPath(): string {
  return join(homedir(), ".claudewrapper", "sync.json");
}

/** Env vars win over the saved file, so a scheduled task can use either. */
export function loadSyncConfig(path = syncConfigPath(), env: NodeJS.ProcessEnv = process.env): SyncConfig | null {
  let saved: Partial<SyncConfig> = {};
  try { saved = JSON.parse(readFileSync(path, "utf8")) as Partial<SyncConfig>; } catch { /* none saved */ }
  const url = env.CW_SYNC_URL || saved.url || "";
  const clientId = env.CW_SYNC_CLIENT_ID || saved.clientId || "";
  const clientSecret = env.CW_SYNC_CLIENT_SECRET || saved.clientSecret || "";
  return url && clientId && clientSecret ? { url, clientId, clientSecret } : null;
}

/** Saved next to secrets.json with owner-only permissions. */
export function saveSyncConfig(cfg: SyncConfig, path = syncConfigPath()): void {
  const u = new URL(cfg.url);
  if (u.protocol !== "https:") throw new Error("the dashboard address must start with https://");
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify({ url: u.origin, clientId: cfg.clientId.trim(), clientSecret: cfg.clientSecret.trim() }, null, 2), { mode: 0o600 });
  renameSync(tmp, path);
  try { chmodSync(path, 0o600); } catch { /* Windows: per-user profile ACL applies */ }
}

/** The wrapper's own local sessions are in the same Claude Code store; don't send them back as "outside". */
export function ownSessionIds(statePath = join(homedir(), ".claudewrapper", "state.json")): Set<string> {
  const out = new Set<string>();
  if (!existsSync(statePath)) return out;
  try {
    const data = JSON.parse(readFileSync(statePath, "utf8")) as { sessions?: Array<{ claudeSessionId?: string | null }> };
    for (const s of data.sessions ?? []) if (s.claudeSessionId) out.add(s.claudeSessionId);
  } catch { /* unreadable state: send everything */ }
  return out;
}

export async function collectLocal(): Promise<Omit<SyncSnapshot, "receivedAt">> {
  const { projects } = await scanClaudeCode();
  return snapshotFrom(projects, scanCowork().sessions, ownSessionIds());
}

type Fetch = (url: string, init: { method: string; headers: Record<string, string>; body: string; redirect: "manual" }) => Promise<{ status: number; headers: { get(n: string): string | null }; text(): Promise<string> }>;

/** Send one snapshot. Returns a one-line result; throws with a plain-English reason on failure. */
export async function pushSnapshot(cfg: SyncConfig, snap: Omit<SyncSnapshot, "receivedAt">, fetchFn: Fetch = fetch as unknown as Fetch): Promise<string> {
  const res = await fetchFn(`${new URL(cfg.url).origin}/api/outside/sync`, {
    method: "POST", redirect: "manual",
    headers: { "content-type": "application/json", "cf-access-client-id": cfg.clientId, "cf-access-client-secret": cfg.clientSecret },
    body: JSON.stringify(snap),
  });
  const text = await res.text().catch(() => "");
  if (res.status >= 300 && res.status < 400) throw new Error("Cloudflare Access sent the request to its sign-in page: the service token was not accepted. Check the Client ID/Secret, and that the Access application has a policy with the Service Auth action that includes this token.");
  if (res.status === 403) throw new Error(`refused (403): ${text.trim().slice(0, 300)}`);
  if (res.status !== 200) throw new Error(`the dashboard answered ${res.status}: ${text.trim().slice(0, 300)}`);
  return `sent ${snap.sessions.length} session${snap.sessions.length === 1 ? "" : "s"}`;
}
