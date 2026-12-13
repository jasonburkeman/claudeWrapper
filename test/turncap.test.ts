import { test } from "node:test";
import assert from "node:assert/strict";
import { requestCost, turnCeiling, TurnSpendGuard } from "../src/turncap.ts";

test("turn ceiling: none when no cap is set", () => {
  assert.equal(turnCeiling({ turnCapUSD: 0, budgetUSD: 0, projectMonthUSD: 5 }), null);
});

test("turn ceiling: the smallest of per-message cap, budget left and hosted cap left", () => {
  assert.equal(turnCeiling({ turnCapUSD: 2, budgetUSD: 10, projectMonthUSD: 9.5 })!.usd, 0.5);
  assert.equal(turnCeiling({ turnCapUSD: 2, budgetUSD: 10, projectMonthUSD: 1 })!.usd, 2);
  const h = turnCeiling({ turnCapUSD: 0, budgetUSD: 0, projectMonthUSD: 0, hostedCapUSD: 20, hostedMonthUSD: 19.9 })!;
  assert.ok(Math.abs(h.usd - 0.1) < 1e-9);
  assert.match(h.why, /dashboard/);
});

test("turn guard: trips once, when the running cost first passes the ceiling", () => {
  const g = new TurnSpendGuard({ usd: 1, why: "x" }, 0.01);
  assert.equal(g.add(0.5), false);
  assert.equal(g.add(0.6), true);
  assert.equal(g.add(5), false);
  assert.ok(g.tripped);
});

test("turn guard: no ceiling never trips", () => {
  const g = new TurnSpendGuard(null);
  assert.equal(g.add(1e6), false);
});

test("request cost: prices one request's usage on its tier", () => {
  const opus = requestCost(2, { input_tokens: 1_000_000 });
  const haiku = requestCost(0, { input_tokens: 1_000_000 });
  assert.ok(opus > haiku && haiku > 0);
  assert.equal(requestCost(2, undefined), 0);
});

test("manager: a turn that passes the per-message cap is stopped and the chat says why", async () => {
  const { SessionManager } = await import("../src/manager.ts");
  const { mockQuery } = await import("../src/mock.ts");
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const m = new SessionManager(mockQuery(), join(mkdtempSync(join(tmpdir(), "cw-turncap-")), "state.json"), { validatePaths: false, sideClassifier: null });
  const p = m.createProject("app", "/tmp/app", { turnCapUSD: 0.000001 }, true);
  const s = m.createSession(p.id);
  await m.send(s.id, "make the header blue");
  const note = m.session(s.id).messages.find((x) => x.role === "system" && /^Stopped this turn/.test(x.text));
  assert.ok(note, "stop note");
  assert.match(note!.text, /per message/);
  // Without a cap the same turn runs to the end.
  const q = m.createProject("free", "/tmp/free", {}, true);
  const s2 = m.createSession(q.id);
  await m.send(s2.id, "make the header blue");
  assert.ok(!m.session(s2.id).messages.some((x) => /^Stopped this turn/.test(x.text)));
});
