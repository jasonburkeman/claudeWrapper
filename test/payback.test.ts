import { test } from "node:test";
import assert from "node:assert/strict";
import { routingReport, type PaybackTurn } from "../src/payback.ts";
import { priceTokens } from "../src/costs.ts";
import type { Tier } from "../src/models.ts";

const tok = (input: number, cacheRead: number, cacheWrite: number, output: number) => ({ input, cacheRead, cacheWrite, output });
const turn = (tier: Tier, tokens: ReturnType<typeof tok>, o: Partial<PaybackTurn> = {}): PaybackTurn =>
  ({ at: "2026-12-12T10:00:00Z", tier, tokens, costUSD: priceTokens(tier, tokens), auto: true, ...o });

test("payback: a down switch that runs several cheap turns pays back", () => {
  const r = routingReport([{ turns: [
    turn(2, tok(1_000, 50_000, 0, 2_000)),
    turn(0, tok(1_000, 0, 50_000, 2_000), { switched: true, direction: "down" }), // rebuild on Haiku
    turn(0, tok(1_000, 51_000, 0, 2_000)),
    turn(0, tok(1_000, 52_000, 0, 2_000)),
  ] }]);
  assert.equal(r.down.count, 1);
  assert.equal(r.down.good, 1);
  assert.ok(r.down.netUSD > 0, String(r.down.netUSD));
});

test("payback: a down switch to Sonnet followed by one turn doesn't pay back", () => {
  const r = routingReport([{ turns: [
    turn(2, tok(1_000, 150_000, 0, 500)),
    turn(1, tok(1_000, 0, 150_000, 500), { switched: true, direction: "down" }),
  ] }]);
  assert.equal(r.down.count, 1);
  assert.equal(r.down.good, 0);
  assert.ok(r.down.netUSD < 0);
});

test("payback: up switches report extra spend and whether the work then passed", () => {
  const r = routingReport([{ turns: [
    turn(1, tok(1_000, 10_000, 0, 1_000), { outcome: "fail" }),
    turn(2, tok(1_000, 0, 10_000, 1_000), { switched: true, direction: "up", outcome: "pass" }),
  ] }]);
  assert.equal(r.up.count, 1);
  assert.equal(r.up.good, 1);
  assert.ok(r.up.netUSD > 0);
});

test("payback: switches you made by hand aren't counted as Auto's", () => {
  const r = routingReport([{ turns: [
    turn(2, tok(1_000, 10_000, 0, 1_000)),
    turn(0, tok(1_000, 0, 10_000, 1_000), { switched: true, direction: "down", auto: false }),
  ] }]);
  assert.equal(r.down.count, 0);
});

test("tasks: $ per completed task, split by Auto vs picked, with pass rate", () => {
  const r = routingReport([
    { turns: [
      turn(1, tok(1_000, 0, 0, 1_000), { outcome: "fail" }),
      turn(1, tok(1_000, 0, 0, 1_000), { outcome: "pass" }),
      turn(0, tok(500, 0, 0, 200), { outcome: "pass" }),
      turn(0, tok(500, 0, 0, 200)), // open task: not counted
    ] },
    { turns: [turn(2, tok(1_000, 0, 0, 1_000), { auto: false, outcome: "pass" })] },
  ]);
  assert.equal(r.auto.completed, 2);
  assert.equal(r.auto.judged, 3);
  assert.ok(Math.abs((r.auto.passRate ?? 0) - 2 / 3) < 1e-9);
  assert.ok(r.auto.onOpusUSD > r.auto.spentUSD);
  assert.equal(r.picked.completed, 1);
  assert.equal(r.picked.passRate, 1);
});
