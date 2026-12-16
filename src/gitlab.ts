// GitLab connector: read-only, like the GitHub one. Lists the projects you are a member of with a
// personal access token and clones one into a local folder. gitlab.com or a self-managed server.
//
// Token handling is the same as GitHub's (src/github.ts):
//  - saved only in the local secrets file, never returned to the page (masked hint only);
//  - sent only to the configured GitLab server: API calls use the PRIVATE-TOKEN header, and clone
//    passes it as a one-shot HTTP header scoped to that server's URL through GIT_CONFIG_* environment
//    variables, so it's not in the command line, the remote URL or .git/config;
//  - removed from anything git prints before it can reach an error message.
//
// TLS: a server whose certificate this computer doesn't trust (self-signed, internal CA) gets a clear
// error with the fix. The check is never switched off.

import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { HttpError } from "./manager.js";
import { clonePath, maskToken, redact, runGit, type FetchFn, type GitRunner } from "./github.js";
import type { ConnectorStatus, RemoteRepo, RepoProvider } from "./repos.js";
import { SecretStore } from "./secrets.js";

export const GITLAB_COM = "https://gitlab.com";
/** A path segment of a GitLab group or project. */
const SEGMENT = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,254}$/;
const AUTH_FAIL = /not found|could not read Username|Authentication failed|HTTP Basic: Access denied|403|401/i;
const TLS_CODES = new Set(["SELF_SIGNED_CERT_IN_CHAIN", "DEPTH_ZERO_SELF_SIGNED_CERT", "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "UNABLE_TO_GET_ISSUER_CERT", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY", "CERT_UNTRUSTED", "CERT_HAS_EXPIRED", "ERR_TLS_CERT_ALTNAME_INVALID"]);
const GIT_TLS = /SSL certificate problem|server certificate verification failed|unable to get local issuer certificate|self[- ]signed certificate|schannel: .*(certificate|revocation)/i;

