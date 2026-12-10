import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAgent, trimHistory, type ApprovalRequest, type CheckpointInput } from "../src/agent/loop.ts";
import { checkOpenRouterKey, parseCompletion, readOpenRouterKey, ScriptedModel, type AgentMessage } from "../src/agent/model.ts";
import { estimateTaskUSD, MemoryLedger, MoneyGuard } from "../src/agent/money.ts";
import { commandEnv, isReadOnlyCommand, type PermissionAnswer } from "../src/agent/permissions.ts";
import { applyToProject, closeScratch, createScratch, scratchDiff } from "../src/agent/scratch.ts";
import { insideRoot, shellRunner, ToolBox, type Runner } from "../src/agent/tools.ts";

function tmp(): string {
  return mkdtempSync(join(tmpdir(), "cw-agent-test-"));
}

function repo(): string {
  const d = tmp();
  writeFileSync(join(d, "a.ts"), "export const x = 1;\nexport const y = 2;\n");
  mkdirSync(join(d, "src"));
  writeFileSync(join(d, "src", "b.ts"), "// hello\n");
  const g = (...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@localhost", ...a], { cwd: d, stdio: "pipe" });
  g("init", "-q");
  g("add", "-A");
  g("commit", "-qm", "start");
  return d;
}

const call = (name: string, args: unknown, id = name) => ({ id, name, arguments: JSON.stringify(args) });
const allow = async (): Promise<PermissionAnswer> => "allow";
const fakeRun = (code = 0, out = "ok"): Runner => async () => ({ code, output: out, timedOut: false });

// ------------------------------------------------------------------ paths and commands

test("insideRoot: keeps paths in the checkout, including through symlinks", () => {
  const d = repo();
  assert.equal(insideRoot(d, "src/b.ts").endsWith(join("src", "b.ts")), true);
  assert.ok(insideRoot(d, "new/file.ts")); // doesn't exist yet: fine
  for (const bad of ["../x", "/etc/passwd", "src/../../x", "a\0b"]) assert.throws(() => insideRoot(d, bad), new RegExp("outside|bad path"), bad);
  const outside = tmp();
  try {
    symlinkSync(outside, join(d, "link"));
    assert.throws(() => insideRoot(d, "link/secret.txt"), /outside/);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EPERM") throw e; // Windows without symlink rights
  }
});

test("isReadOnlyCommand: read-only commands pass; anything that runs code, writes, or leaves the folder asks", () => {
  for (const ok of ["git diff", "git status --short", "git log -5 --oneline", "ls src", "cat a.ts", "grep -n foo src/b.ts", "wc -l a.ts"]) assert.equal(isReadOnlyCommand(ok), true, ok);
  for (const no of [
    "npm test", "node a.ts", "npx tsx --test", "rm -rf src", "cat /etc/passwd", "cat ../secret", "cat ~/.ssh/id_rsa", "ls; rm a.ts", "cat a.ts > b.ts",
    "git diff --output=x", "git -c core.pager=sh diff", "git diff --no-index /etc/passwd a.ts", "git diff --ext-diff", "cat $(whoami)", "cat C:\\Users\\x",
    "grep -r x --include=../y", "curl https://example.test",
  ]) assert.equal(isReadOnlyCommand(no), false, no);
});

test("commandEnv: API keys and tokens never reach commands", () => {
  const env = commandEnv({ PATH: "/bin", HOME: "/h", OPENROUTER_API_KEY: "k", ANTHROPIC_API_KEY: "k", GH_TOKEN: "t", CW_UPSTREAM_SECRET: "s", AWS_SECRET_ACCESS_KEY: "s" });
  assert.equal(env.PATH, "/bin");
  assert.equal(env.HOME, "/h");
  for (const k of ["OPENROUTER_API_KEY", "ANTHROPIC_API_KEY", "GH_TOKEN", "CW_UPSTREAM_SECRET", "AWS_SECRET_ACCESS_KEY"]) assert.equal(env[k], undefined, k);
});

// ------------------------------------------------------------------ tools

test("ToolBox: read, search, edit (exactly once), write, and .git is off limits", async () => {
  const d = repo();
  const tb = new ToolBox(d, allow, fakeRun());
  assert.match((await tb.call("read_file", JSON.stringify({ path: "a.ts" }))).content, /1 {2}export const x = 1;/);
  assert.match((await tb.call("search", JSON.stringify({ pattern: "hello" }))).content, /src\/b\.ts:1:/);
  assert.match((await tb.call("list_files", "{}")).content, /src\/\n.*src\/b\.ts/s);
  assert.match((await tb.call("edit_file", JSON.stringify({ path: "a.ts", old_text: "export const", new_text: "x" }))).content, /appears 2 times/);
  assert.equal((await tb.call("edit_file", JSON.stringify({ path: "a.ts", old_text: "x = 1", new_text: "x = 10" }))).kind, "edit");
  assert.match(readFileSync(join(d, "a.ts"), "utf8"), /x = 10/);
  assert.equal((await tb.call("write_file", JSON.stringify({ path: "src/new/c.ts", content: "c" }))).kind, "edit");
  assert.equal(readFileSync(join(d, "src/new/c.ts"), "utf8"), "c");
  assert.match((await tb.call("write_file", JSON.stringify({ path: ".git/hooks/pre-commit", content: "x" }))).content, /\.git can't be changed/);
  assert.match((await tb.call("read_file", JSON.stringify({ path: "../../etc/passwd" }))).content, /outside/);
  assert.match((await tb.call("read_file", "not json")).content, /not valid JSON/);
  assert.match((await tb.call("nope", "{}")).content, /no tool called/);
});

test("ToolBox: commands that run code ask; no → refused; always → not asked again", async () => {
  const d = repo();
  const asked: string[] = [];
  let answer: PermissionAnswer = "deny";
  const ran: string[] = [];
  const tb = new ToolBox(d, async (r) => { asked.push(r.command); return answer; }, async (c) => { ran.push(c); return { code: 0, output: "", timedOut: false }; });
  assert.equal((await tb.call("run", JSON.stringify({ command: "git status" }))).kind, "run");
  assert.deepEqual(asked, []); // read-only: no question
  assert.equal((await tb.call("run", JSON.stringify({ command: "npm test" }))).kind, "refused");
  assert.deepEqual(ran, ["git status"]);
  answer = "allow-session";
  await tb.call("run", JSON.stringify({ command: "npm test" }));
  await tb.call("run", JSON.stringify({ command: "npm test" }));
  assert.deepEqual(asked, ["npm test", "npm test"]); // asked once more, then remembered
  assert.deepEqual(ran, ["git status", "npm test", "npm test"]);
});

test("shellRunner: commands run in bash, so the model's shell syntax works", async () => {
  const r = await shellRunner("x=$((1+1)); echo \"v=$x\" 2>/dev/null | head -1", tmp(), 10_000);
  assert.equal(r.code, 0);
  assert.match(r.output, /v=2/);
});

// ------------------------------------------------------------------ money guard

test("MoneyGuard: needs approval, then stops at the session and day caps", () => {
  let now = new Date(2026, 11, 6, 12, 0);
  const g = new MoneyGuard({ perSessionUSD: 1, perDayUSD: 1.5 }, new MemoryLedger(), () => now);
  assert.deepEqual(g.check("s1", 0.1), { ok: false, why: "needs-approval", approvedUSD: 0, spentUSD: 0 });
  assert.equal(g.approve("s1", 5), 1); // clamped to the session cap
  assert.deepEqual(g.check("s1", 0.1), { ok: true });
  g.record({ sessionId: "s1", model: "m", inputTokens: 1, outputTokens: 1, costUSD: 0.95 });
  assert.equal(g.check("s1", 0.1).ok, false);
  assert.equal((g.check("s1", 0.1) as { why: string }).why, "session-cap");
  assert.ok(Math.abs(g.approve("s2", 1) - 0.55) < 1e-9); // clamped to what's left today
  g.record({ sessionId: "s2", model: "m", inputTokens: 1, outputTokens: 1, costUSD: 0.5 });
  assert.equal((g.check("s2", 0.1) as { why: string }).why, "day-cap"); // 1.45 + 0.1 > 1.5
  now = new Date(2026, 11, 7, 0, 5); // next local day
  assert.equal(g.spentToday(), 0);
  // The day cap no longer blocks; the session's approval (0.55, 0.5 spent) is what's short now.
  assert.equal((g.check("s2", 0.1) as { why: string }).why, "needs-approval");
});

test("estimateTaskUSD: a range that grows with the kind of work; unknown price → null", () => {
  const p = { inPerM: 1, outPerM: 4 };
  const s = estimateTaskUSD(p, "simple")!;
  const r = estimateTaskUSD(p, "refactor")!;
  assert.ok(s.low < s.high && r.high > s.high);
  assert.equal(estimateTaskUSD(null, "simple"), null);
});

// ------------------------------------------------------------------ the loop

test("runAgent: reads, edits, runs tests, finishes; free model never asks for money", async () => {
  const d = repo();
  const m = new ScriptedModel("free/model", [
    { toolCalls: [call("read_file", { path: "a.ts" })] },
    { toolCalls: [call("edit_file", { path: "a.ts", old_text: "y = 2", new_text: "y = 3" })] },
    { text: "Checking.", toolCalls: [call("run", { command: "npm test" })] },
    { toolCalls: [call("finish", { summary: "y is 3 now; tests pass" })] },
  ]);
  const events: string[] = [];
  const r = await runAgent({
    sessionId: "s", task: "make y 3", model: m, tools: new ToolBox(d, allow, fakeRun()), guard: new MoneyGuard(),
    approve: async () => { throw new Error("should not ask"); }, onEvent: (e) => events.push(e.type),
  });
  assert.equal(r.status, "done");
  assert.equal(r.summary, "y is 3 now; tests pass");
  assert.equal(r.costUSD, 0);
  assert.match(readFileSync(join(d, "a.ts"), "utf8"), /y = 3/);
  // Tool results go back to the model with the matching call id.
  const last = m.seen[3]!;
  assert.deepEqual(last.filter((x) => x.role === "tool").map((x) => (x as { tool_call_id: string }).tool_call_id), ["read_file", "edit_file", "run"]);
  assert.ok(events.includes("text") && events.includes("tool-result"));
});

test("runAgent: a paid model asks before its first call; no approval → no call at all", async () => {
  const d = repo();
  const m = new ScriptedModel("paid/model", [{ toolCalls: [call("finish", { summary: "x" })] }], { inPerM: 1, outPerM: 4 }, true);
  const asks: ApprovalRequest[] = [];
  const r = await runAgent({
    sessionId: "s", task: "t", model: m, tools: new ToolBox(d, allow, fakeRun()), guard: new MoneyGuard(),
    estimate: () => ({ low: 0.01, high: 0.05 }), approve: async (q) => { asks.push(q); return null; },
  });
  assert.equal(r.status, "declined");
  assert.equal(m.calls, 0);
  assert.equal(asks[0]!.kind, "start");
  assert.deepEqual(asks[0]!.estimate, { low: 0.01, high: 0.05 });
});

test("runAgent: approved spend is recorded from the provider's cost; asks again when it runs out", async () => {
  const d = repo();
  const m = new ScriptedModel("paid/model", [
    { toolCalls: [call("list_files", {})], costUSD: 0.04 },
    { toolCalls: [call("list_files", {})], costUSD: 0.04 },
    { toolCalls: [call("finish", { summary: "done" })], costUSD: 0.01 },
  ], { inPerM: 1, outPerM: 4 }, true);
  const guard = new MoneyGuard({ perSessionUSD: 1, perDayUSD: 5 });
  const kinds: string[] = [];
  const r = await runAgent({
    sessionId: "s", task: "t", model: m, tools: new ToolBox(d, allow, fakeRun()), guard,
    approve: async (q) => { kinds.push(q.kind); return q.approvedUSD + 0.06; },
  });
  assert.equal(r.status, "done");
  assert.ok(Math.abs(r.costUSD - 0.09) < 1e-9);
  assert.ok(Math.abs(guard.spentInSession("s") - 0.09) < 1e-9);
  assert.equal(kinds[0], "start");
  assert.ok(kinds.length >= 2 && kinds.slice(1).every((k) => k === "more"));
});

test("runAgent: stops at the daily cap instead of asking", async () => {
  const d = repo();
  const ledger = new MemoryLedger();
  ledger.add({ at: new Date().toISOString(), sessionId: "earlier", model: "m", inputTokens: 0, outputTokens: 0, costUSD: 4.99 });
  const m = new ScriptedModel("paid/model", [{}], { inPerM: 1, outPerM: 4 }, true);
  let asked = false;
  const r = await runAgent({
    sessionId: "s", task: "t", model: m, tools: new ToolBox(d, allow, fakeRun()), guard: new MoneyGuard({ perSessionUSD: 1, perDayUSD: 5 }, ledger),
    approve: async () => { asked = true; return 1; },
  });
  assert.equal(r.status, "cap");
  assert.equal(asked, false);
  assert.equal(m.calls, 0);
});

test("runAgent: two red test runs trigger an escalation checkpoint that switches model", async () => {
  const d = repo();
  const weak = new ScriptedModel("weak", [
    { toolCalls: [call("run", { command: "npm test" }, "t1")] },
    { toolCalls: [call("run", { command: "npm test" }, "t2")] },
    { toolCalls: [call("run", { command: "npm test" }, "t3")] },
  ]);
  const strong = new ScriptedModel("strong", [{ toolCalls: [call("finish", { summary: "fixed" })] }]);
  const seen: CheckpointInput[] = [];
  const r = await runAgent({
    sessionId: "s", task: "fix it", model: weak, tools: new ToolBox(d, allow, fakeRun(1, "1 failing")), guard: new MoneyGuard(),
    approve: async () => null,
    checkpoint: async (c) => { seen.push(c); return c.reason === "escalation" ? { action: "switch", model: strong, reason: "tests failed twice" } : { action: "stay", reason: "stay" }; },
  });
  assert.equal(r.status, "done");
  assert.equal(r.model, "strong");
  assert.equal(weak.calls, 2);
  assert.equal(seen[0]!.reason, "escalation");
  assert.equal(seen[0]!.signals.testFailStreak, 2);
  // The strong model sees the whole conversation so far.
  assert.ok(strong.seen[0]!.some((x) => x.role === "tool" && x.content.includes("1 failing")));
});

test("runAgent: periodic checkpoint every N calls", async () => {
  const d = repo();
  const m = new ScriptedModel("m", [{ toolCalls: [call("list_files", {})] }]);
  const steps: number[] = [];
  const r = await runAgent({
    sessionId: "s", task: "t", model: m, tools: new ToolBox(d, allow, fakeRun()), guard: new MoneyGuard(), approve: async () => null,
    maxSteps: 7, checkpointEvery: 3, checkpoint: async (c) => { steps.push(c.step); return { action: "stay", reason: "" }; },
  });
  assert.equal(r.status, "max-steps");
  assert.deepEqual(steps, [3, 6]);
});

test("trimHistory: drops old tool output first and keeps the latest messages", () => {
  const big = "x".repeat(1000);
  const msgs: AgentMessage[] = [{ role: "system", content: "s" }, ...Array.from({ length: 12 }, (_, i) => ({ role: "tool" as const, tool_call_id: String(i), content: big }))];
  trimHistory(msgs, 5000);
  assert.match(msgs[1]!.content!, /removed/);
  assert.equal(msgs[msgs.length - 1]!.content, big);
});

test("parseCompletion: text, tool calls and cost from an OpenAI-style body", () => {
  const c = parseCompletion({
    choices: [{ message: { content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "read_file", arguments: "{\"path\":\"a\"}" } }] } }],
    usage: { prompt_tokens: 10, completion_tokens: 5, cost: 0.0012 },
  });
  assert.deepEqual(c, { text: "", toolCalls: [{ id: "c1", name: "read_file", arguments: "{\"path\":\"a\"}" }], inputTokens: 10, outputTokens: 5, costUSD: 0.0012 });
  assert.throws(() => parseCompletion({ error: { message: "no credits" } }), /no credits/);
});

