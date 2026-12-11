import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "../src/manager.ts";
import { mockQuery, mockSettings } from "../src/mock.ts";
import { startServer } from "../src/server.ts";

mockSettings.delayMs = 0;

function manager(store: string | null = null): SessionManager {
  return new SessionManager(mockQuery(), store, { validatePaths: false });
}

test("a finished reply waits for the user until it is seen; sending counts as seen", async () => {
  const m = manager();
  const p = m.createProject("app", "/tmp/app");
  const s = m.createSession(p.id);
  assert.equal(m.attention(s), null, "nothing yet");
  await m.send(s.id, "rename the button");
  const a = m.attention(m.session(s.id));
  assert.equal(a?.kind, "reply");
  assert.ok(a!.preview.length > 0);
  m.markSeen(s.id);
  assert.equal(m.attention(m.session(s.id)), null);
  await m.send(s.id, "thanks");
  assert.equal(m.attention(m.session(s.id))?.kind, "reply", "the new reply waits again");
});

test("force stop by the user is not something to report back to them", async () => {
  const m = manager();
  const p = m.createProject("app", "/tmp/app");
  const s = m.createSession(p.id);
  await m.stop(s.id);
  assert.equal(m.attention(m.session(s.id)), null);
});

test("history saved before read tracking counts as seen; an interrupted turn shows as stopped", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cw-today-"));
  const store = join(dir, "state.json");
  const m = manager(store);
  const p = m.createProject("app", "/tmp/app", {}, true);
  const s = m.createSession(p.id);
  await m.send(s.id, "hello");
  m.markSeen(s.id);
  m.flush();
  const again = manager(store);
  assert.equal(again.attention(again.session(s.id)), null);
  // Simulate a restart mid-turn: load() turns "running" into "stopped" with a system note.
  const raw = JSON.parse((await import("node:fs")).readFileSync(store, "utf8"));
  raw.sessions[0].status = "running";
  delete raw.sessions[0].seenUpTo; // and from before the field existed
  (await import("node:fs")).writeFileSync(store, JSON.stringify(raw));
  const restarted = manager(store);
  const item = restarted.attention(restarted.session(s.id));
  assert.equal(item?.kind, "stopped");
  assert.match(item!.preview, /restarted/);
});

test("seen API (demo): demo replies wait to be read; POST /seen clears one", async () => {
  const srv = await startServer({ port: 0, demo: true, storePath: null });
  const call = async (method: string, path: string) => {
    const res = await fetch(new URL(path, srv.url), { method, headers: { "content-type": "application/json", "x-cw-token": srv.token } });
    return { status: res.status, data: await res.json() as any };
  };
  try {
    const st = await call("GET", "/api/state");
    const waiting = st.data.sessions.filter((s: any) => s.attention);
    assert.ok(waiting.length >= 1, "demo replies wait to be read");
    assert.equal((await call("POST", `/api/sessions/${waiting[0].id}/seen`)).status, 200);
    const st2 = await call("GET", "/api/state");
    assert.equal(st2.data.sessions.find((s: any) => s.id === waiting[0].id).attention, null);
    assert.equal((await call("GET", "/api/today")).status, 404, "the Today view is gone");
  } finally {
    await srv.close();
  }
});
