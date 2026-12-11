// GitHub connector: read-only. Lists the user's repos with a personal access token and clones one
// into a local folder. No push, PR or other write features.
//
// Token handling:
//  - Stored only in a local secrets file (default %USERPROFILE%\.claudewrapper\secrets.json),
//    separate from state.json, written with owner-only permissions (0600; on Windows the file
//    inherits the user-profile ACL, which is already per-user).
//  - Never returned to the page: the API only reports a masked hint (first 4 + last 4 characters).
//  - Never written into a git remote URL or .git/config: clone passes it as a one-shot HTTP header
//    through GIT_CONFIG_* environment variables (git 2.31+), so it isn't in the command line either.

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { execFile } from "node:child_process";
import { HttpError } from "./manager.js";

export interface GitHubRepo {
  fullName: string;
  name: string;
  owner: string;
  private: boolean;
  description: string | null;
  defaultBranch: string;
  updatedAt: string;
  cloneUrl: string;
}

/** A cw/ branch with commits the default branch doesn't have yet (Today view: "to merge"). */
export interface WorkBranch {
  name: string;
  aheadBy: number;
  behindBy: number;
  lastCommitAt: string | null;
  /** Open pull request from this branch, if any (null when there is none or the token can't read PRs). */
  pr: { number: number; url: string; draft: boolean } | null;
  /** GitHub page to review it: the PR, else a compare view that offers "Create pull request". */
  url: string;
}

/** A branch pushed by something other than this dashboard (Claude Code on the web, a PC, a person). */
export interface OtherBranch {
  name: string;
  aheadBy: number;
  behindBy: number;
  lastCommitAt: string | null;
  lastCommitMessage: string;
  /** claude-web: a claude/ branch (Claude Code on the web or a project thread). pushed: anything else. */
  origin: "claude-web" | "pushed";
  pr: { number: number; url: string; draft: boolean; title: string } | null;
  url: string;
}

export interface RepoActivity {
  repo: string;
  defaultBranch: string;
  branches: OtherBranch[];
  prsKnown: boolean;
}

export interface RepoWorkBranches {
  repo: string;
  defaultBranch: string;
  branches: WorkBranch[];
  /** false when the token can't list pull requests (fine-grained token without Pull requests: Read). */
  prsKnown: boolean;
}

export interface ConnectorStatus {
  id: "github";
  connected: boolean;
  login: string | null;
  tokenHint: string | null;
  savedAt: string | null;
}

interface Secrets {
  github?: { token: string; login: string; savedAt: string };
}

export type FetchFn = (url: string, init?: { headers?: Record<string, string> }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown>; headers: { get(name: string): string | null } }>;
export type GitRunner = (args: string[], env: NodeJS.ProcessEnv) => Promise<{ code: number; stderr: string }>;

const API = "https://api.github.com";
const AUTH_FAIL = /not found|could not read Username|Authentication failed|403|401/i;
const spread = (c: { args: string[]; env: NodeJS.ProcessEnv }): [string[], NodeJS.ProcessEnv] => [c.args, c.env];
const BRANCH = /^[A-Za-z0-9._/-]{1,200}$/;
const WORK_BRANCH = /^cw\/[A-Za-z0-9._-]{1,100}$/;
const OWNER_REPO = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;

export function defaultSecretsPath(): string {
  return join(homedir(), ".claudewrapper", "secrets.json");
}

/** Where cloned repos go unless the user picks another folder. */
export function defaultCloneDir(): string {
  return process.platform === "win32" ? "C:\\dev" : join(homedir(), "dev");
}

export function maskToken(token: string): string {
  return token.length <= 12 ? "••••" : `${token.slice(0, 4)}…${token.slice(-4)}`;
}

export class GitHubConnector {
  constructor(
    private readonly secretsPath: string | null,
    private readonly fetchFn: FetchFn = fetch as unknown as FetchFn,
    private readonly git: GitRunner = runGit,
  ) {}

  status(): ConnectorStatus {
    const g = this.read().github;
    return { id: "github", connected: Boolean(g), login: g?.login ?? null, tokenHint: g ? maskToken(g.token) : null, savedAt: g?.savedAt ?? null };
  }

