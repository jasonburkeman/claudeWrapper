// Hosted mode: the app runs in a Cloudflare container (deploy/cloudflare) instead of on the user's PC.
//
// What changes compared with running locally:
//  - The container's disk is wiped whenever it sleeps or restarts. Projects, sessions, chat history and
//    costs are therefore saved through the Worker into a private R2 bucket (STATE_URL), and repos are
//    cloned again on demand. Claude's own work is committed and pushed to a cw/<session> branch on
//    GitHub after every turn, so nothing is lost when the disk goes.
//  - Projects can only live inside the workspace folder (default /workspace), and the folder browser
//    can't leave it.
//  - No credentials live in the container. The Worker adds the Anthropic API key and the GitHub token
//    to outbound requests (see deploy/cloudflare/worker.ts); the container only ever sees placeholders.
//  - Spend is capped: a send is refused once this month's spend reaches CW_MONTHLY_BUDGET_USD
//    (default 50) or a project's own budget.
//
// Commit messages and logs never contain chat text: only session ids and counts.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";
import { execFile } from "node:child_process";
import { GENTLE_GIT_CONFIG } from "./github.js";

export interface HostedConfig {
  /** Folder that holds every cloned repo. Projects can't live anywhere else. */
  workspace: string;
  /** Where the state JSON is loaded from and saved to (the Worker serves it from R2). */
  stateUrl: string | null;
  /** Hard cap on spend per calendar month, all projects together, in USD. */
  monthlyBudgetUSD: number;
  /** Shared secret the Worker adds to every request it forwards; anything without it is refused. */
  upstreamSecret: string | null;
  /** Local copy of the state while the container runs. */
  localStatePath: string;
  /** Why the container last started, in plain words (the Worker sets CW_RESTART_REASON). */
  restartReason?: string | null;
}

export function hostedConfigFromEnv(env: NodeJS.ProcessEnv = process.env): HostedConfig {
  const budget = Number(env.CW_MONTHLY_BUDGET_USD ?? 50);
  return {
    workspace: resolve(env.CW_WORKSPACE || "/workspace"),
    stateUrl: env.CW_STATE_URL || null,
    monthlyBudgetUSD: Number.isFinite(budget) && budget > 0 ? budget : 50,
    upstreamSecret: env.CW_UPSTREAM_SECRET || null,
    localStatePath: resolve(env.CW_LOCAL_STATE || "/tmp/claudewrapper/state.json"),
    restartReason: plainReason(env.CW_RESTART_REASON),
  };
}

