import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GitHubConnector, type FetchFn } from "../src/github.ts";
import { claudeCodeItems, coworkItems, projectForFolder, scanCowork } from "../src/outside.ts";
import { pushSnapshot, snapshotFrom, syncedItems, validateSnapshot } from "../src/sync.ts";
import { startServer } from "../src/server.ts";
import { mockSettings } from "../src/mock.ts";
import { isSyncRequest } from "../deploy/cloudflare/forward.ts";
import { verifyAccessJwt, _resetAccessCache } from "../deploy/cloudflare/access.ts";
import type { DiscoveredProject } from "../src/discover.ts";

mockSettings.delayMs = 0;
const iso = (hoursAgo: number) => new Date(Date.now() - hoursAgo * 3_600_000).toISOString();

test("GitHub: other branches ahead of main, claude/ marked as Claude Code on the web; cw/, merged and stale left out", async () => {
  const urls: string[] = [];
  const fetchFn: FetchFn = async (url) => {
    urls.push(url);
    const path = url.replace("https://api.github.com/repos/octo/app", "");
    const body: unknown =
      path === "" ? { default_branch: "main" }
      : path === "/git/matching-refs/heads/" ? ["main", "cw/aaaa1111", "feature/x", "claude/fix-it-abc", "old/thing", "merged/one", "bad..name"].map((n) => ({ ref: `refs/heads/${n}` }))
      : path.startsWith("/pulls") ? [{ number: 9, title: "Fix it", html_url: "https://github.com/octo/app/pull/9", draft: true, head: { ref: "claude/fix-it-abc", repo: { full_name: "octo/app" } } }]
      : path === "/compare/main...claude/fix-it-abc" ? { ahead_by: 3, behind_by: 0, commits: [{ commit: { message: "First\n\nbody", committer: { date: iso(1) } } }] }
      : path === "/compare/main...feature/x" ? { ahead_by: 1, behind_by: 2, commits: [{ commit: { message: "Add x", committer: { date: iso(30) } } }] }
      : path === "/compare/main...old/thing" ? { ahead_by: 1, commits: [{ commit: { message: "ancient", committer: { date: "2020-01-01T00:00:00Z" } } }] }
      : path === "/compare/main...merged/one" ? { ahead_by: 0 }
      : null;
    return { ok: body !== null, status: body !== null ? 200 : 404, headers: { get: () => null }, json: async () => body };
  };
  const r = await new GitHubConnector(null, fetchFn).otherBranches("octo/app");
  assert.deepEqual(r.branches.map((b) => b.name), ["claude/fix-it-abc", "feature/x"]);
  const [c, f] = r.branches as [typeof r.branches[0], typeof r.branches[0]];
  assert.equal(c.origin, "claude-web");
  assert.equal(c.pr?.number, 9);
  assert.equal(c.pr?.title, "Fix it");
  assert.equal(c.lastCommitMessage, "First", "first line only");
  assert.equal(f.origin, "pushed");
  assert.equal(f.url, "https://github.com/octo/app/compare/main...feature/x?expand=1");
  assert.ok(!urls.some((u) => u.includes("cw/aaaa1111") || u.includes("bad..name") || u.includes("main...main")));
});

test("Claude Code sessions: matched to the project folder (any slash or case), own and old ones left out", () => {
  const projects = [{ id: "p1", path: "C:\\Users\\me\\projects\\remediatr", repo: "me/remediatr" }, { id: "p2", path: "C:\\Users\\me\\projects", repo: null }];
  assert.equal(projectForFolder(projects, "c:/users/me/projects/remediatr/src"), "p1", "longest match wins");
  assert.equal(projectForFolder(projects, "C:\\Users\\me\\projects\\other"), "p2");
  assert.equal(projectForFolder(projects, "D:\\elsewhere"), null);
  const now = Date.now();
  const found: DiscoveredProject[] = [{
    path: "C:\\Users\\me\\projects\\remediatr", name: "remediatr", sessionCount: 3, lastModified: now,
    sessions: [
      { sessionId: "a", title: "Fix the scanner", lastModified: now - 3_600_000, createdAt: null, gitBranch: "main", entrypoint: "cli" },
      { sessionId: "mine", title: "wrapper's own", lastModified: now, createdAt: null, gitBranch: null },
      { sessionId: "old", title: "old", lastModified: now - 30 * 86_400_000, createdAt: null, gitBranch: null },
    ],
  }];
  const items = claudeCodeItems(found, projects, new Set(["mine"]), 7, now);
  assert.deepEqual(items.map((x) => x.sessionId), ["a"]);
  assert.equal(items[0]!.projectId, "p1");
  assert.equal(items[0]!.via, "cli");
});

