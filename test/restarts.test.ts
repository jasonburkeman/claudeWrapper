// The hosted dashboard used to clone a project's repo again on every message: Claude Code starting
// up starved the web app on the container's half CPU, the Worker restarted the whole container, and
// that wiped the clone. These tests cover the pieces of the fix.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import { claudeNice, gentleSpawnOptions, type QueryFn } from "../src/session.ts";
import { recloneNote, SessionManager } from "../src/manager.ts";
import { hostedConfigFromEnv, plainReason } from "../src/hosted.ts";
import { restartPhrase, sleepMinutes } from "../deploy/cloudflare/forward.ts";

test("Claude Code runs under nice only when CW_CLAUDE_NICE is a sane value", () => {
  assert.equal(claudeNice({}), null);
  assert.equal(claudeNice({ CW_CLAUDE_NICE: "15" }), 15);
  for (const bad of ["0", "-5", "20", "abc", "1.5"]) assert.equal(claudeNice({ CW_CLAUDE_NICE: bad }), null, bad);
  assert.deepEqual(gentleSpawnOptions({}), {});
  assert.equal(typeof gentleSpawnOptions({ CW_CLAUDE_NICE: "15" }).spawnClaudeCodeProcess, "function");
});

test("the gentle spawn really lowers the child's priority", { skip: process.platform === "win32" }, async () => {
  const spawnFn = gentleSpawnOptions({ CW_CLAUDE_NICE: "7" }).spawnClaudeCodeProcess!;
  const child = spawnFn({ command: "sh", args: ["-c", "ps -o ni= -p $$"], env: { ...process.env }, signal: new AbortController().signal }) as unknown as import("node:child_process").ChildProcess;
  let out = "";
  child.stdout!.on("data", (d) => { out += String(d); });
  await new Promise((done) => child.on("exit", done));
  const mine = Number(readFileSync("/proc/self/stat", "utf8").split(") ")[1]!.split(" ")[16]);
  assert.equal(Number(out.trim()), Math.min(19, mine + 7));
});

test("re-clone note: says why, once, and names the session's branch", async () => {
  assert.match(recloneNote("owner/site", "abcdef1234", "a new version of the dashboard was deployed"), /^Getting owner\/site ready again: a new version of the dashboard was deployed, and a restart clears .* cw\/abcdef12 branch/);
  assert.match(recloneNote("owner/site", "abcdef1234", null), /the dashboard restarted since your last message/);

  const ws = mkdtempSync(join(tmpdir(), "cw-rn-"));
  const q: QueryFn = ({ prompt }) => {
    async function* gen() {
      for await (const _m of prompt) {
        yield { type: "assistant", parent_tool_use_id: null, session_id: "s1", message: { content: [{ type: "text", text: "ok" }], usage: { input_tokens: 1, output_tokens: 1 } } };
        yield { type: "result", subtype: "success", is_error: false, result: "ok", session_id: "s1", total_cost_usd: 0.001, modelUsage: {} };
      }
    }
    const it = gen() as unknown as ReturnType<QueryFn>;
    Object.assign(it, { interrupt: async () => {}, setModel: async () => {}, applyFlagSettings: async () => {}, close: () => {} });
    return it;
  };
  let clones = 0;
  const m = new SessionManager(q, null, {
    validatePaths: false,
    hosted: { workspace: ws, monthlyBudgetUSD: 10, restartReason: "the dashboard stopped responding and was restarted", reclone: async (p) => { clones++; mkdirSync(p.path, { recursive: true }); } },
  });
  const p = m.createProject("site", join(ws, "site"));
  m.setProjectRepo(p.id, "owner/site");
  const s = m.createSession(p.id, {});
  await m.send(s.id, "hello");
  await m.send(s.id, "and again");
  assert.equal(clones, 1, "the clone is kept between messages");
  const notes = m.session(s.id).messages.filter((x) => /ready again/.test(x.text));
  assert.equal(notes.length, 1, "the note shows only when a clone was actually needed");
  assert.match(notes[0]!.text, /stopped responding and was restarted/);
  await m.closeAll();
});

