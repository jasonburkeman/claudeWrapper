#!/usr/bin/env node
// cw: CLI entry point (design §1).
//   cw route "<prompt>" [--tier T] [--context N] [--floor T] [--boundary] [--turns-since N]
//        Dry run: show the routing decision. No API calls.
//   cw chat [--cwd DIR] [--pin T]
//        Interactive session. Each line is classified and routed before it is sent.
//        Commands: /stop, /switch <tier> [full|summary], /pin <tier|off>, /override-floor, /status, /quit
//   cw agent "<task>" --model <openrouter id> [--cwd DIR]
//        A non-Claude model does the task with the wrapper's own tools in a scratch checkout (docs/agent-harness.md).

import { authStatus, claudeBinary, loginCommand } from "./auth.js";
import { createInterface } from "node:readline/promises";
import { stdin, stdout, argv, exit } from "node:process";
import { classify } from "./classify.js";
import { MODELS, parseTier, type Tier } from "./models.js";
import { route, type SessionState } from "./router.js";
import { seedMessage, WrappedSession } from "./session.js";
import { spawn } from "node:child_process";
import { defaultStorePath, startServer } from "./server.js";
import { hostedConfigFromEnv, pullState, stateUploader } from "./hosted.js";
import { cmdAgent } from "./agent/cli.js";
import { collectLocal, loadSyncConfig, pushSnapshot, saveSyncConfig, syncConfigPath } from "./sync.js";

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

function tierArg(v: string | undefined, fallback: Tier | null): Tier | null {
  if (v === undefined) return fallback;
  if (v === "off" || v === "none") return null;
  const t = parseTier(v);
  if (t === undefined) throw new Error(`unknown tier: ${v} (use haiku|sonnet|opus|fable or 0-3)`);
  return t;
}

function newState(tier: Tier = 1): SessionState {
  return {
    tier, effort: "medium", floor: null, floorOverride: false, pinned: null,
    contextTokens: 0, turnsSinceSwitch: Infinity, atBoundary: true, escalationSignal: false,
  };
}

function cmdRoute(args: string[]): void {
  const prompt = args.find((a, i) => !a.startsWith("--") && !args[i - 1]?.startsWith("--"));
  if (!prompt) throw new Error('usage: cw route "<prompt>" [--tier T] [--context N] [--floor T]');
  const s = newState(tierArg(flag(args, "--tier"), 1) ?? 1);
  s.contextTokens = Number(flag(args, "--context") ?? 0);
  s.floor = tierArg(flag(args, "--floor"), null);
  s.atBoundary = !args.includes("--mid-task");
  s.turnsSinceSwitch = Number(flag(args, "--turns-since") ?? Infinity);
  const c = classify(prompt);
  const d = route(s, c);
  stdout.write(JSON.stringify({ classification: c, decision: { ...d, model: MODELS[d.tier].id } }, null, 2) + "\n");
}

