import { test } from "node:test";
import assert from "node:assert/strict";
import { spendSummary } from "../src/spend.ts";

test("sums today, month, all", () => {
  const out = spendSummary([{ project: "a", at: "2026-12-06T01:00:00Z", usd: 1 }], new Date("2026-12-06T12:00:00Z"), {});
  assert.deepEqual(out, [{ project: "a", today: 1, month: 1, all: 1, overBudget: false }]);
});
