import { test } from "node:test";
import assert from "node:assert/strict";
import { App } from "../src/app.ts";
import { Ledger } from "../src/ledger.ts";

const near = (a: number[], b: number[]) => {
  assert.equal(a.length, b.length, `${a} vs ${b}`);
  a.forEach((x, i) => assert.ok(Math.abs(x - b[i]!) < 1e-9, `${a} vs ${b}`));
};

test("one chat: each turn gets its own cost, not the running total", () => {
  const app = new App(new Ledger());
  app.handle({ type: "init", session_id: "a" });
  for (const t of [0.1, 0.15, 0.45]) app.handle({ type: "result", session_id: "a", ok: true, total_cost_usd: t });
  near(app.ledger.turns("a"), [0.1, 0.05, 0.3]);
});

test("two chats at once don't mix their running totals", () => {
  const app = new App(new Ledger());
  app.handle({ type: "init", session_id: "a" });
  app.handle({ type: "init", session_id: "b" });
  app.handle({ type: "result", session_id: "a", ok: true, total_cost_usd: 0.2 });
  app.handle({ type: "result", session_id: "b", ok: true, total_cost_usd: 1.0 });
  app.handle({ type: "result", session_id: "a", ok: true, total_cost_usd: 0.25 });
  app.handle({ type: "result", session_id: "b", ok: true, total_cost_usd: 1.5 });
  near(app.ledger.turns("a"), [0.2, 0.05]);
  near(app.ledger.turns("b"), [1.0, 0.5]);
});

test("a restarted process starts from zero, even when its first turn costs more than the old total", () => {
  const app = new App(new Ledger());
  app.handle({ type: "init", session_id: "a" });
  app.handle({ type: "result", session_id: "a", ok: true, total_cost_usd: 0.05 });
  app.handle({ type: "result", session_id: "a", ok: true, total_cost_usd: 0.08 });
  app.handle({ type: "init", session_id: "a" }); // crash + restart, same chat
  app.handle({ type: "result", session_id: "a", ok: true, total_cost_usd: 0.3 });
  app.handle({ type: "result", session_id: "a", ok: true, total_cost_usd: 0.32 });
  near(app.ledger.turns("a"), [0.05, 0.03, 0.3, 0.02]);
});

test("a restarted process whose first turn is cheaper than the old total isn't recorded as $0", () => {
  const app = new App(new Ledger());
  app.handle({ type: "init", session_id: "a" });
  app.handle({ type: "result", session_id: "a", ok: true, total_cost_usd: 0.9 });
  app.handle({ type: "init", session_id: "a" });
  app.handle({ type: "result", session_id: "a", ok: true, total_cost_usd: 0.1 });
  near(app.ledger.turns("a"), [0.9, 0.1]);
});

test("failed turns still cost what they cost", () => {
  const app = new App(new Ledger());
  app.handle({ type: "init", session_id: "a" });
  app.handle({ type: "result", session_id: "a", ok: true, total_cost_usd: 0.1 });
  app.handle({ type: "result", session_id: "a", ok: false, total_cost_usd: 0.4 });
  near(app.ledger.turns("a"), [0.1, 0.3]);
});
