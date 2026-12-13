import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { capAction, capRemaining, capStatus, NO_CAPS, sanitizeCaps, serverDay } from "../src/caps.ts";
import { turnCeiling } from "../src/turncap.ts";
import { SessionManager } from "../src/manager.ts";
import { mockQuery, mockSettings } from "../src/mock.ts";

mockSettings.delayMs = 0;
const ctx = { external: false, pinned: null, floor: null } as const;

test("sanitizeCaps: numbers, strings, junk, partial patches", () => {
  assert.deepEqual(sanitizeCaps(undefined), NO_CAPS);
  assert.deepEqual(sanitizeCaps({ dailyUSD: "5", sessionUSD: 1.2345678, onHit: "cheaper" }), { dailyUSD: 5, sessionUSD: 1.234568, onHit: "cheaper" });
  assert.deepEqual(sanitizeCaps({ dailyUSD: -3, sessionUSD: "abc", onHit: "explode" }), NO_CAPS, "bad values fall back");
  const base = { dailyUSD: 5, sessionUSD: 2, onHit: "cheaper" as const };
  assert.deepEqual(sanitizeCaps({ sessionUSD: 0 }, base), { dailyUSD: 5, sessionUSD: 0, onHit: "cheaper" }, "fields left out keep their value");
});

test("capStatus: meters only for caps that are set; 80% warns, 100% hits, daily reported first", () => {
  assert.deepEqual(capStatus(NO_CAPS, 99, 99), { caps: NO_CAPS, daily: null, session: null, hit: null, level: "ok" });
  const c = { dailyUSD: 10, sessionUSD: 2, onHit: "pause" as const };
  assert.equal(capStatus(c, 7.9, 1).level, "ok");
  assert.equal(capStatus(c, 8, 1).level, "warn");
  const s = capStatus(c, 3, 2);
  assert.equal(s.hit, "session");
  assert.equal(s.level, "over");
  assert.equal(capStatus(c, 10, 2).hit, "daily");
  assert.equal(capStatus(c, 10, null).session, null, "overall status has no per-chat meter");
});

test("capAction: pause mode stops everything; cheaper mode moves only plain Auto to Haiku", () => {
  const pause = capStatus({ dailyUSD: 1, sessionUSD: 0, onHit: "pause" }, 1.5, 0);
  const a = capAction(pause, ctx);
  assert.equal(a.action, "pause");
  assert.match((a as { message: string }).message, /daily cap of \$1\.00, so new messages are paused\. Wait for midnight, or raise or clear it under Settings › Model & effort › Spend caps\./);

  const cheap = capStatus({ dailyUSD: 0, sessionUSD: 1, onHit: "cheaper" }, 0, 1);
  assert.equal(capAction(cheap, ctx).action, "cheaper");
  assert.equal(capAction(cheap, { ...ctx, pinned: 0 }).action, "cheaper", "pinned to Haiku already: fine");
  for (const [k, v, why] of [["pinned", 2, /you pinned/], ["floor", 2, /security or schema/], ["external", true, /another model/]] as const) {
    const r = capAction(cheap, { ...ctx, [k]: v });
    assert.equal(r.action, "pause", k);
    assert.match((r as { message: string }).message, why);
  }
  assert.equal(capAction(capStatus({ dailyUSD: 5, sessionUSD: 5, onHit: "pause" }, 4.99, 4.99), ctx).action, "allow");
});

test("capRemaining feeds the in-turn ceiling in pause mode only", () => {
  const st = capStatus({ dailyUSD: 5, sessionUSD: 2, onHit: "pause" }, 4.6, 0.5);
  const c = turnCeiling({ turnCapUSD: 0, budgetUSD: 0, projectMonthUSD: 0, extra: capRemaining(st) })!;
  assert.ok(Math.abs(c.usd - 0.4) < 1e-9);
  assert.match(c.why, /\$5\.00 daily cap/);
  assert.deepEqual(capRemaining({ ...st, caps: { ...st.caps, onHit: "cheaper" } }), []);
});

