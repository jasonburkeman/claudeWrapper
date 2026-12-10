import { test } from "node:test";
import assert from "node:assert/strict";
import type { Options, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { haikuClassifier, parseVerdict, smartClassify, type SideClassifier, type SideVerdict } from "../src/smart.ts";
import { addEvent, applyLearning, bias, learnedConfig, type Learned } from "../src/learn.ts";
import { DEFAULT_CONFIG } from "../src/router.ts";
import { SessionManager } from "../src/manager.ts";
import { mockQuery, mockSettings } from "../src/mock.ts";
import type { QueryFn } from "../src/session.ts";

mockSettings.delayMs = 0;

const verdict = (v: Partial<SideVerdict>): SideClassifier => async () => ({ taskType: "ordinary", tier: 1, effort: "medium", confidence: 0.8, why: "", costUSD: 0.0002, ...v });

test("parseVerdict: accepts one JSON line, rejects junk and max effort", () => {
  assert.deepEqual(parseVerdict('{"taskType":"simple","tier":0,"effort":"low","confidence":0.9,"why":"rename"}'), { taskType: "simple", tier: 0, effort: "low", confidence: 0.9, why: "rename" });
  assert.equal(parseVerdict("I think Sonnet"), null);
  assert.equal(parseVerdict('{"taskType":"simple","tier":7,"effort":"low","confidence":0.9}'), null);
  assert.equal(parseVerdict('{"taskType":"simple","tier":0,"effort":"max","confidence":0.9}'), null);
});

test("smartClassify: rules it trusts skip Haiku; unsure rules ask Haiku", async () => {
  let calls = 0;
  const side: SideClassifier = async (...a) => { calls++; return verdict({ taskType: "simple", tier: 0, effort: "low", confidence: 0.9 })(...a); };
  const thanks = await smartClassify("thanks!", [], side);
  assert.equal(thanks.by, "rules");
  const sec = await smartClassify("rotate the jwt secrets", [], side);
  assert.equal(sec.by, "rules");
  assert.equal(calls, 0);
  const vague = await smartClassify("can you make the header blue", [], side);
  assert.equal(vague.by, "haiku");
  assert.equal(vague.tier, 0);
  assert.equal(vague.costUSD, 0.0002);
  assert.equal(calls, 1);
});

test("smartClassify: Haiku can't remove a floor the rules found, but can add one", async () => {
  // The rules see a plain refactor (no floor); Haiku spots the login work and adds the Opus floor.
  const lowered = await smartClassify("refactor the login page styles", [], verdict({ taskType: "security", tier: 1, confidence: 0.9 }));
  assert.equal(lowered.sessionFloor, 2);
  assert.equal(lowered.tier, 2);
  const failed = await smartClassify("make the header blue", [], async () => null);
  assert.equal(failed.by, "rules");
  assert.equal(failed.tier, 1);
});

test("haikuClassifier: one Haiku turn, no tools, nothing saved; bad replies fall back", async () => {
  const seen: Options[] = [];
  const fake = (reply: string): QueryFn => ({ prompt, options }) => {
    seen.push(options ?? {});
    async function* gen() {
      for await (const _m of prompt as AsyncIterable<SDKUserMessage>) {
        yield { type: "result", subtype: "success", is_error: false, result: reply, session_id: "c", total_cost_usd: 0.0001, modelUsage: {} };
        return;
      }
    }
    return gen() as never;
  };
  const v = await haikuClassifier(fake('{"taskType":"refactor","tier":2,"effort":"high","confidence":0.85,"why":"many files"}'))("split app.js into modules", ["earlier"]);
  assert.equal(v?.tier, 2);
  assert.equal(v?.costUSD, 0.0001);
  assert.equal(seen[0]!.model, "claude-haiku-5-5");
  assert.deepEqual(seen[0]!.tools, []);
  assert.equal(seen[0]!.persistSession, false);
  assert.equal(await haikuClassifier(fake("not json"))("x", []), null);
  const throws: QueryFn = () => { throw new Error("offline"); };
  assert.equal(await haikuClassifier(throws)("x", []), null);
});

test("learning: two net corrections in one direction shift that task type by one tier", async () => {
  let l: Learned | undefined;
  const e = (auto: 0 | 1 | 2 | 3, chosen: 0 | 1 | 2 | 3) => ({ at: "", taskType: "ordinary" as const, auto, chosen, kind: "switch" as const });
  l = addEvent(l, e(1, 2));
  assert.equal(bias(l, "ordinary").delta, 0);
  l = addEvent(l, e(1, 2));
  assert.equal(bias(l, "ordinary").delta, 1);
  const c = await smartClassify("make the header blue", [], null);
  const up = applyLearning(c, l);
  assert.equal(up.tier, 2);
  assert.ok(up.confidence >= 0.8);
  assert.match(up.learned ?? "", /learned/);
  assert.equal(bias(l, "simple").delta, 0, "other task types are untouched");
  // Going down never breaks a floor.
  const down = addEvent(addEvent(undefined, { ...e(2, 0), taskType: "security" }), { ...e(2, 0), taskType: "security" });
  const sec = applyLearning(await smartClassify("rotate the jwt secrets", [], null), down);
  assert.equal(sec.tier, 2);
});

test("learnedConfig: output size and task length come from real turns", () => {
  const t = (taskType: "refactor" | "simple", output: number) => ({ taskType, ok: true, tokens: { output } });
  const sessions = [
    [t("refactor", 500), t("refactor", 700), t("simple", 100)],
    [t("refactor", 600), t("refactor", 600), t("simple", 100)],
    [t("refactor", 600), t("refactor", 600)],
  ];
  const cfg = learnedConfig(DEFAULT_CONFIG, sessions);
  assert.equal(cfg.outputTokensPerTurn, 600);
  assert.equal(cfg.expectedTurns.refactor, 2);
  assert.equal(cfg.expectedTurns.simple, DEFAULT_CONFIG.expectedTurns.simple, "two runs isn't enough to learn from");
  assert.equal(DEFAULT_CONFIG.expectedTurns.refactor, 8, "the default is not changed");
});

test("manager: Haiku's pick and cost show on the turn; manual switches teach Auto", async () => {
  const m = new SessionManager(mockQuery(), null, { sideClassifier: verdict({ taskType: "ordinary", tier: 1, confidence: 0.8, why: "plain edit" }) });
  const p = m.createProject("app", "");
  const s = m.createSession(p.id);
  const t1 = await m.send(s.id, "make the header blue");
  assert.equal(t1.classifiedBy, "haiku");
  assert.equal(t1.taskType, "ordinary");
  assert.equal(t1.auto, true);
  assert.ok(t1.costUSD >= 0.0002);
  assert.match(m.session(s.id).lastReason, /Haiku check: plain edit/);

  await m.forceSwitch(s.id, 2, "full");
  const s2 = m.createSession(p.id);
  await m.send(s2.id, "make the footer blue");
  m.pin(s2.id, 2);
  assert.equal(m.learning(p.id).corrections, 2);
  assert.match(m.learning(p.id).adjustments[0] ?? "", /ordinary: one model higher/);

  const s3 = m.createSession(p.id);
  const t3 = await m.send(s3.id, "make the nav blue");
  assert.equal(t3.tier, 2, "Auto now starts this kind of work on Opus");
  assert.match(t3.reason, /learned/);

  m.resetLearning(p.id);
  assert.equal(m.learning(p.id).corrections, 0);
});

test("manager: 'that's wrong' after an Auto turn counts as a correction; Smart Auto off skips Haiku", async () => {
  let calls = 0;
  const m = new SessionManager(mockQuery(), null, { sideClassifier: async (...a) => { calls++; return verdict({})(...a); } });
  const p = m.createProject("app", "");
  const s = m.createSession(p.id);
  await m.send(s.id, "make the header blue");
  await m.send(s.id, "that's wrong, the header is still red");
  assert.equal(m.learning(p.id).corrections, 1);
  m.updateProject(p.id, { policy: { smartAuto: false } });
  const before = calls;
  await m.send(s.id, "make it green then");
  assert.equal(calls, before);
});
