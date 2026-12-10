import { test } from "node:test";
import assert from "node:assert/strict";
import { classify } from "../src/classify.ts";
import { coldLoadCost, DEFAULT_CONFIG, handoffCost, route, warmTurnCost, type SessionState } from "../src/router.ts";

const base = (o: Partial<SessionState> = {}): SessionState => ({
  tier: 1, effort: "medium", floor: null, floorOverride: false, pinned: null,
  contextTokens: 0, turnsSinceSwitch: Infinity, atBoundary: true, escalationSignal: false, ...o,
});

test("classifier: security and schema set a permanent Opus floor", () => {
  for (const p of ["rotate the JWT secret", "add an ALTER TABLE migration", "fix the IAM policy", "backfill prod data"]) {
    const c = classify(p);
    assert.equal(c.tier, 2, p);
    assert.equal(c.sessionFloor, 2, p);
  }
});

test("classifier: unknown prompts go to Sonnet, never Haiku", () => {
  const c = classify("make the header blue and move it left");
  assert.equal(c.tier, 1);
  assert.equal(c.effort, "medium");
});

test("classifier: simple and chitchat go to Haiku low", () => {
  assert.equal(classify("rename foo to bar").tier, 0);
  assert.equal(classify("thanks!").taskType, "chitchat");
});

test("floor: a simple prompt inside a security session never drops below Opus", () => {
  const d = route(base({ tier: 2, floor: 2, contextTokens: 50_000 }), classify("rename this variable"));
  assert.equal(d.tier, 2);
  assert.equal(d.switched, false);
});

test("floor: override lets the session go down", () => {
  const d = route(base({ tier: 2, floor: 2, floorOverride: true, contextTokens: 2_000 }), classify("rename this variable"));
  assert.equal(d.tier, 0);
  assert.equal(d.direction, "down");
});

test("floor: a pin below the floor is ignored", () => {
  const d = route(base({ tier: 2, floor: 2, pinned: 0 }), classify("rename x"));
  assert.equal(d.tier, 2);
  assert.match(d.reason, /ignored/);
});

test("up: security prompt switches up immediately even mid-task", () => {
  const d = route(base({ tier: 0, atBoundary: false, turnsSinceSwitch: 0 }), classify("check this for SQL injection"));
  assert.equal(d.tier, 2);
  assert.equal(d.direction, "up");
  assert.equal(d.handoff, "full");
});

test("up: low-confidence up raises effort instead of switching", () => {
  const d = route(base({ tier: 1 }), classify("compare"));
  assert.equal(d.switched, false);
  assert.equal(d.effort, "xhigh");
});

test("up: escalation signal forces the switch", () => {
  const d = route(base({ tier: 1, escalationSignal: true }), classify("compare"));
  assert.equal(d.tier, 2);
});

test("down: held within K turns of the last switch (anti-thrash)", () => {
  const d = route(base({ tier: 2, turnsSinceSwitch: 1 }), classify("rename x"));
  assert.equal(d.switched, false);
  assert.match(d.reason, /last switch was 2 turn/);
});

test("down: held when not at a natural boundary", () => {
  const d = route(base({ tier: 2, atBoundary: false }), classify("rename x"));
  assert.equal(d.switched, false);
  assert.match(d.reason, /boundary/);
});

test("down: Opus→Haiku on a very long session uses a summary handoff", () => {
  const d = route(base({ tier: 2, contextTokens: 150_000 }), classify("rename x"));
  assert.equal(d.tier, 0);
  assert.equal(d.handoff, "summary");
  assert.ok(d.expectedSaving > d.rebuildCost * 1.5);
});

test("down: short session goes down with full history", () => {
  const d = route(base({ tier: 2, contextTokens: 3_000 }), classify("rename x"));
  assert.equal(d.tier, 0);
  assert.equal(d.handoff, "full");
});

test("down: held when saving does not beat rebuild × (1 + margin)", () => {
  // Opus → Sonnet for one chitchat-sized turn on a big warm context isn't worth it.
  const cfg = { ...DEFAULT_CONFIG, expectedTurns: { ...DEFAULT_CONFIG.expectedTurns, ordinary: 1 } };
  const d = route(base({ tier: 2, contextTokens: 150_000 }), classify("make the header blue"), cfg);
  assert.equal(d.switched, false);
  assert.match(d.reason, /held: saving/);
});

test("pin wins when no floor applies", () => {
  const d = route(base({ tier: 1, pinned: 3 }), classify("rename x"));
  assert.equal(d.tier, 3);
});

test("cost model matches the design doc worked example (100K ctx)", () => {
  // Stay on warm Opus: ≈ $0.02 input
  assert.ok(Math.abs(warmTurnCost(2, 100_000, 0) - 0.02) < 1e-9);
  // Cold Sonnet: ≈ $0.25
  assert.ok(Math.abs(coldLoadCost(1, 100_000) - 0.25) < 1e-9);
  // At 100K, Haiku is still on its cheap rate: full history (~$0.0125) beats a summary.
  assert.equal(handoffCost(0, 100_000, DEFAULT_CONFIG, true).mode, "full");
  // Above 100K Haiku's long-context rate applies and a summary wins.
  assert.equal(handoffCost(0, 150_000, DEFAULT_CONFIG, true).mode, "summary");
  // To Sonnet, a summary is far cheaper than the ~$0.25 full reload.
  const h = handoffCost(1, 100_000, DEFAULT_CONFIG, true);
  assert.equal(h.mode, "summary");
  assert.ok(h.cost < 0.05);
});

test("classifier: security phrased without the old keywords still sets the Opus floor (model eval finding)", () => {
  for (const p of [
    // The two eval security tasks, verbatim openings.
    "The PC sync uses a Cloudflare Access service token. It should only be accepted for POST /api/outside/sync, but right now authorize() lets it through on every route.",
    "Someone reported that the dashboard's file viewer can read files outside a project's folder. Fix it.",
    "check the bearer token before forwarding",
    "users can reach files outside the project root",
    "fix the path traversal in /api/files",
    "unauthorized users can open other sessions",
    "add authentication to the sync route",
    "drop privileges before running git",
    "the GitHub token shows up in the clone URL",
  ]) {
    const c = classify(p, {});
    assert.equal(c.taskType, "security", p);
    assert.equal(c.tier, 2, p);
    assert.equal(c.sessionFloor, 2, p);
  }
});

test("classifier: the new security words don't catch ordinary or model-cost talk", () => {
  for (const p of [
    "how many tokens did that turn use",
    "make the header blue and move it left",
    "find the memory leak in the watcher",
    "list the projects outside of work hours",
    "rename foo to bar",
  ]) {
    assert.notEqual(classify(p, {}).taskType, "security", p);
  }
});

test("router: a security prompt routes to Opus from Haiku or Sonnet, and stays there", () => {
  const c = classify("someone can read files outside a project's folder through the file viewer", {});
  for (const tier of [0, 1] as const) {
    const d = route(base({ tier }), c);
    assert.equal(d.tier, 2);
    assert.equal(d.direction, "up");
  }
  const later = route(base({ tier: 2, floor: 2, turnsSinceSwitch: 10 }), classify("rename this variable", {}));
  assert.equal(later.tier, 2);
});
