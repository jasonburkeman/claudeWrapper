// Command-center web server (design §3). Local only: binds 127.0.0.1, checks the Host header
// (DNS rebinding) and requires a per-run token on every API call (cross-site requests),
// because the sessions it drives can edit files and run commands.

import { LIMITS as ATTACH_LIMITS } from "./attachments.js";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, dirname, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash, randomBytes } from "node:crypto";
import { explainFailure, HttpError, SessionManager } from "./manager.js";
import { mockQuery } from "./mock.js";
import { EFFORTS, MODELS, parseTier, PRICE_TABLE_MAX_AGE_DAYS, PRICE_TABLE_VERSION, priceTableAgeDays, type Effort, type Tier } from "./models.js";
import { resolveMention } from "./mention.js";
import { seedDemo } from "./demo.js";
import { listFolders } from "./folders.js";
import { bundleForClaudeAi, parseExport, summarize, writeImport, type ParsedExport } from "./claudeai.js";
import { ZipError } from "./zip.js";
import { authStatus, type AuthInfo } from "./auth.js";
import { paidLedgerPath } from "./agent/cli.js";
import { OpenRouterAgentModel, readOpenRouterKey, type ChatModel } from "./agent/model.js";
import { DEFAULT_CAPS, FileLedger, MemoryLedger, MoneyGuard } from "./agent/money.js";
import { DemoGitHub, GitHubConnector, ManagedGitHub, defaultCloneDir, defaultSecretsPath, parseRepo } from "./github.js";
import { DemoGitLab, GitLabConnector, normalizeBaseUrl } from "./gitlab.js";
import type { RemoteRepo } from "./repos.js";
import { insideWorkspace, pushWork, recapFromMessages, resumeWorkBranch, type HostedConfig } from "./hosted.js";
import { demoDiscovered, demoReport, pathKey, scanClaudeCode, type DiscoveredProject, type ScanResult } from "./discover.js";
import { demoTranscript, readTranscript, type ReadTranscript } from "./transcript.js";
import { branchItems, claudeCodeItems, coworkItems, demoOutside, scanCowork, type CoworkSession, type OutsideItem } from "./outside.js";
import { syncedItems, validateSnapshot } from "./sync.js";
import { DemoProvider, OpenRouter, type ExternalProvider } from "./providers.js";

const here = dirname(fileURLToPath(import.meta.url));
const WEB = join(here, "..", "web");

export interface ServerOptions {
  port: number;
  demo: boolean;
  storePath: string | null;
  /** Override Claude Code discovery (tests). May return just the projects or a full scan result. */
  discover?: (dir?: string) => Promise<DiscoveredProject[] | ScanResult>;
  /** Sign-in check (tests). Default: ask the bundled Claude Code. */
  auth?: () => Promise<AuthInfo>;
  /** GitHub connector (tests). Default: demo sample data in demo mode, else the local secrets file. */
  github?: GitHubConnector;
  /** GitLab connector (tests). Default: demo sample data in demo mode, none on hosted, else the local secrets file. */
  gitlab?: GitLabConnector | null;
  /** Override the Cowork scan (tests). Default: the desktop app's folders on this computer. */
  cowork?: () => CoworkSession[];
  /** Read a Claude Code session's conversation (tests). Default: its file on this computer. */
  readTranscript?: ReadTranscript;
  /** Hosted mode (Cloudflare container): see src/hosted.ts. */
  hosted?: HostedConfig & { onFlush?: () => void; git?: Parameters<typeof pushWork>[3] };
  /** Non-Claude models (tests). Default: demo models in demo mode, else OpenRouter if OPENROUTER_API_KEY is set. */
  external?: ExternalProvider | null;
  /** Agent mode for non-Claude models (tests). Default: on for the PC with an OpenRouter key; off on hosted and in demo. */
  agent?: { guard: MoneyGuard; model: (id: string) => Promise<ChatModel | null> } | null;
}

