import { test } from "node:test";
import type { SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { SessionManager } from "../src/manager.ts";
import type { QueryFn } from "../src/session.ts";
import assert from "node:assert/strict";
import { loopCheckpoint, planStart, type StartContext } from "../src/agent/auto.ts";
import type { CheckpointInput, Signals } from "../src/agent/loop.ts";
import { ScriptedModel } from "../src/agent/model.ts";
import { TestWatch } from "../src/agent/turnwatch.ts";
import type { SideClassifier } from "../src/smart.ts";

const base: StartContext = { maxTier: 3, claudePaid: false, side: null };
const sig = (s: Partial<Signals> = {}): Signals => ({ testFailStreak: 0, repeatedError: 0, refused: 0, testsGreen: false, ...s });
const cp = (reason: CheckpointInput["reason"], model = new ScriptedModel("cheap/model", [{}], { inPerM: 0.2, outPerM: 0.8 }, true), s: Partial<Signals> = {}): CheckpointInput =>
  ({ reason, step: 6, model, signals: sig(s), contextTokens: 10_000 });

test("start check: always asks Haiku at task start, even when the rules are sure; floors survive", async () => {
  let asked = 0;
  const side: SideClassifier = async () => { asked++; return { taskType: "simple", tier: 0, effort: "low", confidence: 0.9, why: "tiny rename", costUSD: 0 }; };
  const p = await planStart("fix the jwt auth check in login.ts", { ...base, side });
  assert.equal(asked, 1);
  assert.equal(p.floor, 2);
  assert.ok(p.claude.tier >= 2, "security floor kept even though Haiku said simple");
  assert.match(p.line, /stays on Opus 5\.5 or above/);
  assert.match(p.line, /No extra cost/);
});

test("start check: on Max, Claude is proposed even when a rated paid model exists", async () => {
  const candidates = [{ id: "x/cheap", label: "Cheap", price: { inPerM: 0.1, outPerM: 0.4 }, supportsTools: true }];
  const ratings = { "x/cheap": { ordinary: 1 as const } };
  const p = await planStart("add a helper that pads numbers", { ...base, candidates, ratings });
  assert.equal(p.proposal.kind, "claude");
});

test("start check: a rated paid model is proposed only when Claude is unavailable or dearer, and never when unrated", async () => {
  const candidates = [
    { id: "x/cheap", label: "Cheap", price: { inPerM: 0.1, outPerM: 0.4 }, supportsTools: true },
    { id: "x/unrated", label: "Unrated", price: { inPerM: 0.01, outPerM: 0.01 }, supportsTools: true },
  ];
  const ratings = { "x/cheap": { ordinary: 1 as const } };
  const p = await planStart("add a helper that pads numbers", { ...base, claudeUnavailable: true, candidates, ratings });
  assert.equal(p.proposal.kind, "paid-model");
  assert.equal((p.proposal as { id: string }).id, "x/cheap");
  assert.match(p.line, /needs your OK/);
  // Rated too low for the floor: not proposed for security work.
  const s = await planStart("fix the jwt auth check", { ...base, claudeUnavailable: true, candidates, ratings: { "x/cheap": { security: 1 as const } } });
  assert.equal(s.proposal.kind, "claude");
});

test("start check: project cap applies, but a security floor can exceed it", async () => {
  const p = await planStart("refactor the logging across all files", { ...base, maxTier: 1 });
  assert.equal(p.claude.tier, 1);
  assert.match(p.line, /capped at Sonnet/);
  const s = await planStart("fix the oauth token refresh", { ...base, maxTier: 1 });
  assert.equal(s.claude.tier, 2);
});

test("loop checkpoint: two red test runs hand off to Claude above the model's rating", async () => {
  const plan = await planStart("add a helper that pads numbers", base);
  const check = loopCheckpoint({ plan, maxTier: 3, userPicked: true });
  const d = await check(cp("escalation", undefined, { testFailStreak: 2 }));
  assert.equal(d.action, "handoff");
  assert.ok((d as { tier: number }).tier >= 1);
  assert.match(d.reason, /tests failed 2 times/);
});

test("loop checkpoint: respects the project cap; can't go up past it", async () => {
  const plan = await planStart("add a helper that pads numbers", { ...base, maxTier: 0 });
  const check = loopCheckpoint({ plan, maxTier: 0, userPicked: true });
  const d = await check(cp("escalation", undefined, { testFailStreak: 2 }));
  assert.equal(d.action, "stay");
});

test("loop checkpoint: periodic checks leave a model you picked; boundaries never move up", async () => {
  const plan = await planStart("refactor the logging across all files", base);
  const check = loopCheckpoint({ plan, maxTier: 3, userPicked: true });
  assert.equal((await check(cp("periodic"))).action, "stay");
  assert.equal((await check(cp("boundary"))).action, "stay");
});

test("loop checkpoint: at a boundary, moves down to a cheaper rated model only if hysteresis allows", async () => {
  const plan = await planStart("rename foo to bar", base); // simple → Haiku tier
  const dear = new ScriptedModel("x/dear", [{}], { inPerM: 2, outPerM: 8 }, true);
  const cheap = new ScriptedModel("x/cheap", [{}], { inPerM: 0.1, outPerM: 0.4 }, true);
  const ratings = { "x/dear": { simple: 1 as const }, "x/cheap": { simple: 0 as const } };
  const check = loopCheckpoint({ plan, maxTier: 3, userPicked: false, ratings, candidates: [{ model: cheap }] });
  const d = await check({ ...cp("boundary", dear), contextTokens: 2_000 });
  // route() decides; either way it never moves to an unrated or more expensive model.
  if (d.action === "switch") assert.equal(d.model.id, "x/cheap");
  else assert.equal(d.action, "stay");
});

test("TestWatch: counts failing test runs in a row from Claude's Bash calls", () => {
  const w = new TestWatch();
  w.onToolUse("a", "Bash", { command: "npm test" });
  w.onToolUse("b", "Read", { file_path: "x" });
  w.onToolUse("c", "Bash", { command: "cd app && npx vitest run" });
  w.onToolUse("d", "Bash", { command: "ls" });
  assert.equal(w.onToolResult("a", true), "fail");
  assert.equal(w.onToolResult("b", true), null);
  assert.equal(w.onToolResult("d", true), null);
  assert.equal(w.onToolResult("c", true), "fail");
  assert.equal(w.streak, 2);
  w.onToolUse("e", "Bash", { command: "npm run test" });
  assert.equal(w.onToolResult("e", false), "pass");
  assert.equal(w.streak, 0);
});

// ------------------------------------------------------------------ Claude sessions (manager)


/** A Claude turn that runs `npm test` twice, both failing, then answers. Records setModel calls. */
function redTests(models: string[]): QueryFn {
  return ({ prompt }) => {
    async function* gen() {
      for await (const _ of prompt as AsyncIterable<SDKUserMessage>) {
        for (const id of ["t1", "t2"]) {
          yield { type: "assistant", parent_tool_use_id: null, session_id: "s1", message: { content: [{ type: "tool_use", id, name: "Bash", input: { command: "npm test" } }], usage: { input_tokens: 1, output_tokens: 1 } } };
          yield { type: "user", parent_tool_use_id: null, session_id: "s1", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, is_error: true, content: "1 failing" }] } };
          await new Promise((r) => setTimeout(r, 5));
        }
        yield { type: "assistant", parent_tool_use_id: null, session_id: "s1", message: { content: [{ type: "text", text: "fixed" }], usage: { input_tokens: 1, output_tokens: 1 } } };
        yield { type: "result", subtype: "success", is_error: false, result: "fixed", session_id: "s1", total_cost_usd: 0.001, modelUsage: {} };
      }
    }
    return Object.assign(gen(), { interrupt: async () => {}, setModel: async (m?: string) => { models.push(m ?? ""); }, applyFlagSettings: async () => {} }) as never;
  };
}