async function cmdChat(args: string[]): Promise<void> {
  const cwd = flag(args, "--cwd") ?? process.cwd();
  const state = newState(1);
  state.pinned = tierArg(flag(args, "--pin"), null);
  const rl = createInterface({ input: stdin, output: stdout });
  let session: WrappedSession | null = null;
  let pendingTurn: Promise<unknown> | null = null;

  const status = () =>
    `[${MODELS[state.tier].label} · ${state.effort}${state.pinned !== null ? " · pinned" : ""}${state.floor !== null && !state.floorOverride ? ` · floor ${MODELS[state.floor].label}` : ""}${state.floorOverride ? " · FLOOR OVERRIDDEN" : ""} · $${(session?.totalCostUSD ?? 0).toFixed(4)}]`;

  stdout.write(`cw chat in ${cwd}. /quit to exit.\n`);
  for (;;) {
    const line = (await rl.question(`${status()} > `)).trim();
    if (!line) continue;
    if (line === "/quit") break;
    if (line === "/status") { stdout.write(status() + "\n"); continue; }
    if (line === "/override-floor") {
      state.floorOverride = true;
      stdout.write("Security/schema floor lifted for this session. This is logged.\n");
      console.error(`[audit] ${new Date().toISOString()} floor override by user, session ${session?.sessionId ?? "new"}`);
      continue;
    }
    if (line.startsWith("/pin")) {
      state.pinned = tierArg(line.split(/\s+/)[1] ?? "off", null);
      stdout.write(`pin: ${state.pinned === null ? "off" : MODELS[state.pinned].label}\n`);
      continue;
    }
    if (line === "/stop") {
      if (session?.running) await session.interrupt();
      stdout.write("stopped.\n");
      continue;
    }
    if (line.startsWith("/switch")) {
      const [, t, m] = line.split(/\s+/);
      const target = tierArg(t, null);
      if (target === null || !session) { stdout.write("usage: /switch <tier> [full|summary] (after the first turn)\n"); continue; }
      if (state.floor !== null && !state.floorOverride && target < state.floor) {
        stdout.write(`refused: below the ${MODELS[state.floor].label} floor. Use /override-floor first.\n`);
        continue;
      }
      const mode = m === "summary" ? "summary" : "full";
      session = await session.forceStopAndSwitch(target, mode, "user /switch");
      state.tier = target;
      state.turnsSinceSwitch = 0;
      if (mode === "summary") state.contextTokens = 5_000;
      stdout.write(`switched to ${MODELS[target].label} (${mode}). Send a message to continue.\n`);
      continue;
    }

    const c = classify(line);
    if (c.sessionFloor !== null) state.floor = (state.floor === null ? c.sessionFloor : Math.max(state.floor, c.sessionFloor)) as Tier;
    const d = route(state, c);
    stdout.write(`  route: ${MODELS[d.tier].label} · ${d.effort} — ${d.reason}\n`);

    if (!session) {
      session = new WrappedSession({ cwd, tier: d.tier, effort: d.effort });
    } else if (d.switched && d.handoff === "summary") {
      session = await session.forceStopAndSwitch(d.tier, "summary", d.reason);
    } else {
      await session.setTier(d.tier, d.reason);
      await session.setEffort(d.effort, d.reason);
    }
    state.tier = d.tier;
    state.effort = d.effort;
    state.turnsSinceSwitch = d.switched ? 0 : state.turnsSinceSwitch + 1;

    let text = line;
    if (session.pendingSeed) { text = seedMessage(session.pendingSeed, line); session.pendingSeed = null; }
    session.on("event", (e) => {
      if (e.type === "message" && e.message.type === "assistant") {
        for (const b of e.message.message.content) if (b.type === "text") stdout.write(b.text);
      }
    });
    pendingTurn = session.send(text);
    const r = (await pendingTurn) as { ok: boolean; costUSD: number };
    session.removeAllListeners("event");
    state.contextTokens = session.contextTokens || state.contextTokens;
    state.atBoundary = true; // slice 1: every completed turn counts as a boundary; the turn monitor refines this later
    stdout.write(`\n  turn: ${r.ok ? "ok" : "error"} · $${r.costUSD.toFixed(4)}\n`);
  }
  rl.close();
  await session?.close();
}

/** Sign Claude Code in, using the same copy of Claude Code the app runs, then show the result. */
async function cmdLogin(): Promise<void> {
  const bin = claudeBinary();
  stdout.write(`Signing in Claude Code (${bin}). A browser window will open; sign in with your Claude account.\n`);
  const code = await new Promise<number>((done) => {
    const p = spawn(bin, ["auth", "login"], { stdio: "inherit", windowsHide: false });
    p.on("error", (e) => { stdout.write(`Couldn't start Claude Code: ${e.message}. Run npm install first.\n`); done(1); });
    p.on("exit", (c) => done(c ?? 1));
  });
  const a = await authStatus();
  stdout.write(a.loggedIn ? `\nDone. Live sessions will use ${a.using}. Start the app with: npm run live\n` : `\nStill not signed in (exit ${code}). ${a.error ?? ""}\n`);
  for (const f of a.fix) stdout.write(`- ${f}\n`);
}