test("Cowork: reads session records only (not working folders), skips archived and old ones", () => {
  const root = mkdtempSync(join(tmpdir(), "cw-cowork-"));
  const dir = join(root, "org-1111", "user-2222");
  mkdirSync(dir, { recursive: true });
  const id = "9f8e7d6c-5b4a-4c3d-9e1f-0a1b2c3d4e5f";
  writeFileSync(join(dir, `local_${id}.json`), JSON.stringify({ sessionId: `local_${id}`, title: "Plan the release", createdAt: Date.now() - 7_200_000, lastActivityAt: Date.now() - 3_600_000, userSelectedFolders: ["C:\\Users\\me\\projects\\remediatr"], initialMessage: "Make a release plan\nwith dates", isArchived: false, systemPrompt: "SECRET-ish" }));
  writeFileSync(join(dir, "local_11111111-2222-3333-4444-555555555555.json"), JSON.stringify({ title: "archived one", lastActivityAt: Date.now(), isArchived: true }));
  const oldFile = join(dir, "local_aaaaaaaa-2222-3333-4444-555555555555.json");
  writeFileSync(oldFile, JSON.stringify({ title: "old one", lastActivityAt: Date.now() - 40 * 86_400_000 }));
  utimesSync(oldFile, new Date("2020-01-01"), new Date("2020-01-01"));
  // The session's working folder, with a file that looks like a record: must not be read.
  mkdirSync(join(dir, "9f8e7d6c", "outputs"), { recursive: true });
  writeFileSync(join(dir, "9f8e7d6c", "outputs", "local_bbbbbbbb-2222-3333-4444-555555555555.json"), JSON.stringify({ title: "inside working folder", lastActivityAt: Date.now() }));
  const { sessions, rootsFound } = scanCowork([root, join(root, "missing")]);
  assert.deepEqual(rootsFound, [root]);
  assert.deepEqual(sessions.map((s) => s.title), ["Plan the release"]);
  assert.equal(sessions[0]!.firstMessage, "Make a release plan with dates");
  assert.ok(!JSON.stringify(sessions).includes("SECRET"), "only the listed fields are kept");
  const items = coworkItems(sessions, [{ id: "p1", path: "C:\\Users\\me\\projects\\remediatr", repo: null }]);
  assert.equal(items[0]!.projectId, "p1");
  assert.equal(items[0]!.source, "cowork");
});

test("sync: the PC sends titles, folders and times only; the dashboard checks and trims it and matches by folder name", async () => {
  const now = Date.now();
  const found: DiscoveredProject[] = [{ path: "C:\\Users\\me\\projects\\remediatr", name: "remediatr", sessionCount: 1, lastModified: now, sessions: [{ sessionId: "cc1", title: "Fix scanner", lastModified: now - 60_000, createdAt: null, gitBranch: "main", entrypoint: "claude-desktop" }] }];
  const cowork = [{ id: "local_x", title: "Plan release", createdAt: null, lastActivityAt: now - 120_000, folders: ["C:\\Users\\me\\projects\\remediatr"], firstMessage: "private first message text", archived: false }];
  const snap = snapshotFrom(found, cowork, new Set(), now);
  assert.equal(snap.sessions.length, 2);
  assert.ok(!JSON.stringify(snap).includes("private first message"), "no chat text is sent");
  assert.deepEqual(Object.keys(snap.sessions[0]!).sort(), ["at", "branch", "folder", "id", "source", "title", "via"]);

  const checked = validateSnapshot({ device: "shock2-laptop", sessions: [
    ...snap.sessions,
    { source: "evil", id: "x", at: iso(0) },
    { source: "cowork", id: "y", at: "not a date" },
    { source: "cowork", id: "z", title: "a\u0000b".padEnd(500, "c"), at: new Date(now + 86_400_000).toISOString() },
  ] }, now);
  assert.equal(checked.sessions.length, 3);
  const z = checked.sessions.find((s) => s.id === "z")!;
  assert.equal(z.title.length, 160);
  assert.ok(!z.title.includes("\u0000"));
  assert.ok(Date.parse(z.at) <= now, "no future times");
  assert.throws(() => validateSnapshot({ sessions: "nope" }));

  // Hosted clone lives in /workspace/remediatr: matched by folder name.
  const items = syncedItems(checked, [{ id: "h1", path: "/workspace/remediatr", repo: "me/remediatr" }]);
  assert.equal(items.filter((x) => x.projectId === "h1").length, 2);
  assert.ok(items.every((x) => x.sessionId === null), "can't continue a PC session from the cloud");
  assert.match(items[0]!.detail, /shock2-laptop/);
});