export async function startServer(opts: ServerOptions): Promise<{ url: string; close: () => Promise<void>; manager: SessionManager; token: string }> {
  const hosted = opts.hosted ?? null;
  const github = opts.github ?? (hosted ? new ManagedGitHub() : opts.demo ? new DemoGitHub() : new GitHubConnector(opts.storePath ? defaultSecretsPath() : null));
  // Hosted: the Worker only injects a GitHub token, so GitLab is a PC-only connector.
  const gitlab = opts.gitlab !== undefined ? opts.gitlab : hosted ? null : opts.demo ? new DemoGitLab() : new GitLabConnector(opts.storePath ? defaultSecretsPath() : null);
  if (hosted) mkdirSync(hosted.workspace, { recursive: true });
  // Read the OpenRouter key once and take it out of the environment, so Claude Code (and its Bash tool) never sees it.
  const orKey = process.env.OPENROUTER_API_KEY;
  delete process.env.OPENROUTER_API_KEY;
  const external = opts.external !== undefined ? opts.external : opts.demo ? new DemoProvider() : new OpenRouter(() => orKey);
  // Agent mode (docs/agent-harness.md): PC only (H5). Paid calls are logged next to the app's state.
  const caps = { perSessionUSD: positive(process.env.CW_AGENT_CAP_SESSION_USD, DEFAULT_CAPS.perSessionUSD), perDayUSD: positive(process.env.CW_AGENT_CAP_DAY_USD, DEFAULT_CAPS.perDayUSD) };
  const agent = opts.agent !== undefined ? opts.agent : hosted || opts.demo || !orKey ? null : {
    guard: new MoneyGuard(caps, opts.storePath ? new FileLedger(paidLedgerPath()) : new MemoryLedger()),
    model: async (id: string): Promise<ChatModel | null> => {
      const m = (await external?.models().catch(() => []))?.find((x) => x.id === id && x.supportsTools);
      const k = readOpenRouterKey({ OPENROUTER_API_KEY: orKey });
      return m && "key" in k ? new OpenRouterAgentModel(m.id, m.name, { inPerM: m.inPerM, outPerM: m.outPerM }, () => k.key) : null;
    },
  };
  let authCache: { at: number; info: AuthInfo } | null = null;
  const manager = new SessionManager(opts.demo ? mockQuery() : undefined, opts.storePath, {
    validatePaths: !opts.demo,
    external,
    agent,
    // PC only: continuing a Claude Code session reads its conversation from this computer's disk.
    ...(hosted ? {} : { readTranscript: opts.readTranscript ?? (opts.demo ? demoTranscript : readTranscript) }),
    // Claude costs real money only on an API key or auth token, not on the Max sign-in (docs/agent-harness.md).
    claudePaid: () => authCache?.info.kind === "api-key" || authCache?.info.kind === "auth-token",
    ...(hosted ? {
      hosted: {
        workspace: hosted.workspace,
        monthlyBudgetUSD: hosted.monthlyBudgetUSD,
        ...(hosted.onFlush ? { onFlush: hosted.onFlush } : {}),
        reclone: async (p, sessionId) => {
          await github.clone(p.repo!, dirname(p.path), basename(p.path));
          await resumeWorkBranch(p.path, sessionId, hosted.git);
        },
        afterTurn: (dir, sessionId, turn) => pushWork(dir, sessionId, turn, hosted.git),
        recap: (messages) => recapFromMessages(messages),
        restartReason: hosted.restartReason ?? null,
      },
    } : {}),
  });
  const discover = async (dir?: string): Promise<ScanResult> => {
    if (opts.discover) {
      const r = await opts.discover(dir);
      return Array.isArray(r) ? { projects: r, report: null as never } : r;
    }
    if (opts.demo) {
      const projects = demoDiscovered().filter((p) => !dir || pathKey(p.path) === pathKey(dir));
      return { projects, report: demoReport(projects) };
    }
    return scanClaudeCode(dir ? { dir } : {});
  };
  if (opts.demo && manager.listProjects().length === 0) await seedDemo(manager);

  // Hosted: derive the page token from the Worker's secret, which survives container restarts (sleep,
  // deploys). A random per-process token made every open tab fail with 401 after each restart.
  const token = hosted?.upstreamSecret
    ? createHash("sha256").update(`cw-page-token:${hosted.upstreamSecret}`).digest("hex").slice(0, 48)
    : randomBytes(24).toString("hex");
  const clients = new Set<ServerResponse>();
  const broadcast = (event: string, data: unknown) => {
    const line = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const c of clients) c.write(line);
  };
  manager.on("update", (d) => broadcast("update", d));
  manager.on("delta", (d) => broadcast("delta", d));
  manager.on("step", (d) => broadcast("step", d));
  manager.on("progress", (d) => broadcast("progress", d));
  manager.on("alert", (d) => broadcast("alert", d));
  manager.on("plan", (d) => broadcast("plan", d));
  manager.on("auth", (d) => { authCache = null; broadcast("auth", d); });
  const checkAuth = async (fresh: boolean): Promise<AuthInfo> => {
    if (!fresh && authCache && Date.now() - authCache.at < 60_000) return authCache.info;
    const info = await (opts.auth ?? (() => authStatus()))();
    authCache = { at: Date.now(), info };
    return info;
  };

  // The wrapper's own Agent SDK sessions live in Claude Code's store too; don't offer them back as
  // "Claude Code sessions". A linked one (continued in place) is Bart's session: keep it listed,
  // pointing at the dashboard session that continues it.
  const ownAndContinued = () => {
    const all = manager.listSessions();
    const own = new Set(all.filter((x) => !x.linked).map((x) => x.claudeSessionId).filter((x): x is string => Boolean(x)));
    const continuedIn = new Map<string, string>();
    for (const x of all) if (x.importedFrom && (!continuedIn.has(x.importedFrom) || x.linked)) continuedIn.set(x.importedFrom, x.id);
    return { own, continuedIn };
  };

  const BRANCH_TTL_MS = 3 * 60_000;
  // Work outside the dashboard: GitHub branches (everywhere), plus Claude Code and Cowork sessions on
  // this computer (local) or as last sent by `cw sync` from the PC (hosted). See src/outside.ts.
  let accountCache: { at: number; repos: AccountRepo[]; error: string | null; gitlab: AccountRepo[]; gitlabError: string | null } | null = null;
  let outsideGhCache: { at: number; items: OutsideItem[]; errors: { projectId: string; error: string }[]; prsKnown: boolean } | null = null;
  const outside = async (fresh: boolean) => {
    const projects = manager.listProjects();
    const refs = projects.map((p) => ({ id: p.id, path: p.path, repo: p.repo ?? null }));
    if (fresh || !outsideGhCache || Date.now() - outsideGhCache.at > BRANCH_TTL_MS) {
      const items: OutsideItem[] = [];
      const errors: { projectId: string; error: string }[] = [];
      let prsKnown = true;
      // One repo at a time: each makes one compare call per branch.
      for (const p of projects) {
        if (!p.repo) continue;
        try {
          const r = await withTimeout(github.otherBranches(p.repo), 30_000, "GitHub didn't answer in 30 s");
          items.push(...branchItems(p.id, r.branches));
          prsKnown &&= r.prsKnown;
        } catch (e) {
          errors.push({ projectId: p.id, error: e instanceof Error ? e.message : String(e) });
        }
      }
      outsideGhCache = { at: Date.now(), items, errors, prsKnown };
    }
    let local: OutsideItem[] = [];
    let localError: string | null = null;
    let pc: { mode: "this-pc" | "synced" | "none"; device: string | null; syncedAt: string | null; coworkFound: boolean | null } = { mode: "none", device: null, syncedAt: null, coworkFound: null };
    if (hosted) {
      const snap = manager.synced();
      local = syncedItems(snap, refs);
      pc = { mode: snap ? "synced" : "none", device: snap?.device ?? null, syncedAt: snap?.receivedAt ?? null, coworkFound: null };
    } else if (opts.demo && !opts.discover) {
      local = demoOutside(refs);
      pc = { mode: "this-pc", device: "this computer", syncedAt: null, coworkFound: true };
    } else {
      const { own, continuedIn } = ownAndContinued();
      try {
        const { projects: found } = await discover();
        local.push(...claudeCodeItems(found, refs, own).map((x) => ({ ...x, continued: continuedIn.has(x.sessionId!), continuedIn: continuedIn.get(x.sessionId!) ?? null })));
      } catch (e) { localError = e instanceof Error ? e.message : String(e); }
      let coworkFound = false;
      try {
        const cw = opts.cowork ? { sessions: opts.cowork(), rootsFound: ["(test)"] } : scanCowork();
        coworkFound = cw.rootsFound.length > 0;
        local.push(...coworkItems(cw.sessions, refs));
      } catch (e) { localError ??= e instanceof Error ? e.message : String(e); }
      pc = { mode: "this-pc", device: "this computer", syncedAt: null, coworkFound };
    }
    const items = [...outsideGhCache.items, ...local].sort((a, b) => b.at.localeCompare(a.at));
    return {
      checkedAt: new Date(outsideGhCache.at).toISOString(), items,
      github: { errors: outsideGhCache.errors, prsKnown: outsideGhCache.prsKnown, unlinked: projects.filter((p) => !p.repo).map((p) => p.id) },
      pc: { ...pc, error: localError },
    };
  };

  const server = createServer((req, res) => {
    handle(req, res).catch((e: unknown) => {
      const status = e instanceof HttpError ? e.status : 500;
      if (status === 500) console.error(e);
      send(res, status, { error: e instanceof Error ? e.message : String(e) });
    });
  });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (hosted) {
      // The Worker checks the Cloudflare Access login, then forwards with this secret. Nothing else gets in.
      if (req.url === "/healthz") { res.writeHead(200, { "content-type": "text/plain" }); res.end("ok"); return; }
      if (hosted.upstreamSecret && req.headers["x-cw-upstream"] !== hosted.upstreamSecret) throw new HttpError(403, "requests must come through the dashboard's Cloudflare Worker");
    } else {
      const host = (req.headers.host ?? "").replace(/:\d+$/, "");
      if (host !== "127.0.0.1" && host !== "localhost") throw new HttpError(403, "local access only");
    }
    const url = new URL(req.url ?? "/", `http://${req.headers.host}`);
    const path = url.pathname;

    // Static UI. The token is injected into the page so only this page can call the API.
    if (req.method === "GET" && (path === "/" || path === "/index.html")) {
      const html = readFileSync(join(WEB, "index.html"), "utf8").replace("__CW_TOKEN__", token).replace("__CW_MODE__", hosted ? "hosted" : opts.demo ? "demo" : "live");
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(html);
      return;
    }
    if (req.method === "GET" && (path === "/app.js" || path === "/help.js" || path === "/style.css")) {
      res.writeHead(200, { "content-type": path.endsWith(".js") ? "text/javascript" : "text/css", "cache-control": "no-store" });
      res.end(readFileSync(join(WEB, path.slice(1))));
      return;
    }

    if (!path.startsWith("/api/")) throw new HttpError(404, "not found");
    // POST /api/outside/sync : the PC's session list from `cw sync`. The Worker sets x-cw-service only
    // after checking the Cloudflare Access service token, and only for this path (it removes any
    // x-cw-service a client sent). It doesn't have the page token, so this is checked before it.
    if (hosted && req.headers["x-cw-service"] === "sync") {
      if (req.method !== "POST" || path !== "/api/outside/sync") throw new HttpError(403, "the sync token can only send the session list");
      let snap;
      try { snap = validateSnapshot(await readJson(req)); } catch (e) { throw new HttpError(400, e instanceof Error ? e.message : "bad snapshot"); }
      manager.setSynced(snap);
      broadcast("outside", { syncedAt: snap.receivedAt, count: snap.sessions.length });
      return send(res, 200, { ok: true, received: snap.sessions.length });
    }
    const given = req.headers["x-cw-token"] ?? url.searchParams.get("token");
    if (given !== token) throw new HttpError(401, "missing or wrong token; reload the page");

    if (req.method === "GET" && path === "/api/events") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
      res.write(": connected\n\n");
      clients.add(res);
      req.on("close", () => clients.delete(res));
      return;
    }

    const parts = path.split("/").filter(Boolean); // ["api", ...]
    // POST /api/attachments (raw file body; x-filename: URI-encoded name) : keep a file for the next message (src/attachments.ts)
    if (req.method === "POST" && path === "/api/attachments") {
      const data = await readRaw(req, ATTACH_LIMITS.upload);
      let name = "file";
      try { name = decodeURIComponent(String(req.headers["x-filename"] ?? "file")); } catch { /* keep "file" */ }
      try { return send(res, 201, manager.files.add(name, data)); } catch (e) { throw new HttpError(400, e instanceof Error ? e.message : String(e)); }
    }
    // POST /api/claudeai/upload (raw zip body) : read a claude.ai data export; returns what's in it (names and counts only).
    // The parsed export stays in memory (one at a time, 15 minutes) for /api/claudeai/import.
    if (req.method === "POST" && path === "/api/claudeai/upload") {
      if (hosted) throw new HttpError(400, "Import from claude.ai runs in the desktop app: the hosted dashboard's disk is wiped when its container restarts.");
      const data = await readRaw(req, CLAUDEAI_UPLOAD_LIMIT);
      let parsed: ParsedExport;
      try { parsed = parseExport(data); } catch (e) { throw new HttpError(400, e instanceof ZipError ? e.message : `Couldn't read that export: ${e instanceof Error ? e.message : String(e)}`); }
      const id = randomBytes(8).toString("hex");
      claudeAiUpload = { id, parsed, at: Date.now() };
      return send(res, 200, { uploadId: id, summary: summarize(parsed), defaultDest: defaultImportDir() });
    }
    // GET /api/projects/:id/claudeai-export[?token=] : zip of CLAUDE.md as instructions.txt plus knowledge/, for upload to claude.ai by hand
    if (req.method === "GET" && parts[1] === "projects" && parts[2] && parts[3] === "claudeai-export" && parts.length === 4) {
      const p = manager.project(parts[2]);
      if (!p.path || !existsSync(p.path)) throw new HttpError(400, "This project's folder isn't on this computer.");
      let b;
      try { b = bundleForClaudeAi(p.path, p.name); } catch (e) { throw new HttpError(400, e instanceof Error ? e.message : String(e)); }
      const fname = `${p.name.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, " ").trim().slice(0, 60) || "project"} for claude.ai.zip`;
      res.writeHead(200, { "content-type": "application/zip", "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(fname)}`, "cache-control": "no-store", "x-content-type-options": "nosniff" });
      return void res.end(b.zip);
    }
    // GET /api/attachments/:id[?token=] : the file (images show inline; anything else downloads)
    if (req.method === "GET" && parts[1] === "attachments" && parts[2] && parts.length === 3) {
      const f = manager.files.read(parts[2]);
      if (!f) throw new HttpError(404, "attachment not found");
      const inline = f.meta.kind === "image";
      res.writeHead(200, {
        "content-type": inline ? f.meta.mime : f.meta.kind === "pdf" ? "application/pdf" : "text/plain; charset=utf-8",
        "content-disposition": `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(f.meta.name)}`,
        "x-content-type-options": "nosniff", "cache-control": "private, max-age=86400", "content-security-policy": "default-src 'none'; sandbox",
      });
      return void res.end(f.data);
    }
    const body = req.method === "POST" || req.method === "PATCH" ? await readJson(req) : {};

    // GET /api/auth[?fresh=1] : which credentials live sessions will use, and how to fix them
    if (req.method === "GET" && path === "/api/auth") {
      if (opts.demo) return send(res, 200, { demo: true });
      if (hosted) return send(res, 200, { hosted: true, loggedIn: true, using: "the Anthropic API key stored in Cloudflare" });
      return send(res, 200, await checkAuth(url.searchParams.get("fresh") === "1"));
    }

    // POST /api/selfcheck {projectId?} : is everything needed for a live turn working? Step by step.
    if (req.method === "POST" && path === "/api/selfcheck") {
      const steps: { name: string; ok: boolean; detail: string }[] = [];
      const projectId = str(body.projectId) || undefined;
      if (hosted) {
        steps.push({ name: "Running on the hosted dashboard", ok: true, detail: `projects live in ${hosted.workspace}; the API key and GitHub token are added by the Cloudflare Worker` });
      } else if (!opts.demo) {
        const a = await checkAuth(true);
        steps.push({ name: "Claude Code is installed", ok: a.checked, detail: a.checked ? "found the copy bundled with the app" : (a.error ?? "not found") });
        steps.push({ name: "Signed in", ok: a.loggedIn, detail: a.loggedIn ? `using ${a.using}` : `not signed in: run ${a.loginCommand}` });
      }
      if (projectId) {
        const p = manager.project(projectId);
        let exists = true;
        try { exists = opts.demo || !p.path || statSync(p.path).isDirectory(); } catch { exists = false; }
        steps.push({ name: "Project folder exists", ok: exists, detail: p.path || "(no folder)" });
      }
      const t = await manager.connectionTest(projectId);
      steps.push({ name: "Claude answers a test message", ok: t.ok,
        detail: t.ok ? `replied "${t.reply || "(empty)"}" in ${t.seconds.toFixed(1)} s, cost $${t.costUSD.toFixed(4)}` : (t.error ? explainFailure(t.error, t.folder) : "no answer") });
      return send(res, 200, { ok: steps.every((x) => x.ok), steps });
    }

    // Connectors. The GitHub token goes in once and never comes back out: only a masked hint does.
    if (req.method === "GET" && path === "/api/connectors") {
      return send(res, 200, { github: github.status(), gitlab: gitlab?.status() ?? null, defaultCloneDir: hosted ? hosted.workspace : defaultCloneDir(), hosted: Boolean(hosted) });
    }
    if (path === "/api/connectors/gitlab" && gitlab) {
      if (req.method === "POST") { const st = await gitlab.connect(str(body.token), str(body.baseUrl) || undefined); accountCache = null; return send(res, 200, st); }
      if (req.method === "DELETE") { accountCache = null; return send(res, 200, gitlab.disconnect()); }
    }
    if (req.method === "GET" && path === "/api/connectors/gitlab/repos") {
      if (!gitlab) throw new HttpError(400, "GitLab isn't available on the hosted dashboard");
      return send(res, 200, { repos: await gitlab.repos() });
    }
    if (path === "/api/connectors/github") {
      if (req.method === "POST") { const st = await github.connect(str(body.token)); accountCache = null; return send(res, 200, st); }
      if (req.method === "DELETE") { accountCache = null; return send(res, 200, github.disconnect()); }
    }
    if (req.method === "GET" && path === "/api/connectors/github/repos") {
      return send(res, 200, { repos: await github.repos() });
    }
    // GET /api/account-repos[?refresh=1] : repos the GitHub connection can see that aren't projects
    // yet, for the project picker. The most recently pushed ones are checked for claude/ branches
    // (cloud work from Claude Code on the web). claude.ai has no API for a personal login's projects
    // or cloud sessions, so GitHub is where that work is reachable. Read-only.
    if (req.method === "GET" && path === "/api/account-repos") {
      const st = github.status();
      const gl = gitlab?.status() ?? null;
      const cloneDir = hosted ? hosted.workspace : defaultCloneDir();
      if (!accountCache || Date.now() - accountCache.at > ACCOUNT_TTL_MS || url.searchParams.get("refresh")) {
        // One failing side doesn't hide the other: each reports its own error.
        const [ghR, glR] = await Promise.all([
          st.connected ? accountRepos(github).then((repos) => ({ repos, error: null }), (e) => ({ repos: [] as AccountRepo[], error: errText(e) })) : { repos: [] as AccountRepo[], error: null },
          gitlab && gl?.connected ? gitlab.repos().then((rs) => ({ repos: rs.map(toAccountRepo), error: null }), (e) => ({ repos: [] as AccountRepo[], error: errText(e) })) : { repos: [] as AccountRepo[], error: null },
        ]);
        accountCache = { at: Date.now(), repos: ghR.repos, error: ghR.error, gitlab: glR.repos, gitlabError: glR.error };
      }
      const projects = manager.listProjects();
      const added = new Set(projects.map((p) => (p.repo ?? "").toLowerCase()).filter(Boolean));
      const addedGl = new Set(projects.map((p) => (p.remote?.url ?? "").toLowerCase()).filter(Boolean));
      return send(res, 200, {
        connected: st.connected, login: st.login, defaultCloneDir: cloneDir, error: accountCache.error,
        repos: st.connected ? accountCache.repos.filter((r) => !added.has(r.fullName.toLowerCase())) : [],
        gitlab: gitlab ? { connected: Boolean(gl?.connected), login: gl?.login ?? null, baseUrl: gl?.baseUrl ?? null, error: accountCache.gitlabError,
          repos: gl?.connected ? accountCache.gitlab.filter((r) => !addedGl.has((r.webUrl ?? "").toLowerCase())) : [] } : null,
      });
    }
    // POST /api/clone {repo, parentDir, folderName?, name?} : clone, then add as a project
    if (req.method === "POST" && path === "/api/clone") {
      const parentDir = hosted ? (str(body.parentDir) || hosted.workspace) : str(body.parentDir);
      if (hosted && !insideWorkspace(hosted.workspace, parentDir)) throw new HttpError(400, `On the hosted dashboard repos are cloned into ${hosted.workspace}`);
      const provider = cloneProvider(str(body.repo), str(body.provider), gitlab);
      if (provider === "gitlab") {
        const r = await gitlab!.clone(str(body.repo), parentDir, str(body.folderName) || undefined);
        const imp = manager.importProject(r.path, str(body.name) || undefined);
        manager.setProjectRemote(imp.project.id, { provider: "gitlab", url: `${gitlab!.baseUrl()}/${r.fullName}` });
        accountCache = null;
        return send(res, 201, { ...imp, clonedTo: r.path, fullName: r.fullName, provider });
      }
      const r = await github.clone(str(body.repo), parentDir, str(body.folderName) || undefined);
      const imp = manager.importProject(r.path, str(body.name) || undefined);
      manager.setProjectRepo(imp.project.id, parseRepo(r.fullName));
      return send(res, 201, { ...imp, clonedTo: r.path, fullName: r.fullName, provider });
    }

    // GET /api/state
    if (req.method === "GET" && path === "/api/state") {
      return send(res, 200, {
        mode: hosted ? "hosted" : opts.demo ? "demo" : "live",
        hosted: hosted ? { user: String(req.headers["x-cw-user"] ?? "").slice(0, 200) || null, workspace: hosted.workspace, monthlyBudgetUSD: hosted.monthlyBudgetUSD, monthSpend: manager.monthSpend() } : null,
        priceTable: PRICE_TABLE_VERSION,
        priceTableAgeDays: priceTableAgeDays(),
        priceTableMaxAgeDays: PRICE_TABLE_MAX_AGE_DAYS,
        models: Object.values(MODELS).map((m) => ({ tier: m.tier, id: m.id, label: m.label })),
        ui: manager.uiState(),
        projects: manager.listProjects(),
        sessions: manager.listSessions().map((s) => { const { messages: _m, ...rest } = s; return { ...rest, attention: manager.attention(s), asking: s.messages.some((m) => m.ask && !m.ask.answer) }; }),
        spend: manager.spend(),
        agent: agent ? { caps: agent.guard.caps, spentToday: agent.guard.spentToday() } : null,
        plan: manager.planStatus(),
        // Spend caps: today's meter (the per-chat one is ui.caps.sessionUSD against each session's costUSD).
        caps: manager.capStatus(),
      });
    }
    // GET /api/discover[?dir=] : Claude Code projects/sessions on this machine (read-only)
    if (req.method === "GET" && path === "/api/discover") {
      // Hosted: there are no Claude Code sessions or project folders to find; projects come from GitHub.
      if (hosted) return send(res, 200, { error: null, report: null, projects: [] });
      const dir = url.searchParams.get("dir") ?? undefined;
      let found: DiscoveredProject[] = [];
      let report: ScanResult["report"] | null = null;
      let error: string | null = null;
      try { ({ projects: found, report } = await discover(dir)); } catch (e) { error = e instanceof Error ? e.message : String(e); }
      // Every subfolder of the projects folders, whether or not Claude Code has been used there.
      const roots = manager.uiState().projectRoots.map((root) => {
        const l = listFolders(root);
        let added = 0;
        for (const f of l.folders) {
          if (dir && pathKey(f.path) !== pathKey(dir)) continue;
          const hit = found.find((p) => pathKey(p.path) === pathKey(f.path));
          if (hit) { if (!hit.sources?.includes("root")) hit.sources = [...(hit.sources ?? []), "root"]; continue; }
          found.push({ path: f.path, name: f.name, sessionCount: 0, lastModified: 0, sessions: [], exists: true, sources: ["root"] });
          added += 1;
        }
        return { path: root, exists: !l.error, subfolders: l.folders.length, addedByRoot: added, error: l.error };
      });
      const { own, continuedIn } = ownAndContinued();
      return send(res, 200, {
        error,
        report: report ? { ...report, foldersFound: found.length, projectRoots: roots } : null,
        projects: found.map((p) => {
          const sessions = p.sessions.filter((x) => !own.has(x.sessionId));
          return {
            ...p,
            sessionCount: sessions.length,
            projectId: manager.findProjectByPath(p.path)?.id ?? null,
            sessions: sessions.slice(0, 50).map((x) => ({ ...x, continued: continuedIn.has(x.sessionId), continuedIn: continuedIn.get(x.sessionId) ?? null })),
          };
        }),
      });
    }
    // GET /api/folders[?path=] : subfolder names for the add-project folder browser (read-only)
    if (req.method === "GET" && path === "/api/folders") {
      if (hosted) {
        const want = url.searchParams.get("path") || hosted.workspace;
        if (!insideWorkspace(hosted.workspace, want)) throw new HttpError(403, `the hosted dashboard can only browse ${hosted.workspace}`);
        const l = listFolders(want);
        return send(res, 200, { ...l, places: [{ label: "Workspace", path: hosted.workspace }], parent: l.parent && insideWorkspace(hosted.workspace, l.parent) ? l.parent : null });
      }
      return send(res, 200, listFolders(url.searchParams.get("path")));
    }
    // POST /api/ui {lastProjectId?, projectRoots?, defaults?, caps?}
    if (req.method === "POST" && path === "/api/ui") {
      if (Array.isArray(body.projectRoots)) manager.setProjectRoots(body.projectRoots.filter((x): x is string => typeof x === "string"));
      if ("lastProjectId" in body) manager.setLastProject(body.lastProjectId ? str(body.lastProjectId) : null);
      // defaults {model: "off" | 0-3 | "ext:<id>", effort: "auto" | level}: default for new chats in every project
      if (body.defaults && typeof body.defaults === "object") {
        const d = body.defaults as Record<string, unknown>;
        const m = typeof d.model === "string" ? d.model : d.model == null ? "off" : String(d.model);
        await manager.setDefaults({ tier: m.startsWith("ext:") ? null : tierOrNull(m), effort: effortOrNull(d.effort ?? "auto"), external: m.startsWith("ext:") ? m.slice(4) : null });
      }
      // caps {dailyUSD?, sessionUSD?, onHit?: "pause" | "cheaper"}: spend caps for every chat (src/caps.ts); 0 = off
      if (body.caps && typeof body.caps === "object") manager.setCaps(body.caps);
      return send(res, 200, manager.uiState());
    }
    // POST /api/import {path, name?}
    if (req.method === "POST" && path === "/api/import") {
      const r = manager.importProject(str(body.path), str(body.name));
      return send(res, r.created ? 201 : 200, r);
    }
    // POST /api/claudeai/import {uploadId, projects: uuid[], looseChats?, dest?} : write picked projects as new folders and add them
    if (req.method === "POST" && path === "/api/claudeai/import") {
      if (hosted) throw new HttpError(400, "Import from claude.ai runs in the desktop app.");
      const up = claudeAiUpload;
      if (!up || up.id !== str(body.uploadId) || Date.now() - up.at > 15 * 60_000) throw new HttpError(410, "That upload expired. Choose the zip again.");
      const uuids = Array.isArray(body.projects) ? body.projects.filter((x): x is string => typeof x === "string") : [];
      const looseChats = Boolean(body.looseChats);
      if (!uuids.length && !looseChats) throw new HttpError(400, "Pick at least one project (or the loose chats).");
      const dest = str(body.dest) || defaultImportDir();
      if (!isAbsolute(dest)) throw new HttpError(400, "The destination must be a full folder path.");
      const written = writeImport(up.parsed, dest, { projectUuids: uuids, looseChats });
      const importedAt = new Date().toISOString();
      const added = written.map((w) => {
        const r = manager.importProject(w.path, w.name);
        manager.setProjectOrigin(r.project.id, { kind: "claude.ai", importedAt, uuid: w.uuid, name: w.name });
        return { id: r.project.id, name: r.project.name, path: w.path, files: w.files };
      });
      return send(res, 201, { dest, added });
    }
    // POST /api/projects
    if (req.method === "POST" && path === "/api/projects") {
      return send(res, 201, manager.createProject(str(body.name), str(body.path), {}, Boolean(body.logTranscripts)));
    }
    // PATCH /api/projects/:id
    if (req.method === "PATCH" && parts[1] === "projects" && parts[2] && parts.length === 3) {
      return send(res, 200, manager.updateProject(parts[2], body as never));
    }
    // DELETE /api/projects/:id : take it off the dashboard (hosted: also deletes its clone)
    if (req.method === "DELETE" && parts[1] === "projects" && parts[2] && parts.length === 3) {
      return send(res, 200, manager.removeProject(parts[2]));
    }
    // GET /api/projects/:id/learning : what Auto has learned from your overrides here
    if (req.method === "GET" && parts[1] === "projects" && parts[2] && parts[3] === "learning" && parts.length === 4) {
      return send(res, 200, manager.learning(parts[2]));
    }
    // DELETE /api/projects/:id/learning : forget it
    if (req.method === "DELETE" && parts[1] === "projects" && parts[2] && parts[3] === "learning" && parts.length === 4) {
      manager.resetLearning(parts[2]);
      return send(res, 200, manager.learning(parts[2]));
    }
    // GET /api/models/external : non-Claude models for the picker (OpenRouter), and whether a key is set
    if (req.method === "GET" && path === "/api/models/external") {
      return send(res, 200, await manager.externalModels());
    }
    // GET /api/costs?tz=<Date.getTimezoneOffset()>&days=30 : spend per project, model, task type and day, plus savings vs the top model
    if (req.method === "GET" && path === "/api/costs") {
      const tz = Number(url.searchParams.get("tz"));
      const days = Number(url.searchParams.get("days"));
      return send(res, 200, manager.costs(Number.isFinite(tz) && Math.abs(tz) <= 14 * 60 ? tz : 0, Number.isFinite(days) && days > 0 ? days : 30));
    }
    // GET /api/compare/:group : the columns of a comparison, text so far and cost
    if (req.method === "GET" && parts[1] === "compare" && parts[2] && parts.length === 3) {
      return send(res, 200, manager.compareGroup(parts[2]));
    }
    // GET /api/search?q=&projectId= : sessions whose title or messages contain every word (src/search.ts)
    if (req.method === "GET" && path === "/api/search") {
      const q = (url.searchParams.get("q") ?? "").slice(0, 200);
      return send(res, 200, { q, results: manager.search(q, url.searchParams.get("projectId") || null) });
    }
    // GET /api/alerts : caps at 80% or more (agent per-chat and per-day caps, project budgets, hosted cap)
    if (req.method === "GET" && path === "/api/alerts") {
      return send(res, 200, { alerts: manager.alerts() });
    }

    // GET /api/outside[?fresh=1] : sessions and branches from outside the dashboard (read-only)
    if (req.method === "GET" && path === "/api/outside") {
      return send(res, 200, await outside(url.searchParams.get("fresh") === "1"));
    }
    if (path === "/api/outside/sync") throw new HttpError(400, hosted ? "send this with `cw sync` from your PC (it uses a Cloudflare service token)" : "sync is for the hosted dashboard; this dashboard reads this computer directly");

    // ---------- unified chat ----------
    // GET /api/feed : every project's chat session, merged in time order
    if (req.method === "GET" && path === "/api/feed") {
      // Linked Claude Code sessions in the chat: pull in what was added there (skipped when the file hasn't changed).
      for (const sid of Object.values(manager.uiState().chatSessions)) await manager.syncLinked(sid).catch(() => 0);
      return send(res, 200, { messages: manager.feed(), chatSessions: manager.uiState().chatSessions });
    }
    // POST /api/chat/send {text, projectId?} : "@project" in the text picks the project; else projectId (the last one used)
    if (req.method === "POST" && path === "/api/chat/send") {
      const files = idList(body.attachments);
      const r = resolveMention(str(body.text), manager.listProjects(), str(body.projectId) || null);
      if (!r.ok) return send(res, 400, { error: r.error, candidates: r.candidates });
      if (!r.projectId) throw new HttpError(400, "Which project? Start the message with @ and the project name, e.g. @orchaestra");
      // Just "@project" on its own: switch to it, send nothing to Claude.
      if (!r.text && r.mentioned && !files.length) { manager.setLastProject(r.projectId); return send(res, 200, { switched: true, projectId: r.projectId, sessionId: manager.chatSession(r.projectId).id, text: "" }); }
      if (!r.text && !files.length) throw new HttpError(400, "message is empty");
      const s = manager.chatSession(r.projectId);
      manager.precheck(s.id, files);
      manager.setLastProject(r.projectId);
      void manager.send(s.id, r.text, files).catch((e: unknown) => console.error(`[send ${s.id}]`, e instanceof Error ? e.message : e));
      return send(res, 202, { accepted: true, projectId: r.projectId, sessionId: s.id, text: r.text });
    }
    // POST /api/chat/session {projectId, fresh?} : the session the chat uses for a project (fresh: start a new one)
    if (req.method === "POST" && path === "/api/chat/session") {
      const s = manager.chatSession(str(body.projectId), { fresh: body.fresh === true });
      return send(res, 200, { ...s, messages: undefined });
    }
    // POST /api/sessions
    if (req.method === "POST" && path === "/api/sessions") {
      const resumeFrom = str(body.resumeFrom);
      if (resumeFrom && !/^[\w-]{1,100}$/.test(resumeFrom)) throw new HttpError(400, "invalid session id");
      // Continue a Claude Code session from this computer: same conversation, with its history.
      if (resumeFrom) return send(res, 201, await manager.continueClaudeCode(str(body.projectId), resumeFrom, str(body.title)));
      // pin missing: the global default applies; pin null ("off"): Auto, whatever the default.
      return send(res, 201, manager.createSession(str(body.projectId), { title: str(body.title), pin: "pin" in body ? tierOrNull(body.pin) : undefined, resumeFrom: resumeFrom || null }));
    }
    if (parts[1] === "sessions" && parts[2]) {
      const id = parts[2];
      const action = parts[3];
      if (req.method === "GET" && !action) { await manager.syncLinked(id).catch(() => 0); return send(res, 200, manager.session(id)); }
      if (req.method === "GET" && action === "preview") return send(res, 200, manager.preview(id, tier(url.searchParams.get("tier"))));
      if (req.method === "POST" && action === "send") {
        const text = str(body.text);
        const files = idList(body.attachments);
        if (!text.trim() && !files.length) throw new HttpError(400, "message is empty");
        manager.precheck(id, files); // folder missing, already running: answer now instead of failing quietly later
        void manager.send(id, text, files).catch((e: unknown) => console.error(`[send ${id}]`, e instanceof Error ? e.message : e));
        return send(res, 202, { accepted: true });
      }
      if (req.method === "POST" && action === "stop") { await manager.stop(id); return send(res, 200, manager.session(id)); }
      if (req.method === "POST" && action === "switch") return send(res, 200, await manager.forceSwitch(id, tier(body.tier), body.mode === "summary" ? "summary" : "full"));
      if (req.method === "POST" && action === "pin") return send(res, 200, manager.pin(id, tierOrNull(body.tier)));
      // POST /api/sessions/:id/compare {text, models: ["0".."3" | "ext:<id>"], effort?, context?} : side-by-side answers (GET /api/compare/:group)
      if (req.method === "POST" && action === "compare") {
        const models = Array.isArray(body.models) ? body.models.map(String) : [];
        return send(res, 202, manager.compare(id, str(body.text), models, effortOrNull(body.effort ?? "medium") ?? "medium", body.context !== false));
      }
      // GET /api/sessions/:id/export?format=md|json : the chat as a file to download (src/export.ts)
      if (req.method === "GET" && action === "export") {
        const e = manager.exportSession(id, url.searchParams.get("format") === "json" ? "json" : "md");
        res.writeHead(200, { "content-type": e.mime, "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(e.name)}`, "cache-control": "no-store", "x-content-type-options": "nosniff" });
        return void res.end(e.body);
      }
      // POST /api/sessions/:id/star {on}: pin the session to the top of the Sessions list
      if (req.method === "POST" && action === "star") { const s = manager.setStarred(id, body.on !== false); return send(res, 200, { id: s.id, starred: Boolean(s.starred) }); }
      // POST /api/sessions/:id/external {model: "openai/…" | null} : chat with a non-Claude model, or back to Claude
      if (req.method === "POST" && action === "external") return send(res, 200, await manager.setExternal(id, typeof body.model === "string" && body.model ? body.model : null));
      // POST /api/sessions/:id/answer {askId, option} : a button on a question card (agent mode)
      if (req.method === "POST" && action === "answer") return send(res, 200, await manager.answer(id, str(body.askId), str(body.option)));
      if (req.method === "POST" && action === "effort") return send(res, 200, manager.setEffort(id, effortOrNull(body.effort)));
      if (req.method === "POST" && action === "chat") { await manager.syncLinked(id).catch(() => 0); return send(res, 200, manager.setChatSession(id)); }
      if (req.method === "POST" && action === "seen") { const s = manager.markSeen(id); return send(res, 200, { id: s.id, seenUpTo: s.seenUpTo }); }
      if (req.method === "POST" && action === "override-floor") return send(res, 200, manager.overrideFloor(id, body.on !== false));
      if (req.method === "POST" && action === "handoff") return send(res, 201, await manager.handoff(id, tier(body.tier), str(body.task)));
    }
    throw new HttpError(404, "not found");
  }

  // Hosted: listen on all interfaces inside the container; only the Worker can reach it, with the secret.
  await new Promise<void>((resolve) => server.listen(opts.port, hosted ? "0.0.0.0" : "127.0.0.1", resolve));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : opts.port;
  return {
    url: `http://127.0.0.1:${port}/`,
    manager,
    token,
    close: async () => {
      for (const c of clients) c.end();
      await manager.closeAll();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

const ACCOUNT_TTL_MS = 5 * 60_000;
/** How many of the most recently pushed repos get a claude/ branch check (one GitHub call each). */
export const CLAUDE_CHECK_LIMIT = 20;

export interface AccountRepo {
  provider?: "github" | "gitlab";
  webUrl?: string;
  fullName: string;
  description: string | null;
  private: boolean;
  updatedAt: string;
  /** claude/ branches (Claude Code on the web); null when not checked or GitHub wouldn't say. */
  claudeBranches: number | null;
}

function toAccountRepo(r: RemoteRepo): AccountRepo {
  return { provider: r.provider, webUrl: r.webUrl, fullName: r.fullName, description: r.description, private: r.private, updatedAt: r.updatedAt, claudeBranches: null };
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * Which connector clones this input. An explicit provider wins. Otherwise a GitLab address (gitlab.com,
 * or the connected GitLab server) goes to GitLab, and everything else, including a bare owner/name, to
 * GitHub as before. Each connector still validates the input itself.
 */
export function cloneProvider(input: string, provider: string, gitlab: GitLabConnector | null): "github" | "gitlab" {
  if (provider === "gitlab") {
    if (!gitlab) throw new HttpError(400, "GitLab isn't available on the hosted dashboard");
    return "gitlab";
  }
  if (provider === "github" || !gitlab) return "github";
  const s = input.trim();
  const m = /^(?:https?:\/\/)?([^/\s]+)\//i.exec(s);
  const host = (m?.[1] ?? "").toLowerCase().replace(/^www\./, "");
  if (!host || !host.includes(".")) return "github";
  if (host === "github.com") return "github";
  let glHost = "gitlab.com";
  try { glHost = new URL(normalizeBaseUrl(gitlab.baseUrl())).host.toLowerCase(); } catch { /* default */ }
  if (host === "gitlab.com" || host === glHost) return "gitlab";
  throw new HttpError(400, `${host} isn't GitHub or your GitLab server (${glHost}). For a self-managed GitLab, connect it with its address in Settings › GitHub, GitLab & repos first.`);
}

/** The GitHub repos for the picker: newest push first, with claude/ branch counts for the newest few. */
export async function accountRepos(github: GitHubConnector, checkLimit = CLAUDE_CHECK_LIMIT): Promise<AccountRepo[]> {
  const repos = (await github.repos()).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const out: AccountRepo[] = repos.map((r) => ({ fullName: r.fullName, description: r.description, private: r.private, updatedAt: r.updatedAt, claudeBranches: null }));
  for (let i = 0; i < Math.min(checkLimit, out.length); i += 5) {
    await Promise.all(out.slice(i, Math.min(i + 5, checkLimit)).map(async (r) => {
      try { r.claudeBranches = await github.claudeBranchCount(r.fullName); } catch { r.claudeBranches = null; }
    }));
  }
  return out;
}

function send(res: ServerResponse, status: number, data: unknown): void {
  if (res.headersSent) return;
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(data, (_k, v) => (v === Infinity ? null : v)));
}

function idList(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string").slice(0, 20) : [];
}

const CLAUDEAI_UPLOAD_LIMIT = 512 * 1024 * 1024;
let claudeAiUpload: { id: string; parsed: ParsedExport; at: number } | null = null;

/** Where imported claude.ai projects go by default: Documents/claude.ai imports. */
function defaultImportDir(): string {
  const docs = join(homedir(), "Documents");
  return join(existsSync(docs) ? docs : homedir(), "claude.ai imports");
}

async function readRaw(req: IncomingMessage, max: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const chunk of req) {
    n += (chunk as Buffer).length;
    if (n > max) throw new HttpError(413, `Files can be at most ${Math.round(max / 1024 / 1024)} MB.`);
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  let raw = "";
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 1_000_000) throw new HttpError(413, "request too large");
  }
  if (!raw) return {};
  try {
    const v = JSON.parse(raw) as unknown;
    return v && typeof v === "object" ? (v as Record<string, unknown>) : {};
  } catch {
    throw new HttpError(400, "invalid JSON");
  }
}

function withTimeout<T>(p: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([p, new Promise<never>((_r, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); })]).finally(() => clearTimeout(timer));
}

function positive(v: string | undefined, fallback: number): number {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

function tier(v: unknown): Tier {
  const t = typeof v === "string" ? parseTier(v) : typeof v === "number" ? parseTier(String(v)) : undefined;
  if (t === undefined) throw new HttpError(400, "tier must be haiku, sonnet, opus, fable or 0-3");
  return t;
}

function effortOrNull(v: unknown): Effort | null {
  if (v === null || v === undefined || v === "" || v === "auto") return null;
  if (typeof v === "string" && (EFFORTS as readonly string[]).includes(v)) return v as Effort;
  throw new HttpError(400, `effort must be auto or one of ${EFFORTS.join(", ")}`);
}

function tierOrNull(v: unknown): Tier | null {
  return v === null || v === undefined || v === "" || v === "off" ? null : tier(v);
}

export function defaultStorePath(demo: boolean): string | null {
  return demo ? null : join(homedir(), ".claudewrapper", "state.json");
}
