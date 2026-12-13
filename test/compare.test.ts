import { test } from "node:test";
import assert from "node:assert/strict";
import { SessionManager, compareContext } from "../src/manager.ts";
import { mockQuery, mockSettings } from "../src/mock.ts";
import type { QueryFn } from "../src/session.ts";
import type { ExternalProvider } from "../src/providers.ts";

mockSettings.delayMs = 0;
const until = async (fn: () => boolean) => { for (let i = 0; i < 200 && !fn(); i++) await new Promise((r) => setTimeout(r, 10)); assert.ok(fn(), "timed out"); };

const ext: ExternalProvider = {
  configured: () => true,
  models: async () => [{ id: "openai/gpt-x", name: "GPT X", inPerM: 1, outPerM: 2, supportsTools: false } as never],
  chat: async (_m, msgs, o) => { o.onDelta("GPT says: "); o.onDelta(msgs[0]!.content.slice(-12)); return { text: "", inputTokens: 100, outputTokens: 20, costUSD: 0.0005 }; },
};

test("compareContext: last 8 chat messages, long ones cut, notes left out", () => {
  const at = new Date().toISOString();
  const msgs = [{ role: "system" as const, text: "Switched", at }, ...Array.from({ length: 10 }, (_, i) => ({ role: (i % 2 ? "assistant" : "user") as "user" | "assistant", text: i === 9 ? "x".repeat(2000) : `m${i}`, at }))];
  const c = compareContext(msgs);
  assert.ok(!c.includes("m0") && !c.includes("m1\n") && c.includes("User: m2"));
  assert.doesNotMatch(c, /Switched/);
  assert.match(c, /x{1500}…$/);
  assert.equal(compareContext([]), "");
});

test("compare: runs each model read-only, in hidden child sessions whose cost counts", async () => {
  const modes: unknown[] = [];
  const base = mockQuery();
  const spy: QueryFn = (p) => { modes.push(p.options?.permissionMode); return base(p); };
  const m = new SessionManager(spy, null, { validatePaths: false, sideClassifier: null, external: ext });
  const p = m.createProject("app", "/tmp/app", {}, true);
  const chat = m.createSession(p.id);
  await m.send(chat.id, "rename the login button");
  const before = m.daySpend();
  const r = m.compare(chat.id, "which is better, A or B?", ["0", "2", "ext:openai/gpt-x"]);
  assert.equal(r.sessions.length, 3);
  await until(() => m.compareGroup(r.group).done);
  const g = m.compareGroup(r.group);
  assert.deepEqual(g.columns.map((c) => c.label), ["Haiku 5.5", "Opus 5.5", "gpt-x"]);
  assert.ok(g.columns.every((c) => c.text.length > 0 && c.costUSD > 0 && c.error === null && c.seconds !== null), JSON.stringify(g.columns));
  assert.match(g.columns[2]!.text, /^GPT says: .*A or B\?$/);
  assert.deepEqual(modes.slice(-2), ["plan", "plan"], "Claude columns can't edit the project");
  assert.ok(m.daySpend() > before, "comparison cost counts toward today's spend");
  for (const id of r.sessions) {
    const k = m.session(id);
    assert.equal(k.parentId, chat.id);
    assert.equal(m.attention(k), null, "no unread badge or notification for columns");
  }
  assert.equal(m.chatSession(p.id).id, chat.id, "the chat stays on its own session");
  assert.equal(m.session(chat.id).turns.length, 1, "the chat's own routing is untouched");
});

test("compare: refuses bad picks and respects spend caps", () => {
  const m = new SessionManager(mockQuery(), null, { validatePaths: false, sideClassifier: null });
  const p = m.createProject("app", "/tmp/app", {}, true);
  const chat = m.createSession(p.id);
  assert.throws(() => m.compare(chat.id, "hi", ["1"]), /Pick 2 or 3/);
  assert.throws(() => m.compare(chat.id, "hi", ["1", "1"]), /Pick 2 or 3/);
  assert.throws(() => m.compare(chat.id, "hi", ["1", "9"]), /unknown model/);
  assert.throws(() => m.compare(chat.id, "hi", ["1", "ext:x/y"]), /OpenRouter key/);
  assert.throws(() => m.compare(chat.id, " ", ["1", "2"]), /Type what/);
  (m.session(chat.id).turns as unknown[]).push({ at: new Date().toISOString(), costUSD: 1, tier: 1, tokens: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 } });
  m.setCaps({ dailyUSD: 0.5 });
  assert.throws(() => m.compare(chat.id, "hi", ["0", "1"]), /daily cap/);
  m.setCaps({ onHit: "cheaper" });
  assert.throws(() => m.compare(chat.id, "hi", ["0", "1"]), /comparisons are paused/);
});
