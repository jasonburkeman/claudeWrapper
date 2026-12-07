import { test } from "node:test";
import assert from "node:assert/strict";
import { addOutcome, describeOutcomes, outcomeShift, stats, type Outcomes } from "../src/outcomes.ts";
import { SessionManager } from "../src/manager.ts";
import { mockQuery, mockSettings } from "../src/mock.ts";
import type { Tier } from "../src/models.ts";
import type { TaskType } from "../src/classify.ts";

mockSettings.delayMs = 0;

function hist(...runs: [TaskType, Tier, boolean, number][]): Outcomes {
  let o: Outcomes | undefined;
  for (const [taskType, tier, passed, n] of runs) for (let i = 0; i < n; i++) o = addOutcome(o, { at: "x", taskType, tier, passed });
  return o!;
}

test("no history, no change; a passing streak tries one cheaper model", () => {
  assert.equal(outcomeShift(undefined, "ordinary", 1, null, false).tier, 1);
  const s = outcomeShift(hist(["refactor", 2, true, 5]), "refactor", 2, null, false);
  assert.equal(s.tier, 1);
  assert.equal(s.trying, true);
  assert.match(s.note!, /trying Sonnet/);
  assert.equal(outcomeShift(hist(["refactor", 2, true, 4]), "refactor", 2, null, false).tier, 2, "4 in a row isn't enough");
});

test("a cheaper model that keeps passing is used, and the search goes further down", () => {
  const o = hist(["refactor", 1, true, 4], ["refactor", 0, true, 3]);
  const s = outcomeShift(o, "refactor", 2, null, false);
  assert.equal(s.tier, 0);
  assert.equal(s.trying, false);
  assert.match(s.note!, /Haiku 5\.5 passed 3 of 3/);
});

test("a cheaper model that failed twice is not tried again; recent results matter", () => {
  assert.equal(outcomeShift(hist(["refactor", 2, true, 8], ["refactor", 1, false, 2]), "refactor", 2, null, false).tier, 2);
  // Back to passing on the cheaper model later: trusted again, and its own streak tries Haiku.
  const back = outcomeShift(hist(["refactor", 1, false, 2], ["refactor", 1, true, 8]), "refactor", 2, null, false);
  assert.equal(back.tier, 0);
  assert.equal(back.trying, true);
  assert.deepEqual(stats(hist(["refactor", 1, false, 2], ["refactor", 1, true, 3]), "refactor", 1), { n: 5, passed: 3, failed: 2, streak: 3 });
});

test("never for security/schema, never below a floor, never against your corrections", () => {
  const o = hist(["security", 1, true, 10], ["ordinary", 0, true, 10], ["ordinary", 1, true, 10]);
  assert.equal(outcomeShift(o, "security", 2, 2, false).tier, 2);
  assert.equal(outcomeShift(o, "ordinary", 2, 1, false).tier, 1, "stops at the floor");
  assert.equal(outcomeShift(o, "ordinary", 2, null, true).tier, 2, "your corrections say go up");
  assert.deepEqual(describeOutcomes(hist(["ordinary", 0, true, 2], ["ordinary", 0, false, 1])), ["ordinary on Haiku 5.5: 2/3 passed"]);
});

test("manager: records outcomes on the next message, then Auto uses the cheaper model; pins are left alone", async () => {
  const m = new SessionManager(mockQuery(), null, { validatePaths: false, sideClassifier: null });
  const p = m.createProject("app", "/tmp/app");
  const task = "add a loading spinner to the settings page and wire it to the save call"; // ordinary → Sonnet
  const s = m.createSession(p.id);
  await m.send(s.id, task);
  assert.equal(m.session(s.id).turns[0]!.tier, 1);
  await m.send(s.id, "that's wrong, still failing");
  assert.deepEqual(m.project(p.id).outcomes!.events.map((e) => [e.tier, e.passed]), [[1, false]], "pushback = fail");

  // Haiku has been passing this kind of work here.
  (m.project(p.id) as any).outcomes = hist(["ordinary", 0, true, 4]);
  const s2 = m.createSession(p.id);
  const t = await m.send(s2.id, task);
  assert.equal(t.tier, 0);
  assert.match(t.reason, /Haiku 5\.5 passed 4 of 4 recent ordinary turns/);
  await m.send(s2.id, "great, thanks");
  assert.equal(m.session(s2.id).turns[0]!.outcome, "pass");

  const s3 = m.createSession(p.id, { pin: 2 });
  assert.equal((await m.send(s3.id, task)).tier, 2, "pinned: untouched");

  assert.ok(m.learning(p.id).results.some((r) => r.startsWith("ordinary on Haiku")));
  m.resetLearning(p.id);
  assert.equal(m.learning(p.id).outcomes, 0);
});
