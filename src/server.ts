// Command-center web server (design §3). Local only: binds 127.0.0.1, checks the Host header
// (DNS rebinding) and requires a per-run token on every API call (cross-site requests),
// because the sessions it drives can edit files and run commands.

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash, randomBytes } from "node:crypto";
import { explainFailure, HttpError, SessionManager } from "./manager.js";
import { mockQuery } from "./mock.js";
import { EFFORTS, MODELS, parseTier, PRICE_TABLE_VERSION, type Effort, type Tier } from "./models.js";
import { resolveMention } from "./mention.js";
import { seedDemo } from "./demo.js";
import { listFolders } from "./folders.js";
import { authStatus, type AuthInfo } from "./auth.js";
import { paidLedgerPath } from "./agent/cli.js";
import { OpenRouterAgentModel, readOpenRouterKey, type ChatModel } from "./agent/model.js";
import { DEFAULT_CAPS, FileLedger, MemoryLedger, MoneyGuard } from "./agent/money.js";
import { DemoGitHub, GitHubConnector, ManagedGitHub, defaultCloneDir, defaultSecretsPath, parseRepo } from "./github.js";
import { insideWorkspace, pushWork, recapFromMessages, resumeWorkBranch, workBranch, type HostedConfig } from "./hosted.js";
import { demoDiscovered, demoReport, pathKey, scanClaudeCode, type DiscoveredProject, type ScanResult } from "./discover.js";
import { demoTranscript, readTranscript, type ReadTranscript } from "./transcript.js";
import { branchItems, claudeCodeItems, coworkItems, demoOutside, scanCowork, type CoworkSession, type OutsideItem } from "./outside.js";
import { syncedItems, validateSnapshot } from "./sync.js";
import { DemoProvider, OpenRouter, type ExternalProvider } from "./providers.js";
import { demoIntel, IntelCache, type Fetcher } from "./intel.js";
import { OpsEngine } from "./ops/engine.js";
import { OpsError } from "./ops/errors.js";
import { DemoOpsProvider } from "./ops/demo.js";
import { AgentProvider, loadOpsConfig } from "./ops/agent.js";
import { LocalProvider } from "./ops/local.js";
import type { OpsProvider } from "./ops/types.js";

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
  /** Override the Cowork scan (tests). Default: the desktop app's folders on this computer. */
  cowork?: () => CoworkSession[];
  /** Read a Claude Code session's conversation (tests). Default: its file on this computer. */
  readTranscript?: ReadTranscript;
  /** Hosted mode (Cloudflare container): see src/hosted.ts. */
  hosted?: HostedConfig & { onFlush?: () => void; git?: Parameters<typeof pushWork>[3] };
  /** Non-Claude models (tests). Default: demo models in demo mode, else OpenRouter if OPENROUTER_API_KEY is set. */
  external?: ExternalProvider | null;
  /** Fetch used for the IT news/vulnerability feeds (tests). Default: global fetch (demo mode: sample data). */
  intelFetch?: Fetcher;
  /** Ops module (tests). Default: demo fleet only on hosted and in demo mode; on the PC, ~/.claudewrapper/ops.json. */
  ops?: OpsEngine;
  /** Agent mode for non-Claude models (tests). Default: on for the PC with an OpenRouter key; off on hosted and in demo. */
  agent?: { guard: MoneyGuard; model: (id: string) => Promise<ChatModel | null> } | null;
}

