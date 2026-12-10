import { test } from "node:test";
import assert from "node:assert/strict";
import { forward } from "../src/forward.ts";

const later = <T>(ms: number, v: T) => new Promise<T>((r) => setTimeout(() => r(v), ms));
const never = <T>() => new Promise<T>(() => {});

test("fast answer passes through", async () => {
  let restarts = 0;
  const r = await forward({ send: () => later(5, { status: 200, body: "ok" }), health: async () => true, restart: async () => { restarts++; }, timeoutMs: 100, healthTimeoutMs: 50 });
  assert.deepEqual(r, { status: 200, body: "ok" });
  assert.equal(restarts, 0);
});

test("no answer + unhealthy → restart once, 503", async () => {
  let restarts = 0;
  const r = await forward({ send: () => never(), health: async () => false, restart: async () => { restarts++; }, timeoutMs: 30, healthTimeoutMs: 30 });
  assert.equal(r.status, 503);
  assert.match(r.body, /restart/i);
  assert.equal(restarts, 1);
});

test("hanging health check counts as failed", async () => {
  let restarts = 0;
  const t0 = Date.now();
  const r = await forward({ send: () => never(), health: () => never(), restart: async () => { restarts++; }, timeoutMs: 30, healthTimeoutMs: 30 });
  assert.equal(r.status, 503);
  assert.equal(restarts, 1);
  assert.ok(Date.now() - t0 < 1000);
});

test("slow but healthy → wait for the real answer", async () => {
  let restarts = 0;
  const r = await forward({ send: () => later(120, { status: 201, body: "late" }), health: async () => true, restart: async () => { restarts++; }, timeoutMs: 30, healthTimeoutMs: 30 });
  assert.deepEqual(r, { status: 201, body: "late" });
  assert.equal(restarts, 0);
});

test("send errors propagate", async () => {
  await assert.rejects(forward({ send: async () => { throw new Error("boom"); }, health: async () => true, restart: async () => {}, timeoutMs: 30, healthTimeoutMs: 30 }), /boom/);
});

test("defaults are used when not given (no immediate timeout)", async () => {
  const r = await forward({ send: () => later(20, { status: 200, body: "ok" }), health: async () => false, restart: async () => { throw new Error("should not restart"); } });
  assert.equal(r.status, 200);
});
