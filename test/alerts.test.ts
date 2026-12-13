import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { currentAlerts, newAlerts, type CapUse } from "../src/alerts.ts";
import { SessionManager } from "../src/manager.ts";
import { mockQuery, mockSettings } from "../src/mock.ts";
import { MemoryLedger, MoneyGuard } from "../src/agent/money.ts";

mockSettings.delayMs = 0;

const use = (spentUSD: number, capUSD = 1, scope: CapUse["scope"] = "day"): CapUse => ({ scope, id: "all", period: "2026-12-07", spentUSD, capUSD, label: "today's paid-model spend" });

test("alerts start at 80%, turn into 'over' at 100%, and skip caps that aren't set", () => {
  assert.deepEqual(currentAlerts([use(0.79)]), []);
  const [w] = currentAlerts([use(0.8)]);
  assert.equal(w!.level, "warn");
  assert.match(w!.text, /^Heads-up: today's paid-model spend has used \$0\.8000 of the \$1\.00 daily cap for paid models \(80%\)\./);
  const [o] = currentAlerts([use(1.2)]);
  assert.equal(o!.level, "over");
  assert.match(o!.text, /Paid models stop here/);
  assert.deepEqual(currentAlerts([use(5, 0, "project")]), [], "no budget, no alert");
});

test("each alert fires once per cap, level and period", () => {
  let fired: string[] = [];
  let r = newAlerts([use(0.85)], fired); fired = r.fired;
  assert.equal(r.fresh.length, 1);
  r = newAlerts([use(0.9)], fired); fired = r.fired;
  assert.equal(r.fresh.length, 0, "same level again: quiet");
  r = newAlerts([use(1.0)], fired); fired = r.fired;
  assert.equal(r.fresh[0]!.level, "over");
  r = newAlerts([{ ...use(0.85), period: "2026-12-08" }], fired);
  assert.equal(r.fresh.length, 1, "new day, new alert");
});

test("manager: the day cap's heads-up lands in the chat once and survives a restart; project budget too", async () => {
  const ledger = new MemoryLedger();
  ledger.add({ at: new Date().toISOString(), sessionId: "other", model: "x/y", inputTokens: 1, outputTokens: 1, costUSD: 4.1 });
  const guard = new MoneyGuard({ perSessionUSD: 1, perDayUSD: 5 }, ledger);
  const store = join(mkdtempSync(join(tmpdir(), "cw-alerts-")), "state.json");
  const make = () => new SessionManager(mockQuery(), store, { validatePaths: false, sideClassifier: null, agent: { guard, model: async () => null } });
  const m = make();
  const seen: string[] = [];
  m.on("alert", (a: { text: string }) => seen.push(a.text));
  const p = m.createProject("app", "/tmp/app", { budgetUSD: 0.00001 }, true);
  const s = m.createSession(p.id);
  await m.send(s.id, "rename the button");
  const notes = m.session(s.id).messages.filter((x) => x.role === "system" && /^(Heads-up|Spending cap reached)/.test(x.text)).map((x) => x.text);
  assert.equal(notes.length, 2, notes.join("\n"));
  assert.ok(notes.some((t) => /daily cap for paid models \(82%\)/.test(t)));
  assert.ok(notes.some((t) => /^Spending cap reached: app this month/.test(t)));
  assert.equal(seen.length, 2);
  assert.equal(m.alerts().length, 2);
  // Over the project budget, new messages stop (on the PC too, as Settings says).
  await assert.rejects(m.send(s.id, "thanks"), /reaches its budget/);
  assert.equal(seen.length, 2, "no repeats");
  m.flush();
  const again = make();
  const seen2: string[] = [];
  again.on("alert", (a: { text: string }) => seen2.push(a.text));
  const q = again.createProject("other", "/tmp/other", {}, true);
  await again.send(again.createSession(q.id).id, "one more");
  assert.equal(seen2.length, 0, "fired alerts are remembered across restarts");
});