/** A short, single-line reason from the Worker, or null. Anything odd is dropped rather than shown. */
export function plainReason(v: string | undefined): string | null {
  const t = (v ?? "").trim();
  return t && t.length <= 160 && /^[A-Za-z0-9 ,.'()-]+$/.test(t) ? t : null;
}

/** True when `p` is the workspace itself or a folder inside it. */
export function insideWorkspace(workspace: string, p: string): boolean {
  if (!p.trim()) return false;
  const root = resolve(workspace);
  const target = resolve(p.trim());
  return target === root || target.startsWith(root.endsWith(sep) ? root : root + sep);
}

type FetchLike = (url: string, init?: { method?: string; body?: string; headers?: Record<string, string> }) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

/** Download the saved state (if any) into the local file the manager reads. */
export async function pullState(cfg: HostedConfig, fetchFn: FetchLike = fetch as unknown as FetchLike): Promise<"loaded" | "empty"> {
  if (!cfg.stateUrl) return "empty";
  const res = await fetchFn(cfg.stateUrl, { headers: { accept: "application/json" } });
  if (res.status === 404) return "empty";
  if (!res.ok) throw new Error(`couldn't load saved state: HTTP ${res.status}`);
  const text = await res.text();
  JSON.parse(text); // refuse to start on a corrupt file rather than overwrite it with an empty one
  mkdirSync(dirname(cfg.localStatePath), { recursive: true });
  writeFileSync(cfg.localStatePath, text);
  return "loaded";
}

/**
 * Upload the local state after each save. Uploads are serialized and coalesced: if several saves
 * happen while one upload is in flight, only the newest is sent next.
 */
export function stateUploader(cfg: HostedConfig, fetchFn: FetchLike = fetch as unknown as FetchLike): { push(): void; drain(): Promise<void> } {
  let running: Promise<void> | null = null;
  let again = false;
  const once = async () => {
    if (!cfg.stateUrl || !existsSync(cfg.localStatePath)) return;
    const body = readFileSync(cfg.localStatePath, "utf8");
    const res = await fetchFn(cfg.stateUrl, { method: "PUT", body, headers: { "content-type": "application/json" } });
    if (!res.ok) console.error(`[state] save failed: HTTP ${res.status}`);
  };
  const loop = async () => {
    do {
      again = false;
      try { await once(); } catch (e) { console.error(`[state] save failed: ${e instanceof Error ? e.message : String(e)}`); }
    } while (again);
    running = null;
  };
  return {
    push() {
      if (running) { again = true; return; }
      running = loop();
    },
    async drain() {
      while (running) await running;
    },
  };
}

export type GitRun = (args: string[], cwd: string, env?: NodeJS.ProcessEnv) => Promise<{ code: number; stdout: string; stderr: string }>;

export const runGitIn: GitRun = (args, cwd, env) => new Promise((done) => {
  // Lowest CPU priority, one thread: see gentleGit in github.ts.
  execFile("nice", ["-n", "19", "git", ...GENTLE_GIT_CONFIG, ...args], { cwd, env: { ...process.env, ...env, GIT_TERMINAL_PROMPT: "0" }, timeout: 5 * 60_000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
    done({ code: err ? (typeof err.code === "number" ? err.code : 1) : 0, stdout: String(stdout), stderr: String(stderr) });
  });
});

/** Branch that receives a session's work. Derived from the session id only, never from chat text. */
export function workBranch(sessionId: string): string {
  return `cw/${sessionId.replace(/[^A-Za-z0-9-]/g, "").slice(0, 8) || "session"}`;
}

/**
 * After a fresh clone, continue on the session's cw/ branch if it was pushed before, so Claude sees its
 * earlier changes and the next push is a fast-forward. Returns true if the branch existed.
 */
export async function resumeWorkBranch(dir: string, sessionId: string, git: GitRun = runGitIn): Promise<boolean> {
  const branch = workBranch(sessionId);
  const fetched = await git(["fetch", "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`], dir);
  if (fetched.code !== 0) return false; // not pushed yet
  const co = await git(["checkout", "-B", branch, `origin/${branch}`], dir);
  return co.code === 0;
}

/**
 * Commit whatever Claude changed and push it to cw/<session>. The Worker adds the GitHub token to the
 * request; the container itself has none. Returns a one-line note for the chat, or null if there was
 * nothing to push.
 */
export async function pushWork(dir: string, sessionId: string, turn: number, git: GitRun = runGitIn): Promise<{ ok: boolean; note: string } | null> {
  if (!existsSync(dir)) return null;
  const branch = workBranch(sessionId);
  const who = { GIT_AUTHOR_NAME: "claudeWrapper", GIT_AUTHOR_EMAIL: "claudewrapper@users.noreply.github.com", GIT_COMMITTER_NAME: "claudeWrapper", GIT_COMMITTER_EMAIL: "claudewrapper@users.noreply.github.com" };
  const status = await git(["status", "--porcelain"], dir);
  if (status.code !== 0) return { ok: false, note: `Couldn't check for changes: ${lastLine(status.stderr)}` };
  if (status.stdout.trim()) {
    const add = await git(["add", "-A"], dir);
    if (add.code !== 0) return { ok: false, note: `Couldn't stage changes: ${lastLine(add.stderr)}` };
    const commit = await git(["commit", "--no-verify", "-m", `claudeWrapper: session ${branch.slice(3)}, turn ${turn}`], dir, who);
    if (commit.code !== 0) return { ok: false, note: `Couldn't commit changes: ${lastLine(commit.stderr)}` };
  }
  // Push even when Claude made the commits itself, but not when there is nothing new:
  // HEAD still equals what was cloned, or the work branch already has it.
  const head = (await git(["rev-parse", "HEAD"], dir)).stdout.trim();
  if (!status.stdout.trim()) {
    const upstream = await git(["rev-parse", "@{upstream}"], dir);
    if (upstream.code === 0 && upstream.stdout.trim() === head) return null;
  }
  const remote = await git(["ls-remote", "origin", `refs/heads/${branch}`], dir);
  if (head && remote.code === 0 && remote.stdout.startsWith(head)) return null;
  // No credentials here: the Worker sets the Authorization header on every request to github.com.
  const push = await git(["push", "--no-verify", "origin", `HEAD:refs/heads/${branch}`], dir);
  if (push.code !== 0) return { ok: false, note: `Couldn't push to ${branch}: ${lastLine(push.stderr)}. The changes are still in the container until it sleeps.` };
  return { ok: true, note: `Changes pushed to the ${branch} branch on GitHub. Review and merge them there.` };
}

function lastLine(s: string): string {
  return s.trim().split("\n").filter(Boolean).pop()?.slice(0, 300) ?? "unknown error";
}

/**
 * After a restart Claude Code's own conversation file is gone. Rebuild context from the saved chat:
 * the most recent messages, newest last, trimmed to a budget of characters.
 */
export function recapFromMessages(messages: { role: string; text: string }[], maxChars = 24_000): string {
  const lines: string[] = [];
  let used = 0;
  for (const m of [...messages].reverse()) {
    if (m.role === "system" || !m.text.trim()) continue;
    const line = `${m.role === "user" ? "User" : "Assistant"}: ${m.text.trim()}`;
    if (used + line.length > maxChars) {
      if (!lines.length) lines.push(`${line.slice(0, maxChars)}…`);
      break;
    }
    lines.push(line);
    used += line.length;
  }
  if (!lines.length) return "";
  return `The server restarted, so this conversation is continuing from the saved chat below (most recent messages; older ones may be cut). Files may have changed since; check before relying on them. Earlier work was pushed to this session's cw/ branch.\n\n${lines.reverse().join("\n\n")}`;
}
