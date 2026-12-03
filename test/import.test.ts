import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Options, SDKSessionInfo } from "@anthropic-ai/claude-agent-sdk";
import { scanClaudeCode } from "../src/discover.ts";
import { SessionManager } from "../src/manager.ts";
import { mockQuery, mockSettings } from "../src/mock.ts";
import type { QueryFn } from "../src/session.ts";
import { startServer } from "../src/server.ts";

mockSettings.delayMs = 0;

const info = (o: Partial<SDKSessionInfo>): SDKSessionInfo => ({ sessionId: "s", summary: "", lastModified: 0, ...o }) as SDKSessionInfo;

test("discovery groups Claude Code sessions by folder, newest first, and keeps every folder", async () => {
  let asked: unknown;
  const empty = mkdtempSync(join(tmpdir(), "cw-empty-"));
  const { projects: found, report } = await scanClaudeCode({
    configDirs: [empty], globalConfigs: [], checkExists: false,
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
  assert.equal((asked as { includeProgrammatic: boolean; limit?: number }).includeProgrammatic, true, "desktop/SDK sessions count too");
  assert.equal((asked as { limit?: number }).limit, undefined, "no cap on how many sessions are read");
  assert.equal(found.length, 3, "an archived session still lists its folder");
  assert.equal(found[0]!.name, "app");
  assert.equal(found[0]!.sessionCount, 2, "same folder with different slashes and case is one project");
  assert.equal(found[0]!.sessions[0]!.sessionId, "a2");
  assert.equal(found[1]!.sessions[0]!.title, "Big refactor");
  assert.equal(found[2]!.sessionCount, 0);
  const reasons = report.skipped.map((x) => x.reason).join("|");
  assert.match(reasons, /no folder recorded/);
  assert.match(reasons, /archived/);
});

test("filesystem scan reads cwd from session files, both config dirs, and .claude.json folders", async () => {
  const base = mkdtempSync(join(tmpdir(), "cw-scan-"));
  const home = join(base, ".claude");
  const alt = join(base, "alt-config");
  const real = join(base, "my-app");
  mkdirSync(real);
  // Lossy encoded name: the folder must come from the cwd inside the file, not the directory name.
  const enc = join(home, "projects", "C--dev-my-app");
  mkdirSync(enc, { recursive: true });
  writeFileSync(join(enc, "s1.jsonl"), [
    JSON.stringify({ type: "user", cwd: real, entrypoint: "cli", gitBranch: "main", message: { role: "user", content: "hello there" } }),
    "{ cut off",
  ].join("\n"));
  writeFileSync(join(enc, "s2.jsonl"), JSON.stringify({ type: "summary", summary: "x" }) + "\n"); // no cwd: uses sibling's
  const enc2 = join(alt, "projects", "D--gone");
  mkdirSync(enc2, { recursive: true });
  writeFileSync(join(enc2, "s3.jsonl"), JSON.stringify({ type: "user", cwd: "D:\\gone\\tool", entrypoint: "claude-desktop", message: { content: "hi" } }) + "\n");
  const orphan = join(home, "projects", "orphan");
  mkdirSync(orphan);
  writeFileSync(join(orphan, "s4.jsonl"), JSON.stringify({ type: "summary" }) + "\n");
  const cfg = join(base, ".claude.json");
  writeFileSync(cfg, JSON.stringify({ projects: { [real]: {}, "C:\\dev\\cleaned-up": {} } }));

  const { projects, report } = await scanClaudeCode({ configDirs: [home, alt], globalConfigs: [cfg, join(base, "nope.json")], list: async () => [] });
  const byName = Object.fromEntries(projects.map((p) => [p.name, p]));
  assert.equal(byName["my-app"]!.path, real);
  assert.equal(byName["my-app"]!.sessionCount, 2);
  assert.equal(byName["my-app"]!.sessions.find((x) => x.sessionId === "s1")!.title, "hello there");
  assert.deepEqual(byName["my-app"]!.sources, ["sessions", "config"]);
  assert.equal(byName["tool"]!.exists, false, "folders that no longer exist are still listed");
  assert.equal(byName["tool"]!.sessions[0]!.entrypoint, "claude-desktop");
  assert.equal(byName["cleaned-up"]!.sessionCount, 0, "folder known only from .claude.json");
  assert.equal(report.foldersOnlyInConfig, 1);
  assert.equal(report.configDirs.length, 2);
  assert.equal(report.configDirs[0]!.sessionFiles, 3);
  assert.equal(report.globalConfigs[1]!.exists, false);
  assert.equal(report.skipped.find((x) => /no folder recorded/.test(x.reason))!.count, 1);

  const only = await scanClaudeCode({ dir: real, configDirs: [home, alt], globalConfigs: [cfg], list: async () => [] });
  assert.equal(only.projects.length, 1);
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

test("API: /api/folders lists subfolders only, hides noise, and needs the token", async () => {
  const root = mkdtempSync(join(tmpdir(), "cw-fb-"));
  for (const d of ["beta", "Alpha", ".git", "node_modules"]) mkdirSync(join(root, d));
  writeFileSync(join(root, "secret.txt"), "x");
  const srv = await startServer({ port: 0, demo: true, storePath: null });
  try {
    const get = async (q: string, token = srv.token) => {
      const res = await fetch(new URL(`/api/folders${q}`, srv.url), { headers: { "x-cw-token": token } });
      return { status: res.status, data: (await res.json()) as any };
    };
    assert.equal((await get("", "wrong")).status, 401);
    const top = (await get("")).data;
    assert.equal(top.path, null);
    assert.ok(top.places.length > 0);
    const r = (await get(`?path=${encodeURIComponent(root)}`)).data;
    assert.deepEqual(r.folders.map((f: { name: string }) => f.name), ["Alpha", "beta"], "no files, dot-folders or node_modules");
    assert.equal(r.parent, join(root, ".."));
    assert.equal((await get(`?path=${encodeURIComponent(join(root, "missing"))}`)).data.error, "folder not found");
  } finally {
    await srv.close();
  }
});

test("projects folder: every subfolder is offered, merged with Claude Code finds, and the setting persists", async () => {
  const root = mkdtempSync(join(tmpdir(), "cw-root-"));
  for (const d of ["trading", "theCompany", "blisscoreLabs"]) mkdirSync(join(root, d));
  writeFileSync(join(root, "npm-wizard.txt"), "x");
  const store = join(mkdtempSync(join(tmpdir(), "cw-rs-")), "state.json");
  const srv = await startServer({
    port: 0, demo: true, storePath: store,
    discover: async () => [{ path: join(root, "theCompany"), name: "theCompany", sessionCount: 2, lastModified: 5, sources: ["sessions"], sessions: ["c1", "c2"].map((sessionId) => ({ sessionId, title: "t", lastModified: 5, createdAt: null, gitBranch: null })) }],
  });
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(new URL(path, srv.url), { method, headers: { "content-type": "application/json", "x-cw-token": srv.token }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, data: (await res.json()) as any };
  };
  try {
    assert.equal((await call("POST", "/api/ui", { projectRoots: [root + "/", root] })).data.projectRoots.length, 1, "trailing slash and duplicates collapse");
    const d = (await call("GET", "/api/discover")).data;
    const names = d.projects.map((p: { name: string }) => p.name).sort();
    assert.deepEqual(names, ["blisscoreLabs", "theCompany", "trading"], "files are not projects");
    const company = d.projects.find((p: { name: string }) => p.name === "theCompany");
    assert.equal(company.sessionCount, 2, "Claude Code info kept");
    assert.deepEqual(company.sources, ["sessions", "root"]);
    assert.deepEqual(d.projects.find((p: { name: string }) => p.name === "trading").sources, ["root"]);
  } finally {
    await srv.close();
  }
  const again = new SessionManager(mockQuery(), store);
  assert.deepEqual(again.uiState().projectRoots, [root]);
  assert.throws(() => new SessionManager(mockQuery(), null, { validatePaths: true }).setProjectRoots([join(root, "nope")]), /folder not found/);
});