// ------------------------------------------------------------------ scratch checkout

test("scratch: the project's node_modules is linked in so tests can run, and only the link is removed", () => {
  const d = repo();
  mkdirSync(join(d, "node_modules", "dep"), { recursive: true });
  writeFileSync(join(d, "node_modules", "dep", "index.js"), "module.exports = 1;\n");
  mkdirSync(join(d, "src", "node_modules")); // one folder down (e.g. web/node_modules) is linked too
  const s = createScratch(d, "nm1", tmp());
  assert.deepEqual(s.links!.sort(), ["node_modules", join("src", "node_modules")]);
  assert.equal(readFileSync(join(s.dir, "node_modules", "dep", "index.js"), "utf8"), "module.exports = 1;\n");
  writeFileSync(join(s.dir, "a.ts"), "export const x = 5;\n");
  // node_modules isn't ignored in this repo, yet it never shows up as the agent's work.
  assert.doesNotMatch(scratchDiff(s), /node_modules/);
  // The file tools can't write through the link.
  assert.throws(() => insideRoot(s.dir, "node_modules/dep/index.js"), /outside/);
  closeScratch(s);
  assert.equal(existsSync(join(d, "node_modules", "dep", "index.js")), true, "project's node_modules must survive");
  assert.doesNotMatch(execFileSync("git", ["show", "--stat", s.branch], { cwd: d, encoding: "utf8" }), /node_modules/);
});