async function cmdServe(args: string[]): Promise<void> {
  if (args.includes("--hosted")) return cmdServeHosted(args);
  const hasKey = Boolean(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN || process.env.CLAUDE_CODE_OAUTH_TOKEN);
  // Live sessions run Claude Code, so a normal Claude sign-in is enough; an API key isn't required.
  const auth = args.includes("--demo") ? null : await authStatus().catch(() => null);
  const demo = args.includes("--demo") || (!args.includes("--live") && !hasKey && !auth?.loggedIn);
  const port = Number(flag(args, "--port") ?? process.env.CW_PORT ?? 4317);
  const srv = await startServer({ port, demo, storePath: defaultStorePath(demo) });
  stdout.write(`claudeWrapper command center (${demo ? "DEMO mode: simulated Claude, no API calls" : "LIVE mode: real API calls, real cost"})\n`);
  if (demo && !args.includes("--demo")) stdout.write(`Claude Code isn't signed in and no API key is set, so starting in demo mode. To use real Claude: run  ${loginCommand()}  then start again.\n`);
  if (!demo && auth) stdout.write(auth.loggedIn ? `Signed in: live sessions use ${auth.using}.\n` : `WARNING: Claude Code isn't signed in. Run  ${auth.loginCommand}  then click "Check again" in the app.\n`);
  stdout.write(`Open ${srv.url}  (Ctrl+C to stop)\n`);
  if (!args.includes("--no-open")) openBrowser(srv.url);
  let closing = false;
  const shutdown = () => { if (closing) return; closing = true; void srv.close().then(() => exit(0)); };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  // Started by the desktop app (desktop/main.cjs): tell it the address, and shut down cleanly when it
  // asks or goes away. Windows has no SIGTERM between processes, so this is the graceful path there.
  if (process.send) {
    process.send({ type: "ready", url: srv.url, demo });
    process.on("message", (m) => { if (m === "shutdown") shutdown(); });
    process.on("disconnect", shutdown);
  }
}

/**
 * Hosted mode, inside the Cloudflare container (deploy/cloudflare). Loads the saved state through the
 * Worker, saves every change back, and never opens a browser. Credentials are not in this process:
 * the Worker adds them to outbound requests.
 */
