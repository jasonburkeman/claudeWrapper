import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Options, SDKSessionInfo } from "@anthropic-ai/claude-agent-sdk";
import { discoverClaudeCode } from "../src/discover.ts";
import { SessionManager } from "../src/manager.ts";
import { mockQuery, mockSettings } from "../src/mock.ts";
import type { QueryFn } from "../src/session.ts";
import { startServer } from "../src/server.ts";

mockSettings.delayMs = 0;

const info = (o: Partial<SDKSessionInfo>): SDKSessionInfo => ({ sessionId: "s", summary: "", lastModified: 0, ...o }) as SDKSessionInfo;

test("discovery groups Claude Code sessions by folder, newest first, and hides programmatic ones", async () => {
  let asked: unknown;
  const found = await discoverClaudeCode({
    list: async (o) => {
      asked = o;
      return [
        info({ sessionId: "a1", cwd: "C:\\dev\\app", summary: "fix login", lastModified: 100 }),
        info({ sessionId: "a2", cwd: "c:/dev/app/", firstPrompt: "add tests", lastModified: 300 }),
        info({ sessionId: "b1", cwd: "C:\\dev\\other", customTitle: "Big refactor", lastModified: 200 }),
        info({ sessionId: "x", summary: "no folder", lastModified: 999 }),
        info({ sessionId: "z", cwd: "C:\\dev\\old", archived: true, lastModified: 50 }),
      ];
    },
  });
  assert.deepEqual((asked as { includeProgrammatic: boolean }).includeProgrammatic, false);
  assert.equal(found.length, 2);
  assert.equal(found[0]!.name, "app");
  assert.equal(found[0]!.sessionCount, 2, "same folder with different slashes and case is one project");
  assert.equal(found[0]!.sessions[0]!.sessionId, "a2");
  assert.equal(found[1]!.sessions[0]!.title, "Big refactor");
});

/** Wraps the mock and records the options each query() was started with. */
function capturing(): { fn: QueryFn; calls: Options[] } {
  const calls: Options[] = [];
  const inner = mockQuery();
  return { calls, fn: (p) => { calls.push(p.options ?? {}); return inner(p); } };
}

test("continuing a Claude Code session forks it; the original id is never resumed in place", async () => {
  const cap = capturing();
  const m = new SessionManager(cap.fn, null);
  const p = m.createProject("app", "");
  const s = m.createSession(p.id, { resumeFrom: "cc-123" });
  await m.send(s.id, "carry on");
  assert.equal(cap.calls[0]!.resume, "cc-123");
  assert.equal(cap.calls[0]!.forkSession, true);
  assert.ok(m.session(s.id).claudeSessionId, "the fork's own id is recorded");
  await m.closeAll();
});

test("after a restart, a wrapper session resumes its own conversation (not a new one)", async () => {
  const store = join(mkdtempSync(join(tmpdir(), "cw-")), "state.json");
  const a = new SessionManager(mockQuery(), store);
  const p = a.createProject("app", "");
  const s = a.createSession(p.id);
  await a.send(s.id, "first message");
  const sid = a.session(s.id).claudeSessionId;
  assert.ok(sid);
  await a.closeAll(); // flushes the pending save

  const cap = capturing();
  const b = new SessionManager(cap.fn, store);
  await b.send(s.id, "second message");
  assert.equal(cap.calls[0]!.resume, sid);
  assert.equal(cap.calls[0]!.forkSession, false);
  await b.closeAll();
});

test("live mode requires an existing folder; import is idempotent", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cw-proj-"));
  const m = new SessionManager(mockQuery(), null, { validatePaths: true });
  assert.throws(() => m.createProject("x", join(dir, "missing")), /folder not found/);
  assert.throws(() => m.createProject("x", ""), /required/);
  const first = m.importProject(dir);
  assert.equal(first.created, true);
  const again = m.importProject(dir + "/");
  assert.equal(again.created, false);
  assert.equal(again.project.id, first.project.id);
});

test("API: discover, import and continue", async () => {
  const srv = await startServer({
    port: 0, demo: true, storePath: null,
    discover: async () => [{ path: "C:\\dev\\inv", name: "inv", sessionCount: 1, lastModified: 1, sessions: [{ sessionId: "cc-9", title: "orders query", lastModified: 1, createdAt: null, gitBranch: "main" }] }],
  });
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(new URL(path, srv.url), { method, headers: { "content-type": "application/json", "x-cw-token": srv.token }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, data: (await res.json()) as any };
  };
  try {
    let d = (await call("GET", "/api/discover")).data;
    assert.equal(d.projects[0].projectId, null);
    const imp = await call("POST", "/api/import", { path: "C:\\dev\\inv", name: "inv" });
    assert.equal(imp.status, 201);
    d = (await call("GET", "/api/discover")).data;
    assert.equal(d.projects[0].projectId, imp.data.project.id);
    const s = await call("POST", "/api/sessions", { projectId: imp.data.project.id, resumeFrom: "cc-9", title: "orders query" });
    assert.equal(s.data.importedFrom, "cc-9");
    d = (await call("GET", "/api/discover")).data;
    assert.equal(d.projects[0].sessions[0].continued, true);
    assert.equal((await call("POST", "/api/sessions", { projectId: imp.data.project.id, resumeFrom: "../../etc" })).status, 400);
  } finally {
    await srv.close();
  }
});

test("the last chosen project is remembered across restarts", async () => {
  const store = join(mkdtempSync(join(tmpdir(), "cw-ui-")), "state.json");
  const a = new SessionManager(mockQuery(), store);
  const p1 = a.createProject("one", "");
  const p2 = a.createProject("two", "");
  a.setLastProject(p2.id);
  assert.throws(() => a.setLastProject("nope"), /not found/);
  await a.closeAll();
  const b = new SessionManager(mockQuery(), store);
  assert.equal(b.uiState().lastProjectId, p2.id);
  assert.notEqual(p1.id, p2.id);
});

test("API: /api/ui stores the picker choice and /api/state returns it", async () => {
  const srv = await startServer({ port: 0, demo: true, storePath: null });
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(new URL(path, srv.url), { method, headers: { "content-type": "application/json", "x-cw-token": srv.token }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, data: (await res.json()) as any };
  };
  try {
    const st = (await call("GET", "/api/state")).data;
    const target = st.projects[1].id;
    assert.equal((await call("POST", "/api/ui", { lastProjectId: target })).status, 200);
    assert.equal((await call("GET", "/api/state")).data.ui.lastProjectId, target);
    assert.equal((await call("POST", "/api/ui", { lastProjectId: "missing" })).status, 404);
  } finally {
    await srv.close();
  }
});
