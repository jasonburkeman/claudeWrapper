import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "../src/manager.ts";
import { mockQuery, mockSettings } from "../src/mock.ts";
import { GitHubConnector, type FetchFn } from "../src/github.ts";
import { startServer } from "../src/server.ts";
import { workBranch } from "../src/hosted.ts";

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
  assert.equal(m.today().items.length, 1);
  m.markSeen(s.id);
  assert.equal(m.attention(m.session(s.id)), null);
  assert.equal(m.today().items.length, 0);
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

test("history saved before the Today view counts as seen; an interrupted turn shows as stopped", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cw-today-"));
  const store = join(dir, "state.json");
  const m = manager(store);
  const p = m.createProject("app", "/tmp/app", {}, true);
  const s = m.createSession(p.id);
  await m.send(s.id, "hello");
  m.markSeen(s.id);
  m.flush();
  const again = manager(store);
  assert.equal(again.today().items.length, 0);
  // Simulate a restart mid-turn: load() turns "running" into "stopped" with a system note.
  const raw = JSON.parse((await import("node:fs")).readFileSync(store, "utf8"));
  raw.sessions[0].status = "running";
  delete raw.sessions[0].seenUpTo; // and from before the field existed
  (await import("node:fs")).writeFileSync(store, JSON.stringify(raw));
  const restarted = manager(store);
  const item = restarted.today().items[0];
  assert.equal(item?.kind, "stopped");
  assert.match(item!.preview, /restarted/);
});

test("spend: today, month and all time per project and in total", async () => {
  const m = manager();
  const p = m.createProject("app", "/tmp/app", { budgetUSD: 20 });
  const q = m.createProject("site", "/tmp/site");
  const s = m.createSession(p.id);
  await m.send(s.id, "add retry with backoff to the webhook sender");
  const old = m.createSession(q.id);
  await m.send(old.id, "fix a typo");
  m.session(old.id).turns[0]!.at = "2020-01-01T00:00:00.000Z"; // long ago
  const t = m.today(new Date().getTimezoneOffset());
  const a = t.spend.byProject[p.id]!, b = t.spend.byProject[q.id]!;
  assert.ok(a.today > 0 && a.today === a.month && a.month === a.total);
  assert.equal(a.budgetUSD, 20);
  assert.equal(b.today, 0);
  assert.equal(b.month, 0);
  assert.ok(b.total > 0);
  assert.ok(Math.abs(t.spend.total - (a.total + b.total)) < 1e-9);
  assert.ok(Math.abs(t.spend.today - a.today) < 1e-9);
});

test("GitHub: cw/ branches ahead of the default branch, with their PR; merged ones are left out", async () => {
  const urls: string[] = [];
  const fetchFn: FetchFn = async (url) => {
    urls.push(url);
    const path = url.replace("https://api.github.com/repos/octo/app", "");
    const body: unknown =
      path === "" ? { default_branch: "main" }
      : path === "/git/matching-refs/heads/cw/" ? [{ ref: "refs/heads/cw/aaaa1111" }, { ref: "refs/heads/cw/bbbb2222" }, { ref: "refs/heads/cw/../evil" }]
      : path.startsWith("/pulls") ? [{ number: 7, html_url: "https://github.com/octo/app/pull/7", draft: false, head: { ref: "cw/bbbb2222", repo: { full_name: "octo/app" } } }]
      : path === "/compare/main...cw/aaaa1111" ? { ahead_by: 2, behind_by: 1, commits: [{ commit: { committer: { date: "2026-12-05T10:00:00Z" } } }] }
      : path === "/compare/main...cw/bbbb2222" ? { ahead_by: 1, behind_by: 0, commits: [{ commit: { committer: { date: "2026-12-06T10:00:00Z" } } }] }
      : null;
    return { ok: body !== null, status: body !== null ? 200 : 404, headers: { get: () => null }, json: async () => body };
  };
  const gh = new GitHubConnector(null, fetchFn);
  const r = await gh.workBranches("octo/app");
  assert.equal(r.defaultBranch, "main");
  assert.deepEqual(r.branches.map((b) => b.name), ["cw/bbbb2222", "cw/aaaa1111"], "newest first, odd names dropped");
  assert.equal(r.branches[0]!.pr?.number, 7);
  assert.equal(r.branches[0]!.url, "https://github.com/octo/app/pull/7");
  assert.equal(r.branches[1]!.url, "https://github.com/octo/app/compare/main...cw/aaaa1111?expand=1");
  assert.ok(!urls.some((u) => u.includes("..evil") || u.includes("/../")));

  const merged: FetchFn = async (url) => {
    const body = url.endsWith("/repos/octo/app") ? { default_branch: "main" } : url.includes("matching-refs") ? [{ ref: "refs/heads/cw/aaaa1111" }] : url.includes("/compare/") ? { ahead_by: 0 } : null;
    return { ok: body !== null, status: body ? 200 : 403, headers: { get: () => null }, json: async () => body };
  };
  const r2 = await new GitHubConnector(null, merged).workBranches("octo/app");
  assert.equal(r2.branches.length, 0);
  assert.equal(r2.prsKnown, false, "a token without PR access still lists branches");
});

test("Today API (demo): items, spend, seen, and sample branches mapped to sessions", async () => {
  const srv = await startServer({ port: 0, demo: true, storePath: null });
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(new URL(path, srv.url), { method, headers: { "content-type": "application/json", "x-cw-token": srv.token }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, data: await res.json() as any };
  };
  try {
    const t = await call("GET", "/api/today?tz=360");
    assert.equal(t.status, 200);
    assert.ok(t.data.items.length >= 3, "demo replies wait to be read");
    assert.ok(t.data.spend.total > 0);
    const first = t.data.items[0];
    const st = await call("GET", "/api/state");
    assert.ok(st.data.sessions.find((s: any) => s.id === first.sessionId).attention);
    assert.equal((await call("POST", `/api/sessions/${first.sessionId}/seen`)).status, 200);
    const t2 = await call("GET", "/api/today");
    assert.ok(!t2.data.items.some((x: any) => x.sessionId === first.sessionId));

    const b = await call("GET", "/api/today/branches");
    const api = b.data.projects.find((p: any) => p.repo === "demo-user/payments-api");
    assert.ok(api.branches.length > 0);
    const s = st.data.sessions.find((x: any) => x.id === api.branches[0].sessionId);
    assert.equal(workBranch(s.id), api.branches[0].name);
    assert.equal(b.data.projects.find((p: any) => p.repo === null).branches.length, 0, "project without a repo");
  } finally {
    await srv.close();
  }
});
