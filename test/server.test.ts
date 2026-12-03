import { test } from "node:test";
import assert from "node:assert/strict";
import { mockSettings } from "../src/mock.ts";
import { startServer } from "../src/server.ts";
import { request } from "node:http";

mockSettings.delayMs = 0;

async function withServer(fn: (call: (method: string, path: string, body?: unknown, headers?: Record<string, string>) => Promise<{ status: number; data: any }>, url: string) => Promise<void>) {
  const srv = await startServer({ port: 0, demo: true, storePath: null });
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await fetch(new URL(path, srv.url), {
      method,
      headers: { "content-type": "application/json", "x-cw-token": srv.token, ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, data: await res.json().catch(() => null) };
  };
  try { await fn(call, srv.url); } finally { await srv.close(); }
}

const waitIdle = async (call: any, id: string) => {
  for (let i = 0; i < 100; i++) {
    const r = await call("GET", `/api/sessions/${id}`);
    if (r.data.status !== "running") return r.data;
    await new Promise((res) => setTimeout(res, 20));
  }
  throw new Error("turn never finished");
};

test("demo mode seeds projects and sessions with real routing decisions", async () => {
  await withServer(async (call) => {
    const { data } = await call("GET", "/api/state");
    assert.equal(data.mode, "demo");
    assert.equal(data.projects.length, 2);
    const jwt = data.sessions.find((s: any) => s.title === "Rotate JWT signing keys");
    assert.equal(jwt.router.tier, 2, "security session stays on Opus");
    assert.equal(jwt.router.floor, 2);
    const copy = data.sessions.find((s: any) => s.title === "Copy tweaks");
    assert.equal(copy.turns[0].tier, 0, "simple work starts on Haiku");
    assert.ok(data.spend.total > 0);
  });
});

test("API rejects calls without the token and from non-local hosts", async () => {
  await withServer(async (call) => {
    assert.equal((await call("GET", "/api/state", undefined, { "x-cw-token": "nope" })).status, 401);
  });
  // fetch() can't override Host, so use http.request for the DNS-rebinding check.
  const srv = await startServer({ port: 0, demo: true, storePath: null });
  try {
    const u = new URL(srv.url);
    const status = await new Promise<number>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port: u.port, path: "/api/state", headers: { host: "evil.example", "x-cw-token": srv.token } }, (res) => { res.resume(); resolve(res.statusCode ?? 0); });
      req.on("error", reject);
      req.end();
    });
    assert.equal(status, 403);
  } finally {
    await srv.close();
  }
});

test("send, preview, switch, pin, floor override and sub-session", async () => {
  await withServer(async (call) => {
    const p = (await call("POST", "/api/projects", { name: "t", path: "" })).data;
    const s = (await call("POST", "/api/sessions", { projectId: p.id })).data;

    assert.equal((await call("POST", `/api/sessions/${s.id}/send`, { text: "fix the IAM policy for the deploy role" })).status, 202);
    let cur = await waitIdle(call, s.id);
    assert.equal(cur.router.tier, 2);
    assert.equal(cur.turns.length, 1);

    // Switching below the floor is refused until the floor is overridden.
    const pv = (await call("GET", `/api/sessions/${s.id}/preview?tier=haiku`)).data;
    assert.equal(pv.blockedByFloor, true);
    assert.equal((await call("POST", `/api/sessions/${s.id}/switch`, { tier: 0, mode: "full" })).status, 409);
    await call("POST", `/api/sessions/${s.id}/override-floor`, { on: true });
    const sw = await call("POST", `/api/sessions/${s.id}/switch`, { tier: 0, mode: "full" });
    assert.equal(sw.status, 200);
    assert.equal(sw.data.router.tier, 0);
    assert.ok(sw.data.floorOverrideAt);

    // Pin to Sonnet: next turn runs on Sonnet regardless of the prompt.
    await call("POST", `/api/sessions/${s.id}/pin`, { tier: "sonnet" });
    await call("POST", `/api/sessions/${s.id}/send`, { text: "rename x to y" });
    cur = await waitIdle(call, s.id);
    assert.equal(cur.turns.at(-1).tier, 1);

    // Sub-session posts its result back to the parent.
    const child = (await call("POST", `/api/sessions/${s.id}/handoff`, { tier: 0, task: "list the files" })).data;
    assert.equal(child.parentId, s.id);
    await waitIdle(call, child.id);
    await new Promise((r) => setTimeout(r, 30));
    cur = (await call("GET", `/api/sessions/${s.id}`)).data;
    assert.ok(cur.messages.some((m: any) => m.role === "system" && m.text.startsWith("Sub-session result")));
  });
});

test("force stop interrupts a running turn", async () => {
  mockSettings.delayMs = 30;
  try {
    await withServer(async (call) => {
      const p = (await call("POST", "/api/projects", { name: "t", path: "" })).data;
      const s = (await call("POST", "/api/sessions", { projectId: p.id })).data;
      await call("POST", `/api/sessions/${s.id}/send`, { text: "write a long explanation of the build" });
      await new Promise((r) => setTimeout(r, 60));
      assert.equal((await call("GET", `/api/sessions/${s.id}`)).data.status, "running");
      assert.equal((await call("POST", `/api/sessions/${s.id}/send`, { text: "again" })).status, 409);
      const stopped = (await call("POST", `/api/sessions/${s.id}/stop`)).data;
      assert.equal(stopped.status, "stopped");
      let done: any;
      for (let i = 0; i < 100 && !(done?.turns.length); i++) {
        await new Promise((r) => setTimeout(r, 20));
        done = (await call("GET", `/api/sessions/${s.id}`)).data;
      }
      assert.equal(done.turns.at(-1).ok, false, "interrupted turn is recorded as not ok");
      assert.equal(done.status, "stopped");
    });
  } finally {
    mockSettings.delayMs = 0;
  }
});

test("project policy caps the automatic model but not the security floor", async () => {
  await withServer(async (call) => {
    const p = (await call("POST", "/api/projects", { name: "capped", path: "" })).data;
    await call("PATCH", `/api/projects/${p.id}`, { policy: { maxTier: 1 } });
    const a = (await call("POST", "/api/sessions", { projectId: p.id })).data;
    await call("POST", `/api/sessions/${a.id}/send`, { text: "design the architecture and compare tradeoffs" });
    assert.equal((await waitIdle(call, a.id)).router.tier, 1);
    const b = (await call("POST", "/api/sessions", { projectId: p.id })).data;
    await call("POST", `/api/sessions/${b.id}/send`, { text: "write the ALTER TABLE migration" });
    assert.equal((await waitIdle(call, b.id)).router.tier, 2);
  });
});