test("scratch: a project that git-ignores node_modules still diffs, stats and closes cleanly", () => {
  const d = repo();
  writeFileSync(join(d, ".gitignore"), "node_modules\n");
  execFileSync("git", ["add", ".gitignore"], { cwd: d });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@localhost", "commit", "-qm", "ignore"], { cwd: d });
  mkdirSync(join(d, "node_modules", "dep"), { recursive: true });
  const s = createScratch(d, "nm2", tmp());
  assert.deepEqual(s.links, ["node_modules"]);
  assert.equal(scratchDiff(s), ""); // no changes, and no "paths are ignored" failure
  writeFileSync(join(s.dir, "a.ts"), "export const x = 7;\n");
  assert.match(scratchDiff(s), /x = 7/);
  closeScratch(s);
  assert.equal(existsSync(join(d, "node_modules", "dep")), true);
});

test("readOpenRouterKey: catches missing, empty, quoted and placeholder keys without echoing them", () => {
  assert.match((readOpenRouterKey({}) as { error: string }).error, /isn't set/);
  assert.match((readOpenRouterKey({ OPENROUTER_API_KEY: "  " }) as { error: string }).error, /is empty/);
  assert.match((readOpenRouterKey({ OPENROUTER_API_KEY: "<your OpenRouter key>" }) as { error: string }).error, /placeholder/);
  assert.deepEqual(readOpenRouterKey({ OPENROUTER_API_KEY: ' "sk-or-v1-abc" ' }), { key: "sk-or-v1-abc" });
});

test("checkOpenRouterKey: a rejected key is reported before any spend is asked for", async () => {
  const seen: string[] = [];
  const fake = (status: number) => (async (url: string, init: RequestInit) => { seen.push(`${url} ${(init.headers as Record<string, string>).authorization}`); return new Response("{}", { status }); }) as unknown as typeof fetch;
  assert.equal(await checkOpenRouterKey("sk-or-v1-good", fake(200)), null);
  const bad = await checkOpenRouterKey("sk-or-v1-bad", fake(401));
  assert.match(bad!, /didn't accept OPENROUTER_API_KEY \(HTTP 401\)/);
  assert.doesNotMatch(bad!, /sk-or/);
  assert.match(seen[0]!, /\/api\/v1\/key Bearer sk-or-v1-good$/);
});

test("scratch: starts from the folder as it is (uncommitted edits and new files), and the diff holds only the agent's work", () => {
  const d = repo();
  writeFileSync(join(d, "a.ts"), "export const x = 2;\nexport const y = 2;\n"); // uncommitted edit
  writeFileSync(join(d, "notes.md"), "mine\n"); // new file
  const s = createScratch(d, "snap1", tmp());
  assert.equal(s.snapshot, true);
  assert.match(readFileSync(join(s.dir, "a.ts"), "utf8"), /x = 2/);
  assert.equal(readFileSync(join(s.dir, "notes.md"), "utf8"), "mine\n");
  assert.equal(scratchDiff(s), "");
  writeFileSync(join(s.dir, "a.ts"), "export const x = 3;\nexport const y = 2;\n");
  const diff = scratchDiff(s);
  assert.match(diff, /-export const x = 2;\n\+export const x = 3;/);
  assert.doesNotMatch(diff, /notes\.md/);
  applyToProject(s); // applies on top of the user's own uncommitted edit
  assert.match(readFileSync(join(d, "a.ts"), "utf8"), /x = 3/);
  closeScratch(s);
});

test("scratch: work happens in a worktree; the project only changes when applied", () => {
  const d = repo();
  const parent = tmp();
  const s = createScratch(d, "t1", parent);
  assert.equal(s.uncommitted, false);
  writeFileSync(join(s.dir, "a.ts"), "export const x = 99;\n");
  writeFileSync(join(s.dir, "new.ts"), "new\n");
  assert.match(readFileSync(join(d, "a.ts"), "utf8"), /x = 1;/); // untouched
  assert.match(scratchDiff(s), /x = 99/);
  const { files } = applyToProject(s);
  assert.deepEqual(files.sort(), ["a.ts", "new.ts"]);
  assert.match(readFileSync(join(d, "a.ts"), "utf8"), /x = 99/);
  closeScratch(s);
  assert.equal(existsSync(s.dir), false);
  // The work is kept on its branch.
  assert.match(execFileSync("git", ["log", "--oneline", s.branch], { cwd: d, encoding: "utf8" }), /agent work/);
  assert.throws(() => createScratch(tmp(), "t2", parent), /not a git repository/);
  assert.throws(() => createScratch(d, "../x", parent), /bad scratch id/);
});
