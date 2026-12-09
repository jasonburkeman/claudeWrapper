// claudeWrapper hosted dashboard: Cloudflare Worker + one container.
//
//   Browser ── Cloudflare Access (your email only) ── this Worker ── Dashboard Durable Object ── container
//
// 1. fetch(): only the dashboard hostname, only with a valid Access login for ALLOWED_EMAIL (checked
//    here as well as by Access). Everything else gets 403/404.
// 2. Dashboard: starts the container on demand, lets it sleep after SLEEP_AFTER_MINUTES idle, and forwards
//    requests to it with a per-container secret the app requires.
// 3. Egress: the container has no internet of its own. Its outbound requests come here:
//    - api.anthropic.com gets the real ANTHROPIC_API_KEY added;
//    - github.com and api.github.com get GITHUB_TOKEN added;
//    - state.cw.internal reads and writes the saved state in the private R2 bucket;
//    - everything else is refused.
//    So no secret ever exists inside the container where Claude's commands could read it.
//
// Logs never include request bodies, chat text or secrets.

import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import { AccessError, verifyAccessJwt } from "./access";
import { IntelCache } from "../../src/intel";
import { containerUrl, isSyncRequest, restartPhrase, sleepMinutes, TIMED_OUT, withTimeout } from "./forward";

export interface Env {
  DASH: DurableObjectNamespace<Dashboard>;
  STATE: R2Bucket;
  /** Which deployed version is answering (wrangler.jsonc "version_metadata"). */
  CF_VERSION_METADATA?: { id: string; tag?: string; timestamp?: string };
  // Secrets (npx wrangler secret put NAME)
  ANTHROPIC_API_KEY: string;
  GITHUB_TOKEN: string;
  ACCESS_TEAM_DOMAIN: string;
  ACCESS_AUD: string;
  ALLOWED_EMAIL: string;
  /** Optional: Client ID of the Access service token `cw sync` uses (only POST /api/outside/sync). */
  SYNC_CLIENT_ID?: string;
  /** Optional: OpenRouter key for the Chat tab's non-Claude models. Never sent into the container. */
  OPENROUTER_API_KEY?: string;
  // Plain settings (wrangler.jsonc "vars")
  DASH_HOSTNAME: string;
  CW_MONTHLY_BUDGET_USD: string;
  SLEEP_AFTER_MINUTES: string;
}

interface ExitRecord { at: string; how: string }
interface BootRecord { at: string; why: string; version: string; previousStop: ExitRecord | null }

