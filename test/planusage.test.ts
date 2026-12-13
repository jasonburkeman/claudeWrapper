import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyWindow, parseRateLimitEvent, planStatus, tightest, turnPlan, type PlanUsage } from "../src/planusage.ts";
import { SessionManager } from "../src/manager.ts";
import { mockQuery, mockSettings } from "../src/mock.ts";

mockSettings.delayMs = 0;
const NOW = Date.parse("2026-12-13T12:00:00Z");
const ev = (info: Record<string, unknown>) => ({ type: "rate_limit_event", uuid: "u", session_id: "s", rate_limit_info: info });

test("reads a rate_limit_event: fraction becomes percent, seconds become a date", () => {
  const w = parseRateLimitEvent(ev({ status: "allowed_warning", rateLimitType: "five_hour", utilization: 0.823, resetsAt: NOW / 1000 + 3600 }), NOW);
  assert.deepEqual(w, { kind: "five_hour", status: "allowed_warning", pct: 82.3, resetsAt: "2026-12-13T13:00:00.000Z", at: "2026-12-13T12:00:00.000Z" });
});

test("percent and millisecond forms read the same", () => {
  const w = parseRateLimitEvent(ev({ status: "allowed", rateLimitType: "seven_day", utilization: 40, resetsAt: NOW + 86_400_000 }), NOW)!;
  assert.equal(w.pct, 40);
  assert.equal(w.resetsAt, "2026-12-14T12:00:00.000Z");
});

test("missing or junk fields don't throw and don't invent numbers", () => {
  assert.equal(parseRateLimitEvent({ type: "assistant" }), null);
  assert.equal(parseRateLimitEvent(ev({ status: "weird" })), null);
  assert.equal(parseRateLimitEvent(null), null);
  const w = parseRateLimitEvent(ev({ status: "rejected", utilization: "high", resetsAt: -5, rateLimitType: "<script>" }), NOW)!;
  assert.deepEqual([w.kind, w.status, w.pct, w.resetsAt], ["plan", "rejected", null, null]);
});

test("tightest: worst status first, then highest percent; reset windows drop out", () => {
  let u: PlanUsage = { windows: {} };
  const add = (info: Record<string, unknown>) => { u = applyWindow(u, parseRateLimitEvent(ev(info), NOW)!); };
  add({ status: "allowed", rateLimitType: "five_hour", utilization: 0.9, resetsAt: NOW / 1000 + 600 });
  add({ status: "allowed", rateLimitType: "seven_day", utilization: 0.5, resetsAt: NOW / 1000 + 86_400 });
  assert.equal(tightest(u, NOW)!.kind, "five_hour");
  add({ status: "allowed_warning", rateLimitType: "seven_day_opus", utilization: 0.75, resetsAt: NOW / 1000 + 86_400 });
  assert.equal(tightest(u, NOW)!.kind, "seven_day_opus");
  // An hour later the 5-hour window has reset.
  assert.equal(planStatus(u, NOW + 3_600_000)!.windows.some((w) => w.kind === "five_hour"), false);
  assert.deepEqual(turnPlan(u, NOW), { kind: "seven_day_opus", status: "allowed_warning", pct: 75 });
  assert.equal(turnPlan({ windows: {} }, NOW), undefined);
});

test("manager keeps plan usage from Claude's stream, saves it on the turn, and tells the UI", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cw-plan-"));
  const m = new SessionManager(mockQuery(), join(dir, "state.json"), { validatePaths: false, sideClassifier: null });
  assert.equal(m.planStatus(), null);
  const heard: unknown[] = [];
  m.on("plan", (d) => heard.push(d));
  const { project } = m.importProject(dir, "plan-test");
  const s = m.createSession(project.id);
  const turn = await m.send(s.id, "fix the typo in the readme");
  const st = m.planStatus();
  assert.ok(st, "plan status after a turn");
  assert.equal(st.tightest.kind, "five_hour");
  assert.ok(st.tightest.pct !== null && st.tightest.pct > 0);
  assert.equal(turn.plan?.kind, "five_hour");
  assert.equal(heard.length, 1);
});

test("plan usage never changes the routing decision (Phase 1 is read-only)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cw-plan-"));
  const quiet = new SessionManager(mockQuery(), null, { validatePaths: false, sideClassifier: null });
  const { project } = quiet.importProject(dir, "p");
  const a = await quiet.send(quiet.createSession(project.id).id, "add a retry to the fetch helper");
  // Same message again, now with plan usage already known (and high).
  const b = await quiet.send(quiet.createSession(project.id).id, "add a retry to the fetch helper");
  assert.equal(b.tier, a.tier);
  assert.equal(b.effort, a.effort);
});