/** https://host[:port][/path], no credentials, query or fragment, no trailing slash. https only. */
export function normalizeBaseUrl(input: string | undefined | null): string {
  const raw = (input ?? "").trim() || GITLAB_COM;
  let u: URL;
  try { u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`); } catch { throw new HttpError(400, "that GitLab address isn't a valid URL"); }
  if (u.protocol !== "https:") throw new HttpError(400, "GitLab address must start with https:// (the token is never sent over plain http)");
  if (u.username || u.password) throw new HttpError(400, "leave the user name and password out of the GitLab address");
  if (u.search || u.hash) throw new HttpError(400, "the GitLab address can't have ? or # parts");
  const path = u.pathname.replace(/\/+$/, "");
  if (path.split("/").some((s) => s === ".." || s === ".")) throw new HttpError(400, "that GitLab address isn't valid");
  return `https://${u.host}${path}`;
}

/**
 * Accept "group/name", "group/sub/name", or a URL on the given GitLab server (with or without .git,
 * or a page inside the project like /-/tree/main). Returns the project path. Anything else throws.
 */
export function parseGitLabRepo(input: string, baseUrl: string = GITLAB_COM): string {
  let s = input.trim();
  const base = normalizeBaseUrl(baseUrl);
  // A URL: has a scheme, or starts with this server's host name (or gitlab.com) without one.
  const first = s.split("/")[0]!.toLowerCase();
  if (/^[a-z][a-z0-9+.-]*:/i.test(s) || first === new URL(base).host.toLowerCase() || first === "gitlab.com" || first === "www.gitlab.com") {
    let u: URL;
    try { u = new URL(/^https?:\/\//i.test(s) ? s : `https://${s}`); } catch { throw new HttpError(400, "use a GitLab project like group/name or its https:// address"); }
    const b = new URL(base);
    const sameHost = u.host.toLowerCase().replace(/^www\.gitlab\.com$/, "gitlab.com") === b.host.toLowerCase();
    if (u.protocol !== "https:" || !sameHost || u.username || u.password) {
      throw new HttpError(400, `that address isn't on ${base}; ${sameHost ? "use https://" : "connect GitLab with that server's address first (Settings › GitHub, GitLab & repos)"}`);
    }
    const prefix = b.pathname.replace(/\/+$/, "");
    if (prefix && !u.pathname.toLowerCase().startsWith(prefix.toLowerCase() + "/")) throw new HttpError(400, `that address isn't under ${base}`);
    s = decodeURIComponent(u.pathname.slice(prefix.length));
  }
  s = s.replace(/^\/+/, "").split("/-/")[0]!.replace(/\/+$/, "").replace(/\.git$/, "");
  const parts = s.split("/");
  if (parts.length < 2 || parts.length > 20 || !parts.every((p) => SEGMENT.test(p) && !p.includes("..") && !p.endsWith("."))) {
    throw new HttpError(400, "use a GitLab project like group/name or its https:// address");
  }
  return parts.join("/");
}

/** git clone arguments and environment. The token, if any, goes only into the environment. */
export function gitlabCloneCommand(baseUrl: string, path: string, target: string, token: string | null): { args: string[]; env: NodeJS.ProcessEnv } {
  const base = normalizeBaseUrl(baseUrl);
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" };
  for (const k of Object.keys(env)) if (k.startsWith("GIT_CONFIG_KEY_") || k.startsWith("GIT_CONFIG_VALUE_")) delete env[k];
  if (token) {
    // GitLab takes any non-blank user name with a personal access token as the password.
    const basic = Buffer.from(`oauth2:${token}`).toString("base64");
    env.GIT_CONFIG_COUNT = "2";
    // Header only for this GitLab server's URL, only for this process; never saved to .git/config.
    env.GIT_CONFIG_KEY_0 = `http.${base}/.extraheader`;
    env.GIT_CONFIG_VALUE_0 = `Authorization: Basic ${basic}`;
    env.GIT_CONFIG_KEY_1 = "credential.helper";
    env.GIT_CONFIG_VALUE_1 = "";
  } else {
    env.GIT_CONFIG_COUNT = "0";
  }
  return { args: ["clone", "--", `${base}/${path}.git`, target], env };
}

/** A clear message for a fetch that never got an answer (TLS, DNS, refused). */
export function networkError(e: unknown, base: string): HttpError {
  const cause = (e as { cause?: { code?: string } })?.cause;
  const code = cause?.code ?? (e as { code?: string })?.code ?? "";
  const host = (() => { try { return new URL(base).host; } catch { return base; } })();
  if (TLS_CODES.has(code)) return new HttpError(502, tlsHelp(host, code));
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") return new HttpError(502, `can't find ${host}; check the address, and your VPN if it's an internal server`);
  if (code === "ECONNREFUSED" || code === "ETIMEDOUT" || code === "UND_ERR_CONNECT_TIMEOUT" || code === "ECONNRESET") return new HttpError(502, `can't reach ${host} (${code}); check the address, and your VPN if it's an internal server`);
  return new HttpError(502, `couldn't reach ${host}${code ? ` (${code})` : ""}`);
}

function tlsHelp(host: string, code: string): string {
  return `${host} uses a certificate this computer doesn't trust${code ? ` (${code})` : ""}, usually a self-signed or company certificate. claudeWrapper won't skip the check. Fix: save your company's CA certificate as a .pem file, set the environment variable NODE_EXTRA_CA_CERTS to its path and restart claudeWrapper; for cloning, also run  git config --global http.sslCAInfo <that file>  (or ask IT for the CA file).`;
}

export class GitLabConnector implements RepoProvider {
  readonly id = "gitlab" as const;
  private readonly store: SecretStore;
  constructor(
    secrets: string | null | SecretStore,
    private readonly fetchFn: FetchFn = fetch as unknown as FetchFn,
    private readonly git: GitRunner = runGit,
  ) {
    this.store = secrets instanceof SecretStore ? secrets : new SecretStore(secrets);
  }

  status(): ConnectorStatus {
    const g = this.store.read().gitlab;
    return { id: "gitlab", connected: Boolean(g), login: g?.login ?? null, tokenHint: g ? maskToken(g.token) : null, savedAt: g?.savedAt ?? null, baseUrl: g?.baseUrl ?? null };
  }

  /** The configured server, or gitlab.com. */
  baseUrl(): string {
    return this.store.read().gitlab?.baseUrl ?? GITLAB_COM;
  }

  /**
   * Check the token with the server (who it belongs to, and that it can read repos), then save it.
   * Returns the masked status, never the token.
   */
  async connect(token: string, baseUrl?: string): Promise<ConnectorStatus> {
    const t = token.trim();
    // Self-managed servers can set their own prefix (default glpat-), so don't insist on one.
    if (!/^[A-Za-z0-9_.+/=-]{16,512}$/.test(t)) throw new HttpError(400, "that doesn't look like a GitLab personal access token");
    const base = normalizeBaseUrl(baseUrl);
    const res = await this.get(base, t, "/user");
    if (res.status === 401) throw new HttpError(400, "GitLab rejected the token (expired, revoked, or for another server)");
    if (res.status === 403) throw new HttpError(400, "GitLab refused: the token needs the read_api scope");
    if (!res.ok) throw new HttpError(502, `GitLab answered ${res.status}`);
    const user = (await res.json()) as { username?: string };
    if (!user.username) throw new HttpError(502, `${base} didn't return a GitLab user; is this a GitLab address?`);
    // Scopes: listing needs read_api (or api); cloning needs read_repository (or api/write_repository).
    // Servers older than GitLab 15.5 have no /self endpoint; then the clone will tell.
    const self = await this.get(base, t, "/personal_access_tokens/self").catch(() => null);
    if (self?.ok) {
      const scopes = ((await self.json()) as { scopes?: string[] }).scopes ?? [];
      const missing = [
        !scopes.some((s) => s === "read_api" || s === "api") ? "read_api" : "",
        !scopes.some((s) => s === "read_repository" || s === "write_repository" || s === "api") ? "read_repository" : "",
      ].filter(Boolean);
      if (missing.length) throw new HttpError(400, `the token is missing the ${missing.join(" and ")} scope${missing.length > 1 ? "s" : ""}; make a new one with read_api and read_repository`);
    }
    this.store.update((s) => { s.gitlab = { token: t, login: user.username!, savedAt: new Date().toISOString(), baseUrl: base }; });
    return this.status();
  }

  disconnect(): ConnectorStatus {
    this.store.update((s) => { delete s.gitlab; });
    return this.status();
  }

  /** Projects you are a member of, most recent activity first (up to 1,000). */
  async repos(): Promise<RemoteRepo[]> {
    const g = this.store.read().gitlab;
    if (!g) throw new HttpError(400, "connect GitLab first");
    const out: RemoteRepo[] = [];
    for (let page = 1; page <= 10; page++) {
      const res = await this.get(g.baseUrl, g.token, `/projects?membership=true&simple=true&archived=false&order_by=last_activity_at&sort=desc&per_page=100&page=${page}`);
      if (res.status === 401) throw new HttpError(400, "GitLab rejected the saved token; remove it and connect again");
      if (!res.ok) throw new HttpError(502, `GitLab answered ${res.status}`);
      const batch = (await res.json()) as Array<Record<string, unknown>>;
      for (const r of batch) {
        const path = String(r.path_with_namespace ?? "");
        try { parseGitLabRepo(path, g.baseUrl); } catch { continue; } // unexpected names are left out, not cloned
        const ns = path.split("/").slice(0, -1).join("/");
        out.push({
          provider: "gitlab", fullName: path, name: String(r.path ?? path.split("/").pop()), owner: ns,
          // simple=true leaves out visibility; anything we can't confirm as public counts as private.
          private: r.visibility !== "public",
          description: (r.description as string | null) || null, defaultBranch: String(r.default_branch ?? "main"),
          updatedAt: String(r.last_activity_at ?? ""), cloneUrl: `${g.baseUrl}/${path}.git`, webUrl: `${g.baseUrl}/${path}`,
        });
      }
      if (batch.length < 100) break;
    }
    return out;
  }

  /** Clone into parentDir/folderName. Refuses to touch an existing folder. */
  async clone(repo: string, parentDir: string, folderName?: string): Promise<{ path: string; fullName: string }> {
    const g = this.store.read().gitlab;
    const base = g?.baseUrl ?? GITLAB_COM;
    const path = parseGitLabRepo(repo, base);
    const target = clonePath(parentDir, folderName || path.split("/").pop()!);
    if (!existsSync(resolve(parentDir))) throw new HttpError(400, `folder not found: ${parentDir}`);
    if (existsSync(target)) throw new HttpError(409, `${target} already exists; pick another folder name`);
    const token = g?.token ?? null;
    let r = await this.git(...split(gitlabCloneCommand(base, path, target, token)));
    // An expired or revoked token makes GitLab refuse even a public project (checked against gitlab.com).
    // Try once more without it; this succeeds only if the project is public.
    if (r.code !== 0 && token && AUTH_FAIL.test(r.stderr) && !GIT_TLS.test(r.stderr) && !existsSync(target)) {
      const retry = await this.git(...split(gitlabCloneCommand(base, path, target, null)));
      if (retry.code === 0) r = retry;
    }
    if (r.code !== 0) {
      const clean = redact(r.stderr, token).split(token ? Buffer.from(`oauth2:${token}`).toString("base64") : "\u0000").join("***");
      const host = new URL(base).host;
      if (GIT_TLS.test(clean)) throw new HttpError(502, `git clone failed: ${tlsHelp(host, "")}`);
      const msg = clean.trim().split("\n").filter(Boolean).pop() ?? "git clone failed";
      throw new HttpError(AUTH_FAIL.test(clean) ? 404 : 500, `git clone failed: ${msg}${token ? " (the saved GitLab token was refused or can't see this project)" : " (private projects need GitLab connected)"}`);
    }
    return { path: target, fullName: path };
  }

  private async get(base: string, token: string, path: string) {
    try {
      return await this.fetchFn(`${base}/api/v4${path}`, { headers: { "private-token": token, accept: "application/json", "user-agent": "claudewrapper" } });
    } catch (e) {
      throw networkError(e, base);
    }
  }
}

const split = (c: { args: string[]; env: NodeJS.ProcessEnv }): [string[], NodeJS.ProcessEnv] => [c.args, c.env];

/** Demo mode: sample projects and a pretend clone, no network. */
export class DemoGitLab extends GitLabConnector {
  constructor() {
    super(null, async (url) => ({
      ok: true, status: 200, headers: { get: () => null },
      json: async () => (url.endsWith("/user") ? { username: "demo-user" } : url.endsWith("/self") ? { scopes: ["read_api", "read_repository"] } : []),
    }), async () => ({ code: 0, stderr: "" }));
  }
  override async repos(): Promise<RemoteRepo[]> {
    if (!this.status().connected) throw new HttpError(400, "connect GitLab first");
    const base = this.baseUrl();
    const now = Date.now();
    return ([["acme/platform/billing-api", true, "Billing service"], ["acme/web/storefront", true, "Customer site"], ["demo-user/notes", false, null]] as const)
      .map(([path, priv, description], i) => ({
        provider: "gitlab" as const, fullName: path, name: path.split("/").pop()!, owner: path.split("/").slice(0, -1).join("/"), private: priv,
        description, defaultBranch: "main", updatedAt: new Date(now - (i + 1) * 43_200_000).toISOString(), cloneUrl: `${base}/${path}.git`, webUrl: `${base}/${path}`,
      }));
  }
  override async clone(repo: string, parentDir: string, folderName?: string): Promise<{ path: string; fullName: string }> {
    const path = parseGitLabRepo(repo, this.baseUrl());
    const name = folderName || path.split("/").pop()!;
    clonePath(parentDir.replace(/^[A-Za-z]:\\/, "/demo/"), name);
    const winSep = /^[A-Za-z]:\\/.test(parentDir) ? "\\" : "/";
    return { path: `${parentDir.replace(/[\\/]+$/, "")}${winSep}${name}`, fullName: path };
  }
}