test("restart reason: fixed phrases from the Worker, and the app drops anything unexpected", () => {
  assert.equal(restartPhrase("a new version was deployed", null, 60), "a new version of the dashboard was deployed");
  assert.equal(restartPhrase("the container wasn't running", { how: "restarted by the dashboard: the app gave no answer" }, 60), "the dashboard stopped responding and was restarted");
  assert.equal(restartPhrase("the container wasn't running", { how: "stopped: Error: exit 137" }, 60), "the dashboard stopped unexpectedly and was started again");
  assert.match(restartPhrase("the container wasn't running", null, 30), /asleep \(it sleeps after 30 idle minutes\)/);
  for (const why of ["a new version was deployed", "x"]) for (const prev of [null, { how: "restarted by the dashboard" }, { how: "the app exited" }]) {
    assert.ok(plainReason(restartPhrase(why, prev, 60)), "every phrase the Worker sends gets through the app's filter");
  }
  assert.equal(plainReason("<script>alert(1)</script>"), null);
  assert.equal(plainReason("line one\nline two"), null);
  assert.equal(plainReason(undefined), null);
  assert.equal(hostedConfigFromEnv({ CW_RESTART_REASON: "a new version of the dashboard was deployed" }).restartReason, "a new version of the dashboard was deployed");
  assert.equal(sleepMinutes(undefined), 60);
  assert.equal(sleepMinutes("1"), 5);
  assert.equal(sleepMinutes("9999"), 360);
});

/** A free TCP port. */
async function freePort(): Promise<number> {
  return new Promise((done) => { const s = createServer().listen(0, () => { const p = (s.address() as { port: number }).port; s.close(() => done(p)); }); });
}

async function waitFor<T>(f: () => Promise<T | null>, ms = 8000): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const v = await f().catch(() => null);
    if (v !== null) return v;
    if (Date.now() > until) throw new Error("timed out");
    await new Promise((d) => setTimeout(d, 100));
  }
}

test("entrypoint supervisor: SIGUSR2 and crashes restart only the app; SIGTERM stops everything", { skip: process.platform === "win32" }, async () => {
  // The real supervisor loop, with the app swapped for a tiny server that reports its pid.
  const dir = mkdtempSync(join(tmpdir(), "cw-sup-"));
  const port = await freePort();
  const app = join(dir, "app.mjs");
  writeFileSync(app, `import { createServer } from "node:http"; createServer((_q, r) => r.end(String(process.pid))).listen(${port});`);
  const src = readFileSync(new URL("../deploy/cloudflare/entrypoint.sh", import.meta.url), "utf8");
  // Keep the script's shell options (such as `set -e` at the top): they changed how the loop behaves
  // on the real container, and an earlier version of this test dropped them and missed that.
  const options = src.slice(0, src.indexOf("cd /app")).split("\n").filter((l) => /^set [-+]\w+/.test(l)).join("\n");
  assert.match(options, /set -e/, "the start-up part of the script still uses set -e");
  const loop = options + "\n" + src.slice(src.indexOf("cd /app"))
    .replace("cd /app", `cd ${dir}`)
    .replace(/nice -n -5 setpriv .*&$/m, `${process.execPath} ${app} &`);
  assert.ok(!/nice -n -5 setpriv/.test(loop), "found the app command to replace");
  writeFileSync(join(dir, "sup.sh"), loop);
  const sup = spawn("sh", [join(dir, "sup.sh")], { stdio: "ignore" });
  const pid = () => waitFor(async () => { const r = await fetch(`http://127.0.0.1:${port}/`); return r.ok ? await r.text() : null; });
  try {
    const first = await pid();
    sup.kill("SIGUSR2");
    const second = await waitFor(async () => { const p = await pid(); return p !== first ? p : null; });
    assert.notEqual(second, first, "SIGUSR2 restarted the app");
    process.kill(Number(second), "SIGKILL");
    const third = await waitFor(async () => { const p = await pid(); return p !== second ? p : null; });
    assert.notEqual(third, second, "a crashed app is started again");
    const exited = new Promise((done) => sup.on("exit", done));
    sup.kill("SIGTERM");
    await exited;
    await assert.rejects(fetch(`http://127.0.0.1:${port}/`), "SIGTERM stops the app too");
  } finally {
    sup.kill("SIGKILL");
  }
});