export async function startServer(opts: ServerOptions): Promise<{ url: string; close: () => Promise<void>; manager: SessionManager; token: string }> {
  const hosted = opts.hosted ?? null;
  const github = opts.github ?? (hosted ? new ManagedGitHub() : opts.demo ? new DemoGitHub() : new GitHubConnector(opts.storePath ? defaultSecretsPath() : null));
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
  manager.on("auth", (d) => { authCache = null; broadcast("auth", d); });
  const checkAuth = async (fresh: boolean): Promise<AuthInfo> => {
    if (!fresh && authCache && Date.now() - authCache.at < 60_000) return authCache.info;
    const info = await (opts.auth ?? (() => authStatus()))();
    authCache = { at: Date.now(), info };
    return info;
  };

  // Today view: cw/ branches per project, from GitHub. Cached so opening Today doesn't hit GitHub every time.
  let branchCache: { at: number; data: unknown } | null = null;
  let intel: IntelCache | null = null;
  const ops = opts.ops ?? buildOps(Boolean(hosted) || opts.demo, opts.storePath);
  const BRANCH_TTL_MS = 3 * 60_000;
  const workBranches = async () => {
    const projects = manager.listProjects();
    const sessions = manager.listSessions();
    const results = await Promise.all(projects.map(async (p) => {
      if (!p.repo) return { projectId: p.id, repo: null, branches: [], error: null, prsKnown: true };
      const own = sessions.filter((s) => s.projectId === p.id);
      const known = own.map((s) => workBranch(s.id));
      try {
        const r = await withTimeout(github.workBranches(p.repo, known), 25_000, "GitHub didn't answer in 25 s");
        return { projectId: p.id, ...r, error: null,
          branches: r.branches.map((b) => {
            const s = own.find((x) => workBranch(x.id) === b.name);
            return { ...b, sessionId: s?.id ?? null, sessionTitle: s?.title ?? null };
          }) };
      } catch (e) {
        return { projectId: p.id, repo: p.repo, branches: [], prsKnown: true, error: e instanceof Error ? e.message : String(e) };
      }
    }));
    return { checkedAt: new Date().toISOString(), projects: results };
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

  // Work outside the dashboard: GitHub branches (everywhere), plus Claude Code and Cowork sessions on
  // this computer (local) or as last sent by `cw sync` from the PC (hosted). See src/outside.ts.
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
      const status = e instanceof HttpError || e instanceof OpsError ? e.status : 500;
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
      return send(res, 200, { github: github.status(), defaultCloneDir: hosted ? hosted.workspace : defaultCloneDir(), hosted: Boolean(hosted) });
    }
    if (path === "/api/connectors/github") {
      if (req.method === "POST") return send(res, 200, await github.connect(str(body.token)));
      if (req.method === "DELETE") return send(res, 200, github.disconnect());
    }
    if (req.method === "GET" && path === "/api/connectors/github/repos") {
      return send(res, 200, { repos: await github.repos() });
    }
    // POST /api/clone {repo, parentDir, folderName?, name?} : clone, then add as a project
    if (req.method === "POST" && path === "/api/clone") {
      const parentDir = hosted ? (str(body.parentDir) || hosted.workspace) : str(body.parentDir);
      if (hosted && !insideWorkspace(hosted.workspace, parentDir)) throw new HttpError(400, `On the hosted dashboard repos are cloned into ${hosted.workspace}`);
      const r = await github.clone(str(body.repo), parentDir, str(body.folderName) || undefined);
      const imp = manager.importProject(r.path, str(body.name) || undefined);
      manager.setProjectRepo(imp.project.id, parseRepo(r.fullName));
      return send(res, 201, { ...imp, clonedTo: r.path, fullName: r.fullName });
    }

    // GET /api/state
    if (req.method === "GET" && path === "/api/state") {
      return send(res, 200, {
        mode: hosted ? "hosted" : opts.demo ? "demo" : "live",
        hosted: hosted ? { user: String(req.headers["x-cw-user"] ?? "").slice(0, 200) || null, workspace: hosted.workspace, monthlyBudgetUSD: hosted.monthlyBudgetUSD, monthSpend: manager.monthSpend() } : null,
        priceTable: PRICE_TABLE_VERSION,
        models: Object.values(MODELS).map((m) => ({ tier: m.tier, id: m.id, label: m.label })),
        ui: manager.uiState(),
        projects: manager.listProjects(),
        sessions: manager.listSessions().map((s) => { const { messages: _m, ...rest } = s; return { ...rest, attention: manager.attention(s) }; }),
        spend: manager.spend(),
        agent: agent ? { caps: agent.guard.caps, spentToday: agent.guard.spentToday() } : null,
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
    // POST /api/ui {lastProjectId}
    if (req.method === "POST" && path === "/api/ui") {
      if (Array.isArray(body.projectRoots)) manager.setProjectRoots(body.projectRoots.filter((x): x is string => typeof x === "string"));
      if ("lastProjectId" in body) manager.setLastProject(body.lastProjectId ? str(body.lastProjectId) : null);
      return send(res, 200, manager.uiState());
    }
    // POST /api/import {path, name?}
    if (req.method === "POST" && path === "/api/import") {
      const r = manager.importProject(str(body.path), str(body.name));
      return send(res, r.created ? 201 : 200, r);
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
    // GET /api/alerts : caps at 80% or more (agent per-chat and per-day caps, project budgets, hosted cap)
    if (req.method === "GET" && path === "/api/alerts") {
      return send(res, 200, { alerts: manager.alerts() });
    }
    // ---------- Command (IT news, vulnerabilities, alerts) ----------
    // GET /api/intel[?fresh=1] : public security feeds, cached 15 min. On hosted, the Worker answers this
    // route itself (the container can't reach these sites); this copy serves the PC and demo mode.
    if (req.method === "GET" && path === "/api/intel") {
      if (opts.demo && !opts.intelFetch) return send(res, 200, demoIntel());
      intel ??= new IntelCache(opts.intelFetch ?? ((u, i) => fetch(u, i)));
      return send(res, 200, await intel.get(url.searchParams.get("fresh") === "1"));
    }
    // ---------- Ops (sysadmin and network engineering), see src/ops/ ----------
    // Hosted and demo mode load only the made-up demo fleet (OpsEngine refuses anything else there).
    // GET /api/ops : fleet, actions, providers, capability map, recent audit log
    if (req.method === "GET" && path === "/api/ops") {
      return send(res, 200, { mode: hosted ? "hosted" : opts.demo ? "demo" : "live", ...(await ops.overview()) });
    }
    // POST /api/ops/preview {machineId, action, target?, params?} : the plan (steps, impact, back-out). Changes nothing.
    if (req.method === "POST" && path === "/api/ops/preview") {
      return send(res, 200, await ops.preview(body, opsUser(req, Boolean(hosted))));
    }
    // POST /api/ops/execute {planId, confirm?} : run a previewed plan (destructive: confirm must be the machine name)
    if (req.method === "POST" && path === "/api/ops/execute") {
      const r = await ops.execute(str(body.planId), str(body.confirm), opsUser(req, Boolean(hosted)));
      broadcast("ops", { machineId: r.plan.machineId });
      return send(res, 200, r);
    }
    // GET /api/ops/audit : last 500 entries, newest first
    if (req.method === "GET" && path === "/api/ops/audit") {
      return send(res, 200, { audit: ops.recentAudit(500) });
    }
    // ---------- Today view ----------
    // GET /api/today?tz=<Date.getTimezoneOffset()> : replies waiting, running work, spend per project
    if (req.method === "GET" && path === "/api/today") {
      const tz = Number(url.searchParams.get("tz") ?? 0);
      return send(res, 200, manager.today(Number.isFinite(tz) && Math.abs(tz) <= 14 * 60 ? tz : 0));
    }
    // GET /api/today/branches[?fresh=1] : cw/ branches ahead of the default branch, per project (GitHub, read-only)
    if (req.method === "GET" && path === "/api/today/branches") {
      if (url.searchParams.get("fresh") === "1" || !branchCache || Date.now() - branchCache.at > BRANCH_TTL_MS) {
        branchCache = { at: Date.now(), data: await workBranches() };
      }
      return send(res, 200, branchCache.data);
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
      const r = resolveMention(str(body.text), manager.listProjects(), str(body.projectId) || null);
      if (!r.ok) return send(res, 400, { error: r.error, candidates: r.candidates });
      if (!r.projectId) throw new HttpError(400, "Which project? Start the message with @ and the project name, e.g. @orchaestra");
      // Just "@project" on its own: switch to it, send nothing to Claude.
      if (!r.text && r.mentioned) { manager.setLastProject(r.projectId); return send(res, 200, { switched: true, projectId: r.projectId, sessionId: manager.chatSession(r.projectId).id, text: "" }); }
      if (!r.text) throw new HttpError(400, "message is empty");
      const s = manager.chatSession(r.projectId);
      manager.precheck(s.id);
      manager.setLastProject(r.projectId);
      void manager.send(s.id, r.text).catch((e: unknown) => console.error(`[send ${s.id}]`, e instanceof Error ? e.message : e));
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
      return send(res, 201, manager.createSession(str(body.projectId), { title: str(body.title), pin: tierOrNull(body.pin), resumeFrom: resumeFrom || null }));
    }
    if (parts[1] === "sessions" && parts[2]) {
      const id = parts[2];
      const action = parts[3];
      if (req.method === "GET" && !action) { await manager.syncLinked(id).catch(() => 0); return send(res, 200, manager.session(id)); }
      if (req.method === "GET" && action === "preview") return send(res, 200, manager.preview(id, tier(url.searchParams.get("tier"))));
      if (req.method === "POST" && action === "send") {
        const text = str(body.text);
        if (!text.trim()) throw new HttpError(400, "message is empty");
        manager.precheck(id); // folder missing, already running: answer now instead of failing quietly later
        void manager.send(id, text).catch((e: unknown) => console.error(`[send ${id}]`, e instanceof Error ? e.message : e));
        return send(res, 202, { accepted: true });
      }
      if (req.method === "POST" && action === "stop") { await manager.stop(id); return send(res, 200, manager.session(id)); }
      if (req.method === "POST" && action === "switch") return send(res, 200, await manager.forceSwitch(id, tier(body.tier), body.mode === "summary" ? "summary" : "full"));
      if (req.method === "POST" && action === "pin") return send(res, 200, manager.pin(id, tierOrNull(body.tier)));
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

function send(res: ServerResponse, status: number, data: unknown): void {
  if (res.headersSent) return;
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(data, (_k, v) => (v === Infinity ? null : v)));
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

/** Who did it, for the ops audit log: the Access email on hosted (set by the Worker), else this PC. */
function opsUser(req: IncomingMessage, hosted: boolean): string {
  if (!hosted) return "you (this computer)";
  return String(req.headers["x-cw-user"] ?? "").slice(0, 200) || "signed-in user";
}

/** Hosted and demo: the demo fleet only. PC: ~/.claudewrapper/ops.json picks providers; audit log on disk. */
function buildOps(demoOnly: boolean, storePath: string | null): OpsEngine {
  if (demoOnly) return new OpsEngine([new DemoOpsProvider()], { demoOnly: true, auditPath: null });
  const dir = storePath ? dirname(storePath) : null;
  const cfg = loadOpsConfig(dir ? join(dir, "ops.json") : null);
  const providers: OpsProvider[] = [];
  if (cfg.demoFleet) providers.push(new DemoOpsProvider());
  let agents = 0, locals = 0;
  for (const p of cfg.providers) {
    if (p.type === "local") { locals++; providers.push(new LocalProvider({ ...p, id: p.id ?? (locals > 1 ? `local-${locals}` : "local") })); }
    else { agents++; providers.push(new AgentProvider({ ...p, id: p.id ?? (agents > 1 ? `agents-${agents}` : "agents") })); }
  }
  return new OpsEngine(providers, { auditPath: dir ? join(dir, "ops-audit.jsonl") : null });
}

export function defaultStorePath(demo: boolean): string | null {
  return demo ? null : join(homedir(), ".claudewrapper", "state.json");
}
