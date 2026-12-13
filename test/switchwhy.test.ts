import { test } from "node:test";
import assert from "node:assert/strict";
import { shortWhy } from "../src/switchwhy.ts";
import { SessionManager } from "../src/manager.ts";
import { mockQuery } from "../src/mock.ts";

test("shortWhy: plain words for each kind of switch", () => {
  assert.equal(shortWhy({ reason: "up: security floor", taskType: "security" }), "security work (always Opus or better)");
  assert.equal(shortWhy({ reason: "up: hard-debug", taskType: "hard-debug" }), "hard debugging");
  assert.equal(shortWhy({ reason: "up: escalation signal", taskType: "ordinary", pushback: true }), "you said it was wrong");
  assert.equal(shortWhy({ reason: "up: escalation signal", taskType: "ordinary" }), "the last answer struggled");
  assert.equal(shortWhy({ reason: "checkpoint: tests failed 2 times in a row" }), "tests kept failing");
  assert.equal(shortWhy({ reason: "down: simple, saves ~$0.0123 over 3 turns", taskType: "simple" }), "simple work, saves ~$0.01");
  assert.equal(shortWhy({ reason: "down: simple, saves ~$0.0042 over 3 turns", taskType: "simple" }), "simple work, saves ~$0.0042");
  assert.equal(shortWhy({ reason: "pinned to Opus 5.5" }), "you picked it");
  assert.equal(shortWhy({ reason: "up: refactor; capped at Sonnet 5.5 by project policy", taskType: "refactor" }), "the project's highest model");
});

test("a switch between messages leaves a switch note with from, to, effort and a short why", async () => {
  const m = new SessionManager(mockQuery({ delayMs: 0 }), null, { sideClassifier: null });
  const p = m.createProject("app", "");
  const s = m.createSession(p.id);
  await m.send(s.id, "add a helper that pads numbers to two digits");
  const t1 = m.session(s.id).router.tier;
  await m.send(s.id, "now rotate the JWT signing keys and fix the auth token check");
  const s2 = m.session(s.id);
  const note = s2.messages.find((x) => x.switch);
  assert.ok(note, "switch note present");
  assert.equal(note!.switch!.from, t1);
  assert.ok(note!.switch!.to > t1);
  assert.equal(note!.switch!.by, "auto");
  assert.match(note!.switch!.why, /security work/);
  assert.ok(note!.switch!.toEffort);
  assert.match(s2.turns[1]!.why ?? "", /security work/);
  // The reply carries model and effort.
  const reply = s2.messages.filter((x) => x.role === "assistant").at(-1)!;
  assert.equal(reply.tier, note!.switch!.to);
  assert.ok(reply.effort);
  await m.closeAll();
});

test("manual switch records who moved it", async () => {
  const m = new SessionManager(mockQuery({ delayMs: 0 }), null, { sideClassifier: null });
  const s = m.createSession(m.createProject("app", "").id);
  await m.send(s.id, "add a helper that pads numbers to two digits");
  const from = m.session(s.id).router.tier;
  const to = from === 3 ? 2 : 3;
  await m.forceSwitch(s.id, to as 2 | 3, "full");
  const note = m.session(s.id).messages.at(-1)!;
  assert.deepEqual(note.switch, { from, to, by: "you", why: "you switched it" });
  await m.closeAll();
});