test("Claude session: start check line on the first turn; two red test runs move the rest of the turn up", async () => {
  const models: string[] = [];
  const m = new SessionManager(redTests(models), null, { sideClassifier: null });
  const p = m.createProject("app", "");
  const s = m.createSession(p.id);
  const rec = await m.send(s.id, "add a helper that pads numbers to two digits");
  const sys = m.session(s.id).messages.filter((x) => x.role === "system").map((x) => x.text);
  assert.match(sys[0]!, /^Start check: Sonnet 5\.5 · medium/);
  assert.match(sys[0]!, /No extra cost/);
  assert.deepEqual(models, ["claude-opus-5-5"]);
  assert.ok(sys.some((t) => /Checkpoint: tests failed 2 times in a row\. Moved the rest of this turn up to Opus 5\.5/.test(t)));
  assert.equal(rec.tier, 2);
  // The reply shows the model that finished it, and the note says why in a few words.
  const msgs = m.session(s.id).messages;
  assert.equal(msgs.filter((x) => x.role === "assistant").at(-1)!.tier, 2);
  assert.deepEqual(msgs.find((x) => x.switch)?.switch, { from: 1, to: 2, fromEffort: "medium", toEffort: "medium", by: "check", why: "tests kept failing" });
  assert.equal(rec.why, "tests kept failing");
  await m.closeAll();
});

test("Claude session: on an API key the mid-turn checkpoint only suggests, and a pin is left alone", async () => {
  const models: string[] = [];
  const m = new SessionManager(redTests(models), null, { sideClassifier: null, claudePaid: () => true });
  const p = m.createProject("app", "");
  const s = m.createSession(p.id);
  await m.send(s.id, "add a helper that pads numbers to two digits");
  assert.deepEqual(models, []);
  assert.ok(m.session(s.id).messages.some((x) => /billed to an API key, so it stays on Sonnet/.test(x.text)));
  await m.closeAll();

  const pinned: string[] = [];
  const m2 = new SessionManager(redTests(pinned), null, { sideClassifier: null });
  const s2 = m2.createSession(m2.createProject("app", "").id, { pin: 0 });
  await m2.send(s2.id, "add a helper");
  assert.deepEqual(pinned, []);
  await m2.closeAll();
});