const PORT = 8080;
/** How long a forwarded request may take to start answering before the app's health is checked. */
const ANSWER_WAIT_MS = 45_000;
const HEALTH_WAIT_MS = 5_000;
/** Before restarting a slow app: this many more health checks, this far apart (about 2 more minutes). */
const HEALTH_RETRIES = 6;
const HEALTH_RETRY_GAP_MS = 15_000;
/** After asking the container to restart only the app (keeping its disk), how long to wait for it. */
const APP_RESTART_WAIT_MS = 60_000;
/** Signal the container's entrypoint treats as "restart the app, keep the container" (SIGUSR2). */
const RESTART_APP_SIGNAL = 12;
const STATE_HOST = "state.cw.internal";
const STATE_KEY = "state.json";
const MAX_STATE_BYTES = 50 * 1024 * 1024;
/** Hosts the container may reach over HTTPS. */
const ALLOWED_HTTPS = ["api.anthropic.com", "github.com", "api.github.com", "codeload.github.com", "objects.githubusercontent.com", "raw.githubusercontent.com", "openrouter.ai"];

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.hostname !== env.DASH_HOSTNAME) return new Response("Not found", { status: 404 });
    const jwt = request.headers.get("cf-access-jwt-assertion");
    if (!jwt) return deny("Sign in through Cloudflare Access to use the dashboard.");
    // Setup check: which secret NAMES this running version can see (true/false only, never values).
    // Only reachable through Access (it needs the Access login header).
    if (url.pathname === "/cw-config-check") {
      return new Response(JSON.stringify(configCheck(env), null, 2) + "\n", { headers: { "content-type": "application/json", "cache-control": "no-store" } });
    }
    let who: Awaited<ReturnType<typeof verifyAccessJwt>>;
    try {
      who = await verifyAccessJwt(jwt, { teamDomain: env.ACCESS_TEAM_DOMAIN, aud: env.ACCESS_AUD, allowedEmail: env.ALLOWED_EMAIL, serviceClientId: env.SYNC_CLIENT_ID });
    } catch (e) {
      const why = e instanceof AccessError ? e.message : "login check failed";
      console.warn(`[access] denied: ${why} | version ${env.CF_VERSION_METADATA?.id ?? "?"} | secrets seen ${JSON.stringify(configCheck(env).secretsSet)}`);
      return deny(`${why}\n(Worker version ${env.CF_VERSION_METADATA?.id ?? "unknown"}. Details: /cw-config-check)`);
    }
    try {
      // Tell the app who is signed in (shown top right). Set here only, after the login check; any
      // value the browser sent is replaced.
      const headers = new Headers(request.headers);
      headers.delete("x-cw-service"); // only ever set below, after the check
      if (who.service) {
        // The PC's sync token may send its session list and nothing else.
        if (!isSyncRequest(request.method, url.pathname)) return deny("the sync service token can only send the session list (POST /api/outside/sync)");
        headers.set("x-cw-service", "sync");
        headers.set("x-cw-user", "cw sync");
      } else {
        headers.set("x-cw-user", who.email);
        // IT news, vulnerabilities and alerts (public feeds): answered here, not by the container, so the
        // container's egress stays limited to Anthropic and GitHub, and the page loads while it sleeps.
        if (request.method === "GET" && url.pathname === "/api/intel") return await intelAnswer(url.searchParams.get("fresh") === "1");
      }
      return await env.DASH.getByName("main").fetch(new Request(request, { headers }));
    } catch (e) {
      // Without this, any error shows as Cloudflare's "Error 1101 Worker threw exception".
      const msg = errText(e);
      console.error(`[dashboard] request failed: ${msg}`);
      return new Response(`The dashboard hit an error: ${msg}\n\nReload in a few seconds. If it keeps happening, run  npx wrangler tail  and reload, then send the [dashboard] lines.\n`, { status: 502, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
    }
  },
} satisfies ExportedHandler<Env>;

