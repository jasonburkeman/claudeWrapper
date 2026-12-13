import { test } from "node:test";
import assert from "node:assert/strict";
import { Ledger } from "../src/ledger.ts";

test("ledger totals per chat", () => {
  const l = new Ledger();
  l.record("a", 0.1);
  l.record("b", 0.2);
  assert.equal(l.total("a"), 0.1);
  assert.ok(Math.abs(l.total() - 0.3) < 1e-9);
});