test("sync push: a redirect means Access didn't take the service token", async () => {
  const cfg = { url: "https://dash.example.com", clientId: "id.access", clientSecret: "s" };
  let sent: { url: string; headers: Record<string, string> } | null = null;
  const ok = await pushSnapshot(cfg, { device: "pc", sentAt: iso(0), sessions: [] }, async (url, init) => { sent = { url, headers: init.headers }; return { status: 200, headers: { get: () => null }, text: async () => "{}" }; });
  assert.match(ok, /sent 0 sessions/);
  assert.equal(sent!.url, "https://dash.example.com/api/outside/sync");
  assert.equal(sent!.headers["cf-access-client-id"], "id.access");
  await assert.rejects(pushSnapshot(cfg, { device: "pc", sentAt: iso(0), sessions: [] }, async () => ({ status: 302, headers: { get: () => "https://team.cloudflareaccess.com/login" }, text: async () => "" })), /Service Auth/);
});

test("Worker: the sync token may only POST the session list; Access check takes only the configured service token", async () => {
  assert.equal(isSyncRequest("POST", "/api/outside/sync"), true);
  assert.equal(isSyncRequest("GET", "/api/outside/sync"), false);
  assert.equal(isSyncRequest("POST", "/api/chat/send"), false);
  assert.equal(isSyncRequest("POST", "/api/outside/sync/"), false);

  _resetAccessCache();
  const kp = await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
  const jwk = await crypto.subtle.exportKey("jwk", kp.publicKey);
  const certs = async () => ({ ok: true, status: 200, json: async () => ({ keys: [{ ...jwk, kid: "k1" }] }) });
  const b64 = (x: string | Uint8Array) => Buffer.from(x).toString("base64url");
  const sign = async (payload: Record<string, unknown>) => {
    const head = b64(JSON.stringify({ alg: "RS256", kid: "k1" })), body = b64(JSON.stringify(payload));
    return `${head}.${body}.${b64(new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", kp.privateKey, new TextEncoder().encode(`${head}.${body}`))))}`;
  };
  const now = Date.now();
  const svc = { iss: "https://team.cloudflareaccess.com", aud: ["aud1"], type: "app", common_name: "abc.access", sub: "", exp: Math.floor(now / 1000) + 600 };
  const cfg = { teamDomain: "team.cloudflareaccess.com", aud: "aud1", allowedEmail: "me@example.com" };
  await assert.rejects(verifyAccessJwt(await sign(svc), cfg, certs, now), /service token isn't allowed/, "no SYNC_CLIENT_ID: no service token gets in");
  assert.deepEqual(await verifyAccessJwt(await sign(svc), { ...cfg, serviceClientId: "abc.access" }, certs, now), { email: "", service: "abc.access" });
  await assert.rejects(verifyAccessJwt(await sign({ ...svc, common_name: "other.access" }), { ...cfg, serviceClientId: "abc.access" }, certs, now), /isn't allowed/);
  await assert.rejects(verifyAccessJwt(await sign({ ...svc, aud: ["other"] }), { ...cfg, serviceClientId: "abc.access" }, certs, now), /different Access application/);
  // A person's login is unchanged.
  assert.deepEqual(await verifyAccessJwt(await sign({ ...svc, common_name: undefined, email: "me@example.com" }), { ...cfg, serviceClientId: "abc.access" }, certs, now), { email: "me@example.com" });
});

test("hosted API: the PC's list arrives without the page token, only through the Worker's sync header, and shows in /api/outside", async () => {
  const ws = mkdtempSync(join(tmpdir(), "cw-outside-ws-"));
  const statePath = join(ws, "..", `state-${Date.now()}.json`);
  const srv = await startServer({ port: 0, demo: false, storePath: statePath, hosted: { workspace: ws, stateUrl: null, monthlyBudgetUSD: 10, upstreamSecret: "s3cret", localStatePath: statePath } });
  const url = (p: string) => new URL(p, srv.url);
  try {
    mkdirSync(join(ws, "remediatr"));
    const p = srv.manager.importProject(join(ws, "remediatr")).project;
    const body = JSON.stringify({ device: "shock2-laptop", sessions: [{ source: "cowork", id: "c1", title: "Plan release", at: iso(1), folder: "C:\\Users\\me\\projects\\remediatr" }] });
    const post = (headers: Record<string, string>, path = "/api/outside/sync") => fetch(url(path), { method: "POST", headers: { "content-type": "application/json", ...headers }, body });
    assert.equal((await post({ "x-cw-service": "sync" })).status, 403, "not through the Worker");
    assert.equal((await post({ "x-cw-upstream": "s3cret" })).status, 401, "no sync header and no page token");
    assert.equal((await post({ "x-cw-upstream": "s3cret", "x-cw-service": "sync" }, "/api/chat/send")).status, 403, "the sync token can't chat");
    const ok = await post({ "x-cw-upstream": "s3cret", "x-cw-service": "sync" });
    assert.equal(ok.status, 200);
    const o = await (await fetch(url("/api/outside"), { headers: { "x-cw-upstream": "s3cret", "x-cw-token": srv.token } })).json() as any;
    assert.equal(o.pc.mode, "synced");
    assert.equal(o.pc.device, "shock2-laptop");
    assert.equal(o.items.length, 1);
    assert.equal(o.items[0].projectId, p.id);
    // Saved: survives a restart.
    srv.manager.flush();
    const raw = JSON.parse((await import("node:fs")).readFileSync(statePath, "utf8"));
    assert.equal(raw.synced.sessions[0].title, "Plan release");
  } finally {
    await srv.close();
  }
});

test("local API: Claude Code and Cowork on this computer, plus GitHub, in one list", async () => {
  const now = Date.now();
  const gh = new GitHubConnector(null, async () => ({ ok: false, status: 404, headers: { get: () => null }, json: async () => null }));
  gh.otherBranches = async () => ({ repo: "me/app", defaultBranch: "main", prsKnown: true, branches: [{ name: "claude/x", aheadBy: 1, behindBy: 0, lastCommitAt: iso(2), lastCommitMessage: "Do x", origin: "claude-web", pr: null, url: "https://github.com/me/app/compare/main...claude/x?expand=1" }] });
  const srv = await startServer({
    port: 0, demo: true, storePath: null, github: gh,
    discover: async () => [{ path: "C:\\dev\\app", name: "app", sessionCount: 1, lastModified: now, sessions: [{ sessionId: "cc1", title: "Terminal work", lastModified: now - 60_000, createdAt: null, gitBranch: "main", entrypoint: "cli" }] }],
    cowork: () => [{ id: "local_1", title: "Cowork task", createdAt: null, lastActivityAt: now - 30_000, folders: ["C:\\dev\\app"], firstMessage: "", archived: false }],
  });
  try {
    const app = srv.manager.createProject("app", "C:\\dev\\app");
    srv.manager.setProjectRepo(app.id, "me/app");
    const o = await (await fetch(new URL("/api/outside?fresh=1", srv.url), { headers: { "x-cw-token": srv.token } })).json() as any;
    const mine = o.items.filter((x: any) => x.projectId === app.id);
    assert.deepEqual(mine.map((x: any) => x.source).sort(), ["claude-code", "claude-web", "cowork"]);
    assert.equal(o.pc.mode, "this-pc");
    assert.equal(o.pc.coworkFound, true);
    const sync = await fetch(new URL("/api/outside/sync", srv.url), { method: "POST", headers: { "x-cw-token": srv.token, "x-cw-service": "sync" }, body: "{}" });
    assert.equal(sync.status, 400, "local mode doesn't take syncs");
  } finally {
    await srv.close();
  }
});