test("serverDay is the local calendar day", () => {
  const d = new Date(2026, 11, 13, 23, 59);
  assert.equal(serverDay(d), "2026-12-13");
});

const tiny = 0.000001; // any real turn spends more than this

function manager() {
  const store = join(mkdtempSync(join(tmpdir(), "cw-caps-")), "state.json");
  const m = new SessionManager(mockQuery(), store, { validatePaths: false, sideClassifier: null });
  return { m, store, p: m.createProject("app", "/tmp/app", {}, true) };
}

test("manager: no caps by default; caps persist across a restart", async () => {
  const { m, store, p } = manager();
  assert.deepEqual(m.uiState().caps, NO_CAPS);
  const s = m.createSession(p.id);
  await m.send(s.id, "rename the button");
  await m.send(s.id, "and the label");
  assert.equal(m.session(s.id).turns.length, 2);
  m.setCaps({ dailyUSD: 3, onHit: "cheaper" });
  m.flush();
  const again = new SessionManager(mockQuery(), store, { validatePaths: false, sideClassifier: null });
  assert.deepEqual(again.uiState().caps, { dailyUSD: 3, sessionUSD: 0, onHit: "cheaper" });
  assert.ok(again.daySpend() > 0, "today's turns count toward the daily meter");
});

test("manager: pause mode refuses the next message with a 402 and says why", async () => {
  const { m, p } = manager();
  m.setCaps({ sessionUSD: tiny });
  const s = m.createSession(p.id);
  await m.send(s.id, "rename the button");
  assert.throws(() => m.precheck(s.id), (e: Error & { status?: number }) => e.status === 402 && /per-chat cap/.test(e.message));
  await assert.rejects(m.send(s.id, "and the label"), /per-chat cap/);
  // A new chat starts from zero on the per-chat cap.
  const fresh = m.createSession(p.id);
  await m.send(fresh.id, "rename the button");
  assert.equal(m.session(fresh.id).turns.length, 1);
  // The 80%/100% note lands in the chat once.
  const notes = m.session(s.id).messages.filter((x) => /per-chat spend cap/.test(x.text));
  assert.equal(notes.length, 1, notes.map((n) => n.text).join("\n"));
  assert.match(notes[0]!.text, /New messages pause until it resets/);
});

test("manager: daily cap counts every chat", async () => {
  const { m, p } = manager();
  await m.send(m.createSession(p.id).id, "rename the button");
  m.setCaps({ dailyUSD: tiny });
  const other = m.createSession(p.id);
  await assert.rejects(m.send(other.id, "hello"), /daily cap/);
  assert.equal(m.capStatus().hit, "daily");
});

test("manager: cheaper mode sends Auto's hard work to Haiku, and pauses security work and pinned chats", async () => {
  const { m, p } = manager();
  m.setCaps({ sessionUSD: tiny, onHit: "cheaper" });
  const s = m.createSession(p.id);
  const first = await m.send(s.id, "implement a new settings endpoint with validation and tests across the server and the UI");
  assert.ok(first.tier > 0, "starts above Haiku, so the cap has something to move");
  const t = await m.send(s.id, "now refactor the rest of the module the same way");
  assert.equal(t.tier, 0, `went to ${t.tier}: ${t.reason}`);
  assert.match(t.reason, /cheaper mode/);
  assert.ok(t.trace?.some((x) => x.stage === "spendcap"));

  const sec = m.createSession(p.id);
  await m.send(sec.id, "rename the button");
  await assert.rejects(m.send(sec.id, "fix the SQL injection in the login handler and review the auth token handling"), /security or schema/);
  const last = m.session(sec.id).messages.at(-1)!;
  assert.match(last.text, /^Not sent\./, "the chat says it wasn't sent");

  const pinned = m.createSession(p.id);
  await m.send(pinned.id, "rename the button");
  m.pin(pinned.id, 2);
  await assert.rejects(m.send(pinned.id, "next"), /you pinned/);
});