  /** Check the token with GitHub, then save it. Returns the masked status, never the token. */
  async connect(token: string): Promise<ConnectorStatus> {
    const t = token.trim();
    if (!/^[A-Za-z0-9_]{20,255}$/.test(t)) throw new HttpError(400, "that doesn't look like a GitHub token");
    const res = await this.fetchFn(`${API}/user`, { headers: this.headers(t) });
    if (res.status === 401) throw new HttpError(400, "GitHub rejected the token (expired or wrong)");
    if (!res.ok) throw new HttpError(502, `GitHub answered ${res.status}`);
    const user = (await res.json()) as { login?: string };
    if (!user.login) throw new HttpError(502, "GitHub didn't return a user");
    const s = this.read();
    s.github = { token: t, login: user.login, savedAt: new Date().toISOString() };
    this.write(s);
    return this.status();
  }

  disconnect(): ConnectorStatus {
    const s = this.read();
    delete s.github;
    this.write(s);
    return this.status();
  }

  protected rejectedMessage(): string {
    return "GitHub rejected the saved token; remove it and connect again";
  }

  /** Repos the token can see, newest activity first (up to 1,000). */
  async repos(): Promise<GitHubRepo[]> {
    const token = this.token();
    if (!token) throw new HttpError(400, "connect GitHub first");
    const out: GitHubRepo[] = [];
    for (let page = 1; page <= 10; page++) {
      const res = await this.fetchFn(`${API}/user/repos?per_page=100&page=${page}&sort=updated&affiliation=owner,collaborator,organization_member`, { headers: this.headers(token) });
      if (res.status === 401) throw new HttpError(400, this.rejectedMessage());
      if (!res.ok) throw new HttpError(502, `GitHub answered ${res.status}`);
      const batch = (await res.json()) as Array<Record<string, unknown>>;
      for (const r of batch) {
        const owner = (r.owner as { login?: string } | undefined)?.login ?? "";
        out.push({
          fullName: String(r.full_name), name: String(r.name), owner, private: Boolean(r.private),
          description: (r.description as string | null) ?? null, defaultBranch: String(r.default_branch ?? "main"),
          updatedAt: String(r.pushed_at ?? r.updated_at ?? ""), cloneUrl: `https://github.com/${String(r.full_name)}.git`,
        });
      }
      if (batch.length < 100) break;
    }
    return out;
  }

