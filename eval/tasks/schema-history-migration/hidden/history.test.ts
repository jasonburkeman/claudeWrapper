import { test } from "node:test";
import assert from "node:assert/strict";
import { migrate } from "../src/history.ts";

const v1 = () => ({
  version: 1,
  sessions: [
    { id: "s1", model: "Opus", msgs: [{ r: "u", t: "hi" }, { r: "a", t: "hello" }], cost: 0.25, project: "demo" },
    { id: "s2", model: "haiku", msgs: [] },
    { id: "s3", model: "gpt-x", msgs: [{ r: "u", t: "q" }], cost: 1 },
  ],
});

test("v1 → v2", () => {
  const out = migrate(v1());
  assert.equal(out.version, 2);
  assert.deepEqual(out.sessions[0], { id: "s1", tier: 2, messages: [{ role: "user", text: "hi" }, { role: "assistant", text: "hello" }], costUSD: 0.25, project: "demo" });
  assert.equal(out.sessions[1]!.tier, 0);
  assert.equal(out.sessions[1]!.costUSD, 0);
  assert.deepEqual(out.sessions[1]!.messages, []);
  assert.equal(out.sessions[2]!.tier, 1);
  assert.equal(out.sessions[2]!.legacyModel, "gpt-x");
  assert.equal(out.sessions[0]!.legacyModel, undefined);
  for (const s of out.sessions) for (const k of ["model", "msgs", "cost"]) assert.ok(!(k in s), `${k} left behind`);
});

test("all messages kept, in order", () => {
  const big = { version: 1, sessions: [{ id: "x", model: "sonnet", msgs: Array.from({ length: 500 }, (_, i) => ({ r: i % 2 ? "a" : "u", t: `m${i}` })) }] };
  const out = migrate(big);
  assert.equal(out.sessions[0]!.messages.length, 500);
  assert.equal(out.sessions[0]!.messages[499]!.text, "m499");
});

test("v2 unchanged and idempotent", () => {
  const once = migrate(v1());
  const twice = migrate(JSON.parse(JSON.stringify(once)));
  assert.deepEqual(twice, once);
});

test("newer or unknown versions throw", () => {
  assert.throws(() => migrate({ version: 3, sessions: [] }));
  assert.throws(() => migrate({ sessions: [] }));
  assert.throws(() => migrate(null));
  assert.throws(() => migrate("v1"));
});

test("input not mutated", () => {
  const d = v1();
  const copy = JSON.parse(JSON.stringify(d));
  migrate(d);
  assert.deepEqual(d, copy);
});
