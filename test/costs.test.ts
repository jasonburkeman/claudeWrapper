import { test } from "node:test";
import assert from "node:assert/strict";
import { costReport, localDay, priceTokens, turnSavings, type CostTurn } from "../src/costs.ts";
import { SessionManager } from "../src/manager.ts";
import { mockQuery, mockSettings } from "../src/mock.ts";

mockSettings.delayMs = 0;

const tok = (input: number, output: number, cacheRead = 0, cacheWrite = 0) => ({ input, output, cacheRead, cacheWrite });
const NOW = Date.parse("2026-12-07T15:00:00Z");

test("a Haiku turn saves the difference to Fable on the same tokens", () => {
  const t: CostTurn = { at: "2026-12-07T10:00:00Z", tier: 0, tokens: tok(10_000, 1_000), costUSD: 0.0015 };
  const sv = turnSavings(t)!;
  // Fable: 10K * $8/M + 1K * $40/M = 0.08 + 0.04; Haiku: 10K * $0.1/M + 1K * $0.5/M = 0.0015
  assert.ok(Math.abs(sv.topUSD - 0.12) < 1e-9);
  assert.ok(Math.abs(sv.savedUSD - (0.12 - 0.0015)) < 1e-9);
});

test("a Fable turn saves nothing; the Haiku check counts against savings", () => {
  const t: CostTurn = { at: "2026-12-07T10:00:00Z", tier: 3, tokens: tok(1_000, 100, 5_000, 2_000), costUSD: 0.05, classifierCostUSD: 0.001 };
  const sv = turnSavings(t)!;
  assert.ok(Math.abs(sv.savedUSD + 0.001) < 1e-9);
  assert.equal(sv.topUSD, priceTokens(3, t.tokens));
});

test("other models compare what OpenRouter charged; agent turns without tokens are left out", () => {
  assert.ok(Math.abs(turnSavings({ at: "x", tier: 1, tokens: tok(10_000, 1_000), costUSD: 0.002, externalModel: "deepseek/x" })!.savedUSD - (0.12 - 0.002)) < 1e-9);
  assert.equal(turnSavings({ at: "x", tier: 1, tokens: tok(0, 0), costUSD: 0.3, externalModel: "openai/y" }), null);
});

test("report groups by project, model, kind and local day, with empty days kept", () => {
  const r = costReport([
    { projectId: "a", turns: [
      { at: "2026-12-07T14:00:00Z", tier: 0, tokens: tok(10_000, 1_000), costUSD: 0.0015, taskType: "simple" },
      { at: "2026-12-05T14:00:00Z", tier: 2, tokens: tok(10_000, 1_000), costUSD: 0.06, taskType: "security" },
    ] },
    { projectId: "b", turns: [{ at: "2026-12-07T02:00:00Z", tier: 1, tokens: tok(0, 0), costUSD: 0.2, externalModel: "openai/y" }] },
  ], { tzOffsetMin: 300, days: 7, now: NOW }); // UTC-5
  assert.equal(r.byDay.length, 7);
  assert.equal(r.byDay[6]!.day, "2026-12-07");
  // 02:00Z on the 7th is the evening of the 6th in UTC-5.
  assert.equal(r.byDay.find((d) => d.day === "2026-12-06")!.spentUSD, 0.2);
  assert.equal(r.byDay.find((d) => d.day === "2026-12-04")!.turns, 0);
  assert.ok(Math.abs(r.totals.todayUSD - 0.0015) < 1e-9);
  assert.equal(r.totals.turns, 3);
  assert.equal(r.totals.turnsWithoutTokens, 1);
  assert.equal(r.byProject.b!.savedUSD, 0, "no tokens, no savings claimed");
  assert.equal(r.byModel["Haiku 5.5"]!.turns, 1);
  assert.equal(r.byModel["openai/y"]!.spentUSD, 0.2);
  assert.equal(r.byTaskType.security!.turns, 1);
  assert.equal(r.topModel, "Fable 5.2");
  assert.equal(localDay("2026-12-07T02:00:00Z", 300), "2026-12-06");
});

test("manager.costs reports real turns and whether Claude is billed", async () => {
  const m = new SessionManager(mockQuery(), null, { validatePaths: false, claudePaid: () => true });
  const p = m.createProject("app", "/tmp/app");
  const s = m.createSession(p.id);
  await m.send(s.id, "rename the button");
  const c = m.costs(0, 30);
  assert.equal(c.claudeBilled, true);
  assert.equal(c.totals.turns, 1);
  assert.equal(c.byProject[p.id]!.turns, 1);
  assert.equal(c.byDay.length, 30);
});

test("prices: Haiku cache hits are $0.01/M, rising to $0.05/M over 100K tokens (pricing page, 2026-12-12)", async () => {
  const { cacheReadPrice, priceTableAgeDays, PRICE_TABLE_VERSION } = await import("../src/models.ts");
  assert.equal(cacheReadPrice(0, 50_000), 0.01);
  assert.equal(cacheReadPrice(0, 150_000), 0.05);
  assert.equal(cacheReadPrice(1, 150_000), 0.1);
  assert.equal(cacheReadPrice(3, 10), 0.2);
  assert.equal(priceTableAgeDays(Date.parse(`${PRICE_TABLE_VERSION}T12:00:00Z`) + 50 * 86_400_000), 50);
});
