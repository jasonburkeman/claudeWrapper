import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GitHubConnector, type FetchFn } from "../src/github.ts";
import { mockSettings } from "../src/mock.ts";
import { accountRepos, startServer } from "../src/server.ts";

mockSettings.delayMs = 0;
const TOKEN = "github_pat_11AAAAAAA0abcdefghijklmnopqrstuvwxyz0123456789";

// Three repos; "octo/old" was pushed long ago. octo/web has two claude/ branches, octo/broken's refs call fails.
function fake(): { fetchFn: FetchFn; urls: string[] } {
  const urls: string[] = [];
  const fetchFn: FetchFn = async (url) => {
    urls.push(url);
    const j = (status: number, body: unknown) => ({ ok: status === 200, status, headers: { get: () => null }, json: async () => body });
    if (url.endsWith("/user")) return j(200, { login: "octo" });
    if (url.includes("/user/repos")) return j(200, [
      { full_name: "octo/old", name: "old", owner: { login: "octo" }, private: false, pushed_at: "2025-01-01T00:00:00Z" },
      { full_name: "octo/web", name: "web", owner: { login: "octo" }, private: true, description: "site", pushed_at: "2026-12-10T00:00:00Z" },
      { full_name: "octo/broken", name: "broken", owner: { login: "octo" }, private: false, pushed_at: "2026-12-05T00:00:00Z" },
    ]);
    if (url.endsWith("/repos/octo/web/git/matching-refs/heads/claude/")) return j(200, [{ ref: "refs/heads/claude/a" }, { ref: "refs/heads/claude/b" }]);
    if (url.endsWith("/repos/octo/old/git/matching-refs/heads/claude/")) return j(200, []);
    return j(500, {});
  };
  return { fetchFn, urls };
}

test("accountRepos: newest push first, claude/ branch counts for the newest few, failures become null", async () => {
  const { fetchFn, urls } = fake();
  const gh = new GitHubConnector(null, fetchFn);
  await gh.connect(TOKEN);
  const r = await accountRepos(gh, 2);
  assert.deepEqual(r.map((x) => x.fullName), ["octo/web", "octo/broken", "octo/old"]);
  assert.equal(r[0]!.claudeBranches, 2);
  assert.equal(r[1]!.claudeBranches, null, "GitHub error: unknown, not zero");
  assert.equal(r[2]!.claudeBranches, null, "past the check limit: not checked");
  assert.ok(!urls.some((u) => u.includes("/repos/octo/old/")), "no call beyond the limit");
  assert.ok(urls.every((u) => u.startsWith("https://api.github.com/")), "only GitHub's API is called");
});

test("GET /api/account-repos: says when GitHub isn't connected, hides repos that are already projects, caches", async () => {
  const { fetchFn, urls } = fake();
  const gh = new GitHubConnector(null, fetchFn, async (args) => {
    const { mkdirSync } = await import("node:fs");
    mkdirSync(args[args.length - 1]!, { recursive: true });
    return { code: 0, stderr: "" };
  });
  const parent = mkdtempSync(join(tmpdir(), "cw-acct-"));
  const srv = await startServer({ port: 0, demo: false, storePath: null, github: gh, discover: async () => [] });
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(new URL(path, srv.url), { method, headers: { "content-type": "application/json", "x-cw-token": srv.token }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, data: (await res.json()) as any };
  };
  try {
    const off = await call("GET", "/api/account-repos");
    assert.equal(off.status, 200);
    assert.equal(off.data.connected, false);
    assert.deepEqual(off.data.repos, []);
    await call("POST", "/api/connectors/github", { token: TOKEN });
    const on = await call("GET", "/api/account-repos");
    assert.equal(on.data.connected, true);
    assert.equal(on.data.login, "octo");
    assert.deepEqual(on.data.repos.map((r: any) => r.fullName), ["octo/web", "octo/broken", "octo/old"]);
    assert.ok(!JSON.stringify(on.data).includes(TOKEN), "token never returned");
    const listCalls = urls.filter((u) => u.includes("/user/repos")).length;
    const c = await call("POST", "/api/clone", { repo: "octo/web", parentDir: parent });
    assert.equal(c.status, 201, JSON.stringify(c.data));
    const after = await call("GET", "/api/account-repos");
    assert.deepEqual(after.data.repos.map((r: any) => r.fullName), ["octo/broken", "octo/old"], "cloned repo is a project now");
    assert.equal(urls.filter((u) => u.includes("/user/repos")).length, listCalls, "served from cache");
    await call("GET", "/api/account-repos?refresh=1");
    assert.equal(urls.filter((u) => u.includes("/user/repos")).length, listCalls + 1, "refresh asks GitHub again");
  } finally {
    await srv.close();
  }
});