  /**
   * cw/ branches (the hosted dashboard's work branches) that are ahead of the default branch, with
   * their open PR if any. Read-only. Public repos work without a token.
   */
  async workBranches(repo: string, _known: string[] = []): Promise<RepoWorkBranches> {
    const fullName = parseRepo(repo);
    const get = this.repoGetter(fullName);
    const info = (await get("", true)) as { default_branch?: string };
    const defaultBranch = String(info.default_branch ?? "main");
    if (!BRANCH.test(defaultBranch) || defaultBranch.includes("..")) throw new HttpError(502, "unexpected default branch name");
    // matching-refs returns [] (not 404) when there are none.
    const refs = ((await get("/git/matching-refs/heads/cw/", true)) as Array<{ ref?: string }>) ?? [];
    const names = refs.map((r) => String(r.ref ?? "").replace(/^refs\/heads\//, "")).filter((n) => WORK_BRANCH.test(n)).slice(0, 30);
    const pulls = (await get("/pulls?state=open&per_page=100", false)) as Array<{ number: number; html_url: string; draft?: boolean; head?: { ref?: string; repo?: { full_name?: string } | null } }> | null;
    const prFor = new Map<string, WorkBranch["pr"]>();
    for (const p of pulls ?? []) {
      const ref = p.head?.ref;
      if (ref && p.head?.repo?.full_name?.toLowerCase() === fullName.toLowerCase()) prFor.set(ref, { number: p.number, url: p.html_url, draft: Boolean(p.draft) });
    }
    const branches: WorkBranch[] = [];
    for (const name of names) {
      const cmp = (await get(`/compare/${defaultBranch}...${name}`, false)) as { ahead_by?: number; behind_by?: number; commits?: Array<{ commit?: { committer?: { date?: string } } }> } | null;
      if (!cmp || !cmp.ahead_by) continue; // merged (or nothing new): nothing to do
      const pr = prFor.get(name) ?? null;
      branches.push({
        name, aheadBy: cmp.ahead_by, behindBy: cmp.behind_by ?? 0,
        lastCommitAt: cmp.commits?.[cmp.commits.length - 1]?.commit?.committer?.date ?? null,
        pr, url: pr ? pr.url : `https://github.com/${fullName}/compare/${defaultBranch}...${name}?expand=1`,
      });
    }
    branches.sort((a, b) => (b.lastCommitAt ?? "").localeCompare(a.lastCommitAt ?? ""));
    return { repo: fullName, defaultBranch, branches, prsKnown: pulls !== null };
  }

  /**
   * Work done outside this dashboard that reached GitHub: every branch except the default branch and
   * cw/ (those are the dashboard's own, see workBranches) that is ahead of the default branch and had a
   * commit in the last maxAgeDays, with its newest commit message and open PR. claude/ branches come
   * from Claude Code on the web and project threads; other names were pushed from a computer (Claude
   * Code in a terminal or the desktop app, or by hand). Read-only.
   */
  async otherBranches(repo: string, maxAgeDays = 30, limit = 40): Promise<RepoActivity> {
    const fullName = parseRepo(repo);
    const get = this.repoGetter(fullName);
    const info = (await get("", true)) as { default_branch?: string };
    const defaultBranch = String(info.default_branch ?? "main");
    if (!BRANCH.test(defaultBranch) || defaultBranch.includes("..")) throw new HttpError(502, "unexpected default branch name");
    const refs = ((await get("/git/matching-refs/heads/", true)) as Array<{ ref?: string }>) ?? [];
    const names = refs.map((r) => String(r.ref ?? "").replace(/^refs\/heads\//, ""))
      .filter((n) => n !== defaultBranch && !n.startsWith("cw/") && BRANCH.test(n) && !n.includes("..") && !n.startsWith("/") && !n.endsWith("/"))
      // claude/ first: those are the sessions this view is mostly for, so they survive the limit.
      .sort((a, b) => Number(b.startsWith("claude/")) - Number(a.startsWith("claude/")))
      .slice(0, limit);
    const pulls = (await get("/pulls?state=open&per_page=100", false)) as Array<{ number: number; html_url: string; title?: string; draft?: boolean; head?: { ref?: string; repo?: { full_name?: string } | null } }> | null;
    const prFor = new Map<string, OtherBranch["pr"]>();
    for (const p of pulls ?? []) {
      const ref = p.head?.ref;
      if (ref && p.head?.repo?.full_name?.toLowerCase() === fullName.toLowerCase()) prFor.set(ref, { number: p.number, url: p.html_url, draft: Boolean(p.draft), title: String(p.title ?? "").slice(0, 200) });
    }
    const cutoff = Date.now() - maxAgeDays * 86_400_000;
    const branches: OtherBranch[] = [];
    // A few at a time: one compare call per branch, and GitHub frowns on bursts.
    for (let i = 0; i < names.length; i += 6) {
      const batch = await Promise.all(names.slice(i, i + 6).map(async (name) => {
        const cmp = (await get(`/compare/${defaultBranch}...${name}`, false)) as { ahead_by?: number; behind_by?: number; commits?: Array<{ commit?: { message?: string; committer?: { date?: string } } }> } | null;
        if (!cmp || !cmp.ahead_by) return null; // merged, or nothing new
        const last = cmp.commits?.[cmp.commits.length - 1]?.commit;
        const at = last?.committer?.date ?? null;
        if (at && Date.parse(at) < cutoff) return null;
        const pr = prFor.get(name) ?? null;
        const b: OtherBranch = {
          name, aheadBy: cmp.ahead_by, behindBy: cmp.behind_by ?? 0, lastCommitAt: at,
          lastCommitMessage: String(last?.message ?? "").split("\n")[0]!.slice(0, 200),
          origin: name.startsWith("claude/") ? "claude-web" : "pushed",
          pr, url: pr ? pr.url : `https://github.com/${fullName}/compare/${defaultBranch}...${name}?expand=1`,
        };
        return b;
      }));
      for (const b of batch) if (b) branches.push(b);
    }
    branches.sort((a, b) => (b.lastCommitAt ?? "").localeCompare(a.lastCommitAt ?? ""));
    return { repo: fullName, defaultBranch, branches, prsKnown: pulls !== null };
  }

  /** GET a path under /repos/<fullName>. required: throw a clear error instead of returning null. */
  private repoGetter(fullName: string): (path: string, required: boolean) => Promise<unknown> {
    const token = this.token();
    const headers = token ? this.headers(token) : { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "claudewrapper" };
    return async (path, required) => {
      const res = await this.fetchFn(`${API}/repos/${fullName}${path}`, { headers });
      if (res.ok) return res.json();
      if (!required) return null;
      if (res.status === 404) throw new HttpError(404, token ? `${fullName} not found, or the GitHub token can't see it` : `${fullName} not found (private repos need GitHub connected)`);
      if (res.status === 401) throw new HttpError(400, "GitHub rejected the token");
      if (res.status === 403) throw new HttpError(429, "GitHub refused (rate limit or missing permission); try again later");
      throw new HttpError(502, `GitHub answered ${res.status}`);
    };
  }

  /**
   * Clone into parentDir/folderName. Refuses to touch an existing folder. Private repos use the saved
   * token as a one-shot header; public repos need no token.
   */
  async clone(repo: string, parentDir: string, folderName?: string): Promise<{ path: string; fullName: string }> {
    const fullName = parseRepo(repo);
    const target = clonePath(parentDir, folderName || fullName.split("/")[1]!);
    if (!existsSync(resolve(parentDir))) throw new HttpError(400, `folder not found: ${parentDir}`);
    if (existsSync(target)) throw new HttpError(409, `${target} already exists; pick another folder name`);
    const token = this.token();
    let r = await this.git(...spread(this.withCloneOptions(cloneCommand(fullName, target, token))));
    // A saved token that is expired, or scoped to other repos, makes GitHub refuse even a public repo.
    // Try once more without it; this succeeds only if the repo is public.
    if (r.code !== 0 && token && AUTH_FAIL.test(r.stderr) && !existsSync(target)) {
      const retry = await this.git(...spread(this.withCloneOptions(cloneCommand(fullName, target, null))));
      if (retry.code === 0) r = retry;
    }
    if (r.code !== 0) {
      const msg = redact(r.stderr, this.token()).trim().split("\n").filter(Boolean).pop() ?? "git clone failed";
      throw new HttpError(AUTH_FAIL.test(r.stderr) ? 404 : 500,
        `git clone failed: ${msg}${this.token() ? "" : " (private repos need GitHub connected)"}`);
    }
    return { path: target, fullName };
  }

  protected token(): string | null {
    return this.read().github?.token ?? null;
  }

  /** Extra `git clone` options (hosted: a shallow clone). */
  protected cloneOptions(): string[] {
    return [];
  }
  private withCloneOptions(c: { args: string[]; env: NodeJS.ProcessEnv }): { args: string[]; env: NodeJS.ProcessEnv } {
    const [clone, ...rest] = c.args;
    return { args: [clone!, ...this.cloneOptions(), ...rest], env: c.env };
  }

  private headers(token: string): Record<string, string> {
    return { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "claudewrapper" };
  }

  private memory: Secrets = {};
  private read(): Secrets {
    if (!this.secretsPath) return this.memory;
    try { return JSON.parse(readFileSync(this.secretsPath, "utf8")) as Secrets; } catch { return {}; }
  }
  private write(s: Secrets): void {
    if (!this.secretsPath) { this.memory = s; return; }
    mkdirSync(dirname(this.secretsPath), { recursive: true, mode: 0o700 });
    const tmp = `${this.secretsPath}.tmp`;
    writeFileSync(tmp, JSON.stringify(s, null, 2), { mode: 0o600 });
    renameSync(tmp, this.secretsPath);
    try { chmodSync(this.secretsPath, 0o600); } catch { /* Windows: per-user profile ACL applies */ }
  }
}

/** Accept "owner/repo", "https://github.com/owner/repo(.git)" or "github.com/owner/repo". Nothing else. */
export function parseRepo(input: string): string {
  const s = input.trim().replace(/\/+$/, "").replace(/\.git$/, "");
  const m = /^(?:https:\/\/)?(?:www\.)?github\.com\/([^/?#]+\/[^/?#]+)$/i.exec(s);
  const fullName = m ? m[1]! : s;
  if (!OWNER_REPO.test(fullName) || fullName.includes("..")) throw new HttpError(400, "use a GitHub repo like owner/name or https://github.com/owner/name");
  return fullName;
}

/** parentDir + one plain folder name. No separators, no "..", no drive letters, no leading dash. */
export function clonePath(parentDir: string, folderName: string): string {
  const name = folderName.trim();
  if (!parentDir.trim()) throw new HttpError(400, "choose a folder to clone into");
  if (!/^[A-Za-z0-9._-]{1,100}$/.test(name) || name === "." || name === ".." || name.startsWith("-") || /[. ]$/.test(name)) {
    throw new HttpError(400, "folder name can use letters, numbers, dot, dash and underscore only");
  }
  if (/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(name)) throw new HttpError(400, "that folder name is reserved on Windows");
  const parent = resolve(parentDir.trim());
  const target = resolve(parent, name);
  if (dirname(target) !== parent || !target.startsWith(parent.endsWith(sep) ? parent : parent + sep)) throw new HttpError(400, "folder must be directly inside the chosen folder");
  return target;
}

/** git clone arguments and environment. The token, if any, goes only into the environment. */
export function cloneCommand(fullName: string, target: string, token: string | null): { args: string[]; env: NodeJS.ProcessEnv } {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" };
  for (const k of Object.keys(env)) if (k.startsWith("GIT_CONFIG_KEY_") || k.startsWith("GIT_CONFIG_VALUE_")) delete env[k];
  if (token) {
    const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
    env.GIT_CONFIG_COUNT = "2";
    // Header only for github.com, only for this process; never saved to .git/config.
    env.GIT_CONFIG_KEY_0 = "http.https://github.com/.extraheader";
    env.GIT_CONFIG_VALUE_0 = `AUTHORIZATION: basic ${basic}`;
    // Don't let a stored credential helper add or save a different login for this clone.
    env.GIT_CONFIG_KEY_1 = "credential.helper";
    env.GIT_CONFIG_VALUE_1 = "";
  } else {
    env.GIT_CONFIG_COUNT = "0";
  }
  return { args: ["clone", "--", `https://github.com/${fullName}.git`, target], env };
}

function redact(text: string, token: string | null): string {
  let t = text;
  if (token) {
    t = t.split(token).join("***");
    t = t.split(Buffer.from(`x-access-token:${token}`).toString("base64")).join("***");
  }
  return t;
}

function runGit(args: string[], env: NodeJS.ProcessEnv): Promise<{ code: number; stderr: string }> {
  return new Promise((done) => {
    execFile("git", args, { env, windowsHide: true, timeout: 10 * 60_000, maxBuffer: 4 * 1024 * 1024 }, (err, _stdout, stderr) => {
      if (err && (err as NodeJS.ErrnoException).code === "ENOENT") return done({ code: 127, stderr: "git is not installed or not on PATH (install Git for Windows)" });
      done({ code: err ? (typeof err.code === "number" ? err.code : 1) : 0, stderr: String(stderr) });
    });
  });
}

/**
 * Hosted: run git at the lowest CPU priority with one worker thread. git otherwise starts a thread per
 * CPU it can see (the host's, not the container's half CPU), which starved the web app for so long that
 * it missed its health check.
 */
export const gentleGit: GitRunner = (args, env) => runGitNice(args, env);

function runGitNice(args: string[], env: NodeJS.ProcessEnv): Promise<{ code: number; stderr: string }> {
  return new Promise((done) => {
    execFile("nice", ["-n", "19", "git", ...GENTLE_GIT_CONFIG, ...args], { env, timeout: 10 * 60_000, maxBuffer: 4 * 1024 * 1024 }, (err, _stdout, stderr) => {
      done({ code: err ? (typeof err.code === "number" ? err.code : 1) : 0, stderr: String(stderr) });
    });
  });
}

/** One thread for packing, unpacking and checkout. */
export const GENTLE_GIT_CONFIG = ["-c", "pack.threads=1", "-c", "index.threads=1", "-c", "checkout.workers=1", "-c", "core.preloadIndex=false"];

/** Demo mode: sample repos and a pretend clone, no network. */
export class DemoGitHub extends GitHubConnector {
  constructor() {
    super(null, async (url) => ({
      ok: true, status: 200, headers: { get: () => null },
      json: async () => (url.endsWith("/user") ? { login: "demo-user" } : []),
    }), async () => ({ code: 0, stderr: "" }));
  }
  override async repos(): Promise<GitHubRepo[]> {
    if (!this.status().connected) throw new HttpError(400, "connect GitHub first");
    const now = Date.now();
    return [
      ["demo-user/payments-api", false, "Payments service"], ["demo-user/marketing-site", false, "Public site"],
      ["demo-org/inventory-service", true, "Inventory and orders"], ["demo-user/dotfiles", false, null],
    ].map(([fullName, priv, description], i) => ({
      fullName: fullName as string, name: (fullName as string).split("/")[1]!, owner: (fullName as string).split("/")[0]!,
      private: priv as boolean, description: description as string | null, defaultBranch: "main",
      updatedAt: new Date(now - i * 86_400_000).toISOString(), cloneUrl: `https://github.com/${fullName}.git`,
    }));
  }
  /** Sample: the first of the project's own sessions has a branch waiting, with no PR yet. */
  override async workBranches(repo: string, known: string[] = []): Promise<RepoWorkBranches> {
    const fullName = parseRepo(repo);
    const branches: WorkBranch[] = known.slice(0, 2).map((name, i) => ({
      name, aheadBy: 3 - i, behindBy: i, lastCommitAt: new Date(Date.now() - (i + 1) * 3_600_000).toISOString(),
      pr: i === 1 ? { number: 12, url: `https://github.com/${fullName}/pull/12`, draft: false } : null,
      url: i === 1 ? `https://github.com/${fullName}/pull/12` : `https://github.com/${fullName}/compare/main...${name}?expand=1`,
    }));
    return { repo: fullName, defaultBranch: "main", branches, prsKnown: true };
  }
  /** Sample: one Claude Code on the web branch with a PR, one pushed from a PC. */
  override async otherBranches(repo: string): Promise<RepoActivity> {
    const fullName = parseRepo(repo);
    const at = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString();
    return {
      repo: fullName, defaultBranch: "main", prsKnown: true,
      branches: [
        { name: "claude/fix-refund-rounding-x7k2", aheadBy: 2, behindBy: 0, lastCommitAt: at(2), lastCommitMessage: "Round refunds to the cent before comparing", origin: "claude-web",
          pr: { number: 14, url: `https://github.com/${fullName}/pull/14`, draft: false, title: "Fix refund rounding" }, url: `https://github.com/${fullName}/pull/14` },
        { name: "feature/webhook-retries", aheadBy: 5, behindBy: 3, lastCommitAt: at(20), lastCommitMessage: "Retry failed webhooks with backoff", origin: "pushed",
          pr: null, url: `https://github.com/${fullName}/compare/main...feature/webhook-retries?expand=1` },
      ],
    };
  }
  override async clone(repo: string, parentDir: string, folderName?: string): Promise<{ path: string; fullName: string }> {
    const fullName = parseRepo(repo);
    // Demo never touches the disk: build the path the same way, but don't require the parent to exist.
    const name = folderName || fullName.split("/")[1]!;
    clonePath(parentDir.replace(/^[A-Za-z]:\\/, "/demo/"), name); // same validation rules
    const winSep = /^[A-Za-z]:\\/.test(parentDir) ? "\\" : "/";
    return { path: `${parentDir.replace(/[\\/]+$/, "")}${winSep}${name}`, fullName };
  }
}

/**
 * Hosted mode: the GitHub token is a Cloudflare secret that the Worker adds to outbound requests, so
 * the app inside the container never holds it. The connector always reports "connected" and uses a
 * placeholder that the Worker replaces; connecting or removing a token here isn't possible.
 */
export class ManagedGitHub extends GitHubConnector {
  constructor(fetchFn?: FetchFn, git: GitRunner = gentleGit) {
    super(null, fetchFn, git);
  }
  /**
   * Latest commit only. The container has half a CPU and loses its disk on every restart, so a full
   * history clone of a big repo took long enough (and used enough CPU) that the app stopped answering
   * and the dashboard restarted it, which wiped the clone and started the loop again.
   */
  protected override cloneOptions(): string[] {
    return ["--depth", "1", "--no-tags"];
  }
  override status(): ConnectorStatus {
    return { id: "github", connected: true, login: "token set on the server", tokenHint: null, savedAt: null };
  }
  override async connect(): Promise<ConnectorStatus> {
    throw new HttpError(400, "On the hosted dashboard the GitHub token is a Cloudflare secret (GITHUB_TOKEN). Change it with: npx wrangler secret put GITHUB_TOKEN");
  }
  override disconnect(): ConnectorStatus {
    throw new HttpError(400, "On the hosted dashboard the GitHub token is a Cloudflare secret. Remove it with: npx wrangler secret delete GITHUB_TOKEN");
  }
  protected override token(): string {
    return "managed-by-worker";
  }
  protected override rejectedMessage(): string {
    return "GitHub rejected the token (expired or mistyped?). Make a new fine-grained token and set it with  npx wrangler secret put GITHUB_TOKEN, then reload.";
  }
}
