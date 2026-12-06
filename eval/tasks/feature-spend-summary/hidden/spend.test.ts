import { test } from "node:test";
import assert from "node:assert/strict";
import { spendSummary } from "../src/spend.ts";

const now = new Date("2026-12-06T15:00:00Z");
const close = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`);

test("today / month / all buckets in UTC", () => {
  const [a] = spendSummary([
    { project: "a", at: "2026-12-06T00:00:00Z", usd: 1 },
    { project: "a", at: "2026-12-05T23:59:59Z", usd: 2 },
    { project: "a", at: "2026-12-01T00:00:00Z", usd: 4 },
    { project: "a", at: "2026-11-30T23:59:59Z", usd: 8 },
    { project: "a", at: "2025-12-06T10:00:00Z", usd: 16 },
    { project: "a", at: "2026-12-06T10:00:00-05:00", usd: 32 },
  ], now, {});
  close(a!.today, 33);
  close(a!.month, 39);
  close(a!.all, 63);
});

test("budget: over only when month spend is above budget; no budget never over", () => {
  const out = spendSummary([
    { project: "a", at: "2026-12-02T00:00:00Z", usd: 10 },
    { project: "b", at: "2026-12-02T00:00:00Z", usd: 10.5 },
    { project: "c", at: "2026-12-02T00:00:00Z", usd: 999 },
  ], now, { a: 10, b: 10 });
  const get = (p: string) => out.find((x) => x.project === p)!;
  assert.equal(get("a").overBudget, false);
  assert.equal(get("b").overBudget, true);
  assert.equal(get("c").overBudget, false);
});

test("sorted by month spend desc, then name", () => {
  const out = spendSummary([
    { project: "zeta", at: "2026-12-02T00:00:00Z", usd: 1 },
    { project: "alpha", at: "2026-12-02T00:00:00Z", usd: 1 },
    { project: "big", at: "2026-12-02T00:00:00Z", usd: 5 },
    { project: "old", at: "2026-10-02T00:00:00Z", usd: 50 },
  ], now, {});
  assert.deepEqual(out.map((x) => x.project), ["big", "alpha", "zeta", "old"]);
});

test("empty input", () => {
  assert.deepEqual(spendSummary([], now, {}), []);
});