// One cached report per Worker isolate (15 min; "fresh" at most once a minute). Public data only.
const intel = new IntelCache((u, init) => fetch(u, init));
async function intelAnswer(fresh: boolean): Promise<Response> {
  const report = await intel.get(fresh);
  return new Response(JSON.stringify(report), { headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
}

const SECRET_NAMES = ["ACCESS_TEAM_DOMAIN", "ACCESS_AUD", "ALLOWED_EMAIL", "ANTHROPIC_API_KEY", "GITHUB_TOKEN"] as const;


/** Names and true/false only. Never returns a secret's value. */
export function configCheck(env: Env) {
  const secretsSet = Object.fromEntries(SECRET_NAMES.map((n) => [n, typeof env[n] === "string" && env[n].trim() !== ""]));
  return {
    workerVersion: env.CF_VERSION_METADATA?.id ?? "unknown",
    deployedAt: env.CF_VERSION_METADATA?.timestamp ?? "unknown",
    dashHostname: env.DASH_HOSTNAME ?? "(not set)",
    secretsSet,
    /** Optional: set when the PC sync (cw sync) is configured. */
    syncClientIdSet: typeof env.SYNC_CLIENT_ID === "string" && env.SYNC_CLIENT_ID.trim() !== "",
    /** Optional: set when other models (OpenRouter) are turned on for the Chat tab. */
    openRouterKeySet: typeof env.OPENROUTER_API_KEY === "string" && env.OPENROUTER_API_KEY.trim() !== "",
    hint: Object.values(secretsSet).every(Boolean)
      ? "All five secrets are set on this version."
      : "Any false: run  npx wrangler secret put <NAME>  from the folder with wrangler.jsonc, using the same Cloudflare account that owns this domain (npx wrangler whoami).",
  };
}

/** An error's message without stack traces. Runtime errors here don't contain secret values. */
function errText(e: unknown): string {
  return (e instanceof Error ? `${e.name}: ${e.message}` : String(e)).slice(0, 500);
}

function deny(why: string): Response {
  return new Response(`Access denied: ${why}\n`, { status: 403, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
}

export class Dashboard extends DurableObject<Env> {
  private booting: Promise<void> | null = null;
  /** The sleep timer belongs to this object's instance: a restarted Durable Object starts without one. */
  private sleepTimerSet = false;

  async fetch(request: Request): Promise<Response> {
    const secret = await this.secret();
    const container = this.ctx.container;
    if (!container) return new Response("Container not configured", { status: 500 });
    // After a deploy, a container that is still awake runs the old image. Restart it once so the new
    // version (UI and app) is served right away. Saved state is in R2 and work is pushed after every
    // turn, so a restart loses nothing but the current clone, which is re-made on the next message.
    const version = this.env.CF_VERSION_METADATA?.id;
    // Diagnostics (behind Access like everything else): why and when the container last (re)started.
    if (new URL(request.url).pathname === "/cw-container-status") {
      const body = { running: container.running, version, history: (await this.ctx.storage.get<BootRecord[]>("boots")) ?? [], lastExit: (await this.ctx.storage.get<ExitRecord>("lastExit")) ?? null };
      return new Response(JSON.stringify(body, null, 2) + "\n", { headers: { "content-type": "application/json", "cache-control": "no-store" } });
    }
    let why = "the container wasn't running";
    if (container.running && version && (await this.ctx.storage.get<string>("bootedVersion")) !== version && !this.booting) {
      console.log(`[dashboard] new version ${version}: restarting the container`);
      why = "a new version was deployed";
      try { await container.destroy(); } catch (e) { console.warn(`[dashboard] restart: ${errText(e)}`); }
    }
    if (!container.running) {
      this.booting ??= this.boot(container, secret, why).finally(() => { this.booting = null; });
      try {
        await this.booting;
      } catch (e) {
        const msg = errText(e);
        console.error(`[dashboard] container failed to start: ${msg}`);
        return new Response(`The dashboard is starting but didn't come up: ${msg}\nReload in a few seconds.\n`, { status: 503, headers: { "retry-after": "5", "content-type": "text/plain; charset=utf-8" } });
      }
    }
    if (!this.sleepTimerSet) {
      // Cloudflare stops the container soon after the Durable Object goes idle unless this is set,
      // and it is lost whenever the Durable Object restarts. Set it again for this instance.
      try { await container.setInactivityTimeout(sleepMinutes(this.env.SLEEP_AFTER_MINUTES) * 60_000); this.sleepTimerSet = true; } catch (e) { console.warn(`[dashboard] sleep timer: ${errText(e)}`); }
    }
    const headers = new Headers(request.headers);
    headers.set("x-cw-upstream", secret);
    headers.delete("cf-access-jwt-assertion"); // the app doesn't need the login token
    // Containers refuse https:// URLs, so call it over plain HTTP with the same path and query.
    const forwarded = new Request(containerUrl(request.url), { method: request.method, headers, body: request.body, redirect: "manual" });
    const answer = container.getTcpPort(PORT).fetch(forwarded);
    // Every app route answers (or starts streaming) within seconds. If it doesn't, check whether the app
    // is alive; a hung app is restarted instead of leaving every page load spinning forever.
    const first = await withTimeout(answer, ANSWER_WAIT_MS);
    if (first !== TIMED_OUT) return first;
    // A busy container (a clone, Claude Code starting) can miss one health check. Restarting it then
    // wipes the clone and starts the same work again, so give it a few more chances first.
    for (let i = 0; i < HEALTH_RETRIES; i++) {
      if (await this.healthy(container)) return answer;
      console.warn(`[dashboard] app slow to answer (health check ${i + 1} of ${HEALTH_RETRIES} failed); waiting before restarting`);
      await new Promise((done) => setTimeout(done, HEALTH_RETRY_GAP_MS));
    }
    if (await this.healthy(container)) return answer;
    answer.catch(() => undefined);
    // First restart only the app inside the container. The disk, and so the repo clones, survive that;
    // restarting the whole container wipes them and the next message has to clone again.
    if (await this.restartApp(container)) {
      return new Response("The dashboard stopped responding, so its app was restarted (your repos were kept). Reload the page.\n", { status: 503, headers: { "retry-after": "5", "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
    }
    console.error(`[dashboard] app stopped answering (no reply in ${ANSWER_WAIT_MS / 1000} s, health check failed, app restart didn't help): restarting the container`);
    await this.noteExit(`restarted by the dashboard: the app gave no answer in ${ANSWER_WAIT_MS / 1000} s, failed ${HEALTH_RETRIES + 1} health checks over about 2 minutes, and restarting only the app didn't help`);
    try { await container.destroy(); } catch (e) { console.warn(`[dashboard] restart: ${errText(e)}`); }
    return new Response("The dashboard stopped responding, so it is restarting. Reload in about a minute.\n", { status: 503, headers: { "retry-after": "30", "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
  }

  /**
   * Ask the entrypoint to restart only the app (deploy/cloudflare/entrypoint.sh), then wait for it to
   * answer. Several stuck requests can reach this at once; they share one restart.
   */
  private appRestart: Promise<boolean> | null = null;
  private restartApp(container: Container): Promise<boolean> {
    this.appRestart ??= (async () => {
      console.warn("[dashboard] app stopped answering: restarting only the app (the container and its disk stay)");
      try { container.signal(RESTART_APP_SIGNAL); } catch (e) { console.warn(`[dashboard] app restart: ${errText(e)}`); return false; }
      const history = (await this.ctx.storage.get<BootRecord[]>("boots")) ?? [];
      const record: BootRecord = { at: new Date().toISOString(), why: "app restarted inside the container (it stopped answering); repo clones kept", version: this.env.CF_VERSION_METADATA?.id ?? "?", previousStop: null };
      await this.ctx.storage.put("boots", [record, ...history].slice(0, 20));
      const until = Date.now() + APP_RESTART_WAIT_MS;
      await new Promise((done) => setTimeout(done, 3_000)); // let the old app go first
      while (Date.now() < until) {
        if (await this.healthy(container)) return true;
        await new Promise((done) => setTimeout(done, 2_000));
      }
      return false;
    })().finally(() => { this.appRestart = null; });
    return this.appRestart;
  }

  /** True if the app answers /healthz within a few seconds. */
  private async healthy(container: Container): Promise<boolean> {
    try {
      const r = await withTimeout(container.getTcpPort(PORT).fetch("http://container/healthz"), HEALTH_WAIT_MS);
      return r !== TIMED_OUT && r.ok;
    } catch {
      return false;
    }
  }

  /** Random secret shared with the container, kept across Durable Object restarts. */
  private async secret(): Promise<string> {
    let s = await this.ctx.storage.get<string>("upstreamSecret");
    if (!s) {
      const bytes = crypto.getRandomValues(new Uint8Array(32));
      s = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
      await this.ctx.storage.put("upstreamSecret", s);
    }
    return s;
  }

  /** Remember how the container stopped, unless something already recorded it. */
  private async noteExit(how: string): Promise<void> {
    const at = new Date().toISOString();
    console.warn(`[dashboard] container stopped: ${how}`);
    const known = await this.ctx.storage.get<ExitRecord>("lastExit");
    await this.ctx.storage.put<ExitRecord>("lastExit", known ? { at: known.at, how: `${known.how}; then ${how}` } : { at, how });
  }

  private async boot(container: Container, secret: string, why: string): Promise<void> {
    const lastExit = (await this.ctx.storage.get<ExitRecord>("lastExit")) ?? null;
    const history = (await this.ctx.storage.get<BootRecord[]>("boots")) ?? [];
    const record: BootRecord = { at: new Date().toISOString(), why, version: this.env.CF_VERSION_METADATA?.id ?? "?", previousStop: lastExit };
    await this.ctx.storage.put("boots", [record, ...history].slice(0, 20));
    await this.ctx.storage.delete("lastExit");
    console.log(`[dashboard] starting the container: ${why}; previous stop: ${lastExit ? `${lastExit.at} ${lastExit.how}` : "not recorded"}`);
    const egress = (this.ctx.exports as unknown as { Egress: Fetcher }).Egress;
    await container.interceptOutboundHttp(STATE_HOST, egress);
    for (const host of ALLOWED_HTTPS) await container.interceptOutboundHttps(host, egress);
    container.start({
      image: container.images.base!,
      // 1/2 vCPU, 4 GiB memory, 8 GB disk. Billed only while awake.
      instance: "standard-1",
      enableInternet: false,
      env: {
        CW_UPSTREAM_SECRET: secret,
        CW_STATE_URL: `http://${STATE_HOST}/state`,
        CW_MONTHLY_BUDGET_USD: this.env.CW_MONTHLY_BUDGET_USD || "50",
        CW_WORKSPACE: "/workspace",
        // A placeholder: Egress swaps in the real key on the way out.
        ANTHROPIC_API_KEY: "sk-ant-placeholder-added-by-worker",
        // Only when the secret is set, so the picker can say "no key" otherwise. Egress swaps in the real one.
        ...(this.env.OPENROUTER_API_KEY ? { OPENROUTER_API_KEY: "sk-or-placeholder-added-by-worker" } : {}),
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        // Fixed wording only (see restartPhrase): the app shows it if it has to clone a repo again.
        CW_RESTART_REASON: restartPhrase(why, lastExit, sleepMinutes(this.env.SLEEP_AFTER_MINUTES)),
        DISABLE_AUTOUPDATER: "1",
      },
    });
    // Record how it ends: monitor() settles when the container stops (rejects on a crash or kill).
    container.monitor().then(
      () => this.noteExit("the app exited"),
      (e) => this.noteExit(`stopped: ${errText(e)}`),
    ).catch(() => undefined);
    if (this.env.CF_VERSION_METADATA?.id) await this.ctx.storage.put("bootedVersion", this.env.CF_VERSION_METADATA.id);
    await container.setInactivityTimeout(sleepMinutes(this.env.SLEEP_AFTER_MINUTES) * 60_000);
    this.sleepTimerSet = true;
    // Wait until the app answers (cold start plus Node start-up).
    for (let i = 0; i < 120; i++) {
      try {
        const r = await withTimeout(container.getTcpPort(PORT).fetch("http://container/healthz"), HEALTH_WAIT_MS);
        if (r !== TIMED_OUT && r.ok) return;
      } catch {
        // not listening yet
      }
      await new Promise((done) => setTimeout(done, 500));
    }
    throw new Error("the app didn't answer within 60 seconds");
  }
}

/** Every outbound request from the container comes through here. */
export class Egress extends WorkerEntrypoint<Env> {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.hostname === STATE_HOST) return this.state(request, url);
    if (url.protocol !== "https:" || !ALLOWED_HTTPS.includes(url.hostname)) {
      console.warn(`[egress] blocked ${request.method} ${url.protocol}//${url.hostname}`);
      return new Response("blocked by the dashboard's network policy", { status: 403 });
    }
    const headers = new Headers(request.headers);
    if (url.hostname === "api.anthropic.com") {
      headers.delete("authorization");
      headers.set("x-api-key", this.env.ANTHROPIC_API_KEY);
    } else if (url.hostname === "github.com" && this.env.GITHUB_TOKEN) {
      headers.set("authorization", `Basic ${btoa(`x-access-token:${this.env.GITHUB_TOKEN}`)}`);
    } else if (url.hostname === "openrouter.ai") {
      if (this.env.OPENROUTER_API_KEY) headers.set("authorization", `Bearer ${this.env.OPENROUTER_API_KEY}`);
      else headers.delete("authorization");
    } else if (url.hostname === "api.github.com" && this.env.GITHUB_TOKEN) {
      headers.set("authorization", `Bearer ${this.env.GITHUB_TOKEN}`);
    } else {
      headers.delete("authorization");
    }
    return fetch(new Request(url.toString(), { method: request.method, headers, body: request.body, redirect: "manual" }));
  }

  /** GET/PUT /state: the app's saved projects, sessions, chats and costs, in the private R2 bucket. */
  private async state(request: Request, url: URL): Promise<Response> {
    if (url.pathname !== "/state") return new Response("not found", { status: 404 });
    if (request.method === "GET") {
      const obj = await this.env.STATE.get(STATE_KEY);
      return obj ? new Response(obj.body, { headers: { "content-type": "application/json" } }) : new Response("no saved state", { status: 404 });
    }
    if (request.method === "PUT") {
      const text = await request.text();
      if (text.length > MAX_STATE_BYTES) return new Response("state too large", { status: 413 });
      try { JSON.parse(text); } catch { return new Response("not JSON", { status: 400 }); }
      await this.env.STATE.put(STATE_KEY, text, { httpMetadata: { contentType: "application/json" } });
      // One rolling copy per day, so a bad save can be undone from the R2 dashboard.
      await this.env.STATE.put(`backups/state-${new Date().toISOString().slice(0, 10)}.json`, text, { httpMetadata: { contentType: "application/json" } });
      return new Response(null, { status: 204 });
    }
    return new Response("method not allowed", { status: 405 });
  }
}