async function cmdServeHosted(args: string[]): Promise<void> {
  const cfg = hostedConfigFromEnv();
  // Claude Code runs as a child of this process; keep the Worker's secret out of its environment.
  delete process.env.CW_UPSTREAM_SECRET;
  // Claude Code runs at lower CPU priority than this app, so the app keeps answering (src/session.ts).
  process.env.CW_CLAUDE_NICE ??= "15";
  const loaded = await pullState(cfg);
  const uploader = stateUploader(cfg);
  const port = Number(flag(args, "--port") ?? process.env.CW_PORT ?? 8080);
  const srv = await startServer({ port, demo: false, storePath: cfg.localStatePath, hosted: { ...cfg, onFlush: () => uploader.push() } });
  stdout.write(`claudeWrapper hosted dashboard on port ${port} (state ${loaded}, workspace ${cfg.workspace}, monthly cap $${cfg.monthlyBudgetUSD})\n`);
  const shutdown = () => {
    void srv.close().then(() => uploader.drain()).then(() => exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

/**
 * cw sync: send this PC's Claude Code and Cowork session list (titles, folders, times; no chat text)
 * to the hosted dashboard, so its Today view shows them.
 *   cw sync --setup          save the dashboard address and the Cloudflare service token
 *   cw sync --dry-run        print exactly what would be sent, send nothing
 *   cw sync                  send once
 *   cw sync --every 10       send now and every 10 minutes until stopped (for a logon task)
 */
async function cmdSync(args: string[]): Promise<void> {
  if (args.includes("--setup")) {
    const rl = createInterface({ input: stdin, output: stdout });
    const url = (await rl.question("Dashboard address [https://dash.claudecommandcenter.com]: ")).trim() || "https://dash.claudecommandcenter.com";
    const clientId = (await rl.question("Service token Client ID: ")).trim();
    const clientSecret = (await rl.question("Service token Client Secret: ")).trim();
    rl.close();
    if (!clientId || !clientSecret) throw new Error("both the Client ID and the Client Secret are needed");
    saveSyncConfig({ url, clientId, clientSecret });
    stdout.write(`Saved to ${syncConfigPath()} (readable only by you). Try it with:  cw sync --dry-run  then  cw sync\n`);
    return;
  }
  const dry = args.includes("--dry-run") || args.includes("--whatif");
  const cfg = loadSyncConfig();
  if (!cfg && !dry) throw new Error("not set up yet: run  cw sync --setup  (or set CW_SYNC_URL, CW_SYNC_CLIENT_ID and CW_SYNC_CLIENT_SECRET)");
  const once = async () => {
    const snap = await collectLocal();
    if (dry) {
      stdout.write(JSON.stringify(snap, null, 2) + "\n");
      stdout.write(`Dry run: ${snap.sessions.length} session(s) would be sent to ${cfg?.url ?? "(not set up)"}. Nothing was sent.\n`);
      return;
    }
    const r = await pushSnapshot(cfg!, snap);
    stdout.write(`${new Date().toLocaleTimeString()} ${r} to ${cfg!.url}\n`);
  };
  const every = Number(flag(args, "--every") ?? 0);
  if (!every || dry) return once();
  if (!(every >= 1 && every <= 1440)) throw new Error("--every takes minutes, 1 to 1440");
  for (;;) {
    // Keep going after a failure (PC offline, dashboard asleep); the next round tries again.
    await once().catch((e: unknown) => console.error(`${new Date().toLocaleTimeString()} sync failed: ${e instanceof Error ? e.message : e}`));
    await new Promise((r) => setTimeout(r, every * 60_000));
  }
}

function openBrowser(url: string): void {
  try {
    const [cmd, cmdArgs] = process.platform === "win32" ? ["cmd", ["/c", "start", "", url]] : process.platform === "darwin" ? ["open", [url]] : ["xdg-open", [url]];
    spawn(cmd as string, cmdArgs as string[], { stdio: "ignore", detached: true }).on("error", () => undefined).unref();
  } catch {
    // Opening a browser is a convenience; the URL is printed either way.
  }
}

async function main(): Promise<void> {
  // The desktop app runs this file with Electron acting as Node. That switch must not reach the
  // programs Claude runs in a project, or an Electron app there would start as plain Node.
  delete process.env.ELECTRON_RUN_AS_NODE;
  const [cmd, ...rest] = argv.slice(2);
  if (cmd === "route") return cmdRoute(rest);
  if (cmd === "chat") return cmdChat(rest);
  if (cmd === "serve") return cmdServe(rest);
  if (cmd === "login") return cmdLogin();
  if (cmd === "sync") return cmdSync(rest);
  if (cmd === "agent") return cmdAgent(rest);
  stdout.write('usage:\n  cw serve [--demo | --live | --hosted] [--port N] [--no-open]\n  cw route "<prompt>" [--tier T] [--context N] [--floor T] [--mid-task] [--turns-since N]\n  cw chat [--cwd DIR] [--pin T]\n  cw sync [--setup | --dry-run | --every MINUTES]\n  cw agent "<task>" --model <openrouter id> [--cwd DIR] [--max-steps N] [--cap-session USD] [--cap-day USD]\n');
  exit(cmd ? 1 : 0);
}

main().catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : e);
  exit(1);
});
