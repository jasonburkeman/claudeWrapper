import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GitHubConnector, clonePath, cloneCommand, gentleGitCommand, gitExitCode, gitStderr, maskToken, parseRepo, type FetchFn, type GitRunner } from "../src/github.ts";
import { mockSettings } from "../src/mock.ts";
import { startServer } from "../src/server.ts";

mockSettings.delayMs = 0;
const TOKEN = "github_pat_11AAAAAAA0abcdefghijklmnopqrstuvwxyz0123456789";

function fakeGitHub(): { fetchFn: FetchFn; calls: { url: string; auth?: string }[] } {
  const calls: { url: string; auth?: string }[] = [];
  const fetchFn: FetchFn = async (url, init) => {
    calls.push({ url, auth: init?.headers?.authorization });
    const ok = init?.headers?.authorization === `Bearer ${TOKEN}`;
    const body = url.endsWith("/user") ? { login: "octo" } : [{ full_name: "octo/app", name: "app", owner: { login: "octo" }, private: true, default_branch: "main", pushed_at: "2026-12-01T00:00:00Z" }];
    return { ok, status: ok ? 200 : 401, headers: { get: () => null }, json: async () => body };
  };
  return { fetchFn, calls };
}

test("token: saved only to the secrets file with owner-only permissions, reported masked, removable", async () => {
  const file = join(mkdtempSync(join(tmpdir(), "cw-sec-")), "sub", "secrets.json");
  const { fetchFn } = fakeGitHub();
  const gh = new GitHubConnector(file, fetchFn);
  await assert.rejects(gh.connect("nope"), /doesn't look like/);
  await assert.rejects(gh.connect("ghp_" + "x".repeat(36)), /rejected the token/);
  const st = await gh.connect(`  ${TOKEN}\n`);
  assert.equal(st.login, "octo");
  assert.equal(st.tokenHint, maskToken(TOKEN));
  assert.ok(!JSON.stringify(st).includes(TOKEN), "status never carries the token");
  if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.ok(readFileSync(file, "utf8").includes(TOKEN));
  assert.equal(new GitHubConnector(file, fetchFn).status().connected, true, "survives a restart");
  assert.equal((await gh.repos())[0]!.fullName, "octo/app");
  gh.disconnect();
  assert.ok(!readFileSync(file, "utf8").includes(TOKEN), "removed from disk");
  await assert.rejects(gh.repos(), /connect GitHub first/);
});

test("clone: the token goes only into the environment, never the arguments or remote URL", () => {
  const { args, env } = cloneCommand("octo/app", "/tmp/x/app", TOKEN);
  assert.ok(!args.join(" ").includes(TOKEN));
  assert.deepEqual(args, ["clone", "--", "https://github.com/octo/app.git", "/tmp/x/app"]);
  assert.equal(env.GIT_CONFIG_KEY_0, "http.https://github.com/.extraheader");
  assert.equal(env.GIT_CONFIG_VALUE_0, `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${TOKEN}`).toString("base64")}`);
  assert.equal(env.GIT_TERMINAL_PROMPT, "0");
  const pub = cloneCommand("octo/app", "/tmp/x/app", null);
  assert.equal(pub.env.GIT_CONFIG_COUNT, "0");
  assert.equal(pub.env.GIT_CONFIG_VALUE_0, undefined);
});

test("clone: repo input is limited to GitHub owner/name", () => {
  assert.equal(parseRepo("https://github.com/octo/app.git"), "octo/app");
  assert.equal(parseRepo("github.com/octo/app/"), "octo/app");
  assert.equal(parseRepo("octo/app"), "octo/app");
  for (const bad of ["file:///etc/passwd", "git@github.com:octo/app.git", "https://evil.com/octo/app", "--upload-pack=x/y", "octo/../etc", "https://github.com/octo", "octo/app; rm -rf /"]) {
    assert.throws(() => parseRepo(bad), /use a GitHub repo/, bad);
  }
});

test("clone: target folder is a plain name directly inside the chosen folder", () => {
  const parent = mkdtempSync(join(tmpdir(), "cw-clone-"));
  assert.equal(clonePath(parent, "app"), join(parent, "app"));
  for (const bad of ["..", ".", "../x", "a/b", "a\\b", "C:x", "-rf", "", "name.", "con"]) {
    assert.throws(() => clonePath(parent, bad), undefined, bad);
  }
});

test("clone: refuses an existing folder, runs git once, then adds the project", async () => {
  const parent = mkdtempSync(join(tmpdir(), "cw-clone-"));
  mkdirSync(join(parent, "taken"));
  const runs: { args: string[]; env: NodeJS.ProcessEnv }[] = [];
  const git: GitRunner = async (args, env) => { runs.push({ args, env }); mkdirSync(args[3]!); return { code: 0, stderr: "" }; };
  const { fetchFn } = fakeGitHub();
  const gh = new GitHubConnector(null, fetchFn, git);
  await assert.rejects(gh.clone("octo/app", parent, "taken"), /already exists/);
  await assert.rejects(gh.clone("octo/app", join(parent, "missing")), /folder not found/);
  assert.equal(runs.length, 0);

  const srv = await startServer({ port: 0, demo: false, storePath: null, github: gh, discover: async () => [] });
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(new URL(path, srv.url), { method, headers: { "content-type": "application/json", "x-cw-token": srv.token }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, data: (await res.json()) as any };
  };
  try {
    assert.equal((await call("GET", "/api/connectors")).data.github.connected, false);
    const con = await call("POST", "/api/connectors/github", { token: TOKEN });
    assert.equal(con.status, 200);
    assert.ok(!JSON.stringify(con.data).includes(TOKEN));
    assert.ok(!JSON.stringify((await call("GET", "/api/connectors")).data).includes(TOKEN));
    const r = await call("POST", "/api/clone", { repo: "octo/app", parentDir: parent });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    assert.equal(r.data.clonedTo, join(parent, "app"));
    assert.equal(r.data.project.path, join(parent, "app"));
    assert.equal(runs.length, 1);
    assert.ok(runs[0]!.env.GIT_CONFIG_VALUE_0?.startsWith("AUTHORIZATION: basic "));
    assert.equal((await call("POST", "/api/clone", { repo: "octo/app", parentDir: parent })).status, 409, "second clone hits the existing folder");
    assert.equal((await call("DELETE", "/api/connectors/github")).data.connected, false);
  } finally {
    await srv.close();
  }
});

test("clone: a real git clone leaves no token in .git/config", { skip: !process.env.CW_NETWORK_TESTS && "set CW_NETWORK_TESTS=1 to run" }, async () => {
  const parent = mkdtempSync(join(tmpdir(), "cw-real-"));
  const gh = new GitHubConnector(null, fakeGitHub().fetchFn);
  await gh.connect(TOKEN); // a fake token: GitHub refuses it, so this also exercises the public retry
  const r = await gh.clone("octocat/Hello-World", parent);
  const cfg = readFileSync(join(r.path, ".git", "config"), "utf8");
  assert.ok(!cfg.includes(TOKEN) && !cfg.includes("extraheader") && !cfg.includes("x-access-token"));
});

test("hosted clones are shallow (latest commit only); local clones keep full history", async () => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { GitHubConnector, ManagedGitHub } = await import("../src/github.ts");
  const dir = mkdtempSync(join(tmpdir(), "cw-shallow-"));
  const seen: string[][] = [];
  const git = async (args: string[]) => { seen.push(args); return { code: 0, stderr: "" }; };
  await new ManagedGitHub(undefined, git).clone("owner/big", dir);
  assert.deepEqual(seen[0]!.slice(0, 4), ["clone", "--depth", "1", "--no-tags"]);
  await new GitHubConnector(null, undefined, git).clone("owner/big", dir, "full");
  assert.equal(seen[1]![0], "clone");
  assert.ok(!seen[1]!.includes("--depth"));
});

test("gentle git: nice -n 19 on Linux, plain git on Windows (which has no nice)", () => {
  const [linuxCmd, linuxArgs] = gentleGitCommand(["status"], "linux");
  assert.equal(linuxCmd, "nice");
  assert.deepEqual(linuxArgs.slice(0, 3), ["-n", "19", "git"]);
  assert.equal(linuxArgs.at(-1), "status");
  assert.ok(linuxArgs.includes("pack.threads=1"), "one-thread config kept");
  const [winCmd, winArgs] = gentleGitCommand(["status"], "win32");
  assert.equal(winCmd, "git");
  assert.equal(winArgs.at(-1), "status");
  assert.ok(winArgs.includes("pack.threads=1"), "one-thread config kept on Windows too");
});

test("git that never started reports why, not 'unknown error'", () => {
  const notStarted = Object.assign(new Error("spawn nice ENOENT"), { code: "ENOENT" });
  assert.equal(gitExitCode(notStarted), 1);
  assert.equal(gitStderr(notStarted, ""), "spawn nice ENOENT");
  const failed = Object.assign(new Error("Command failed"), { code: 128 });
  assert.equal(gitExitCode(failed), 128);
  assert.equal(gitStderr(failed, "fatal: not a git repository\n"), "fatal: not a git repository\n", "git's own stderr wins");
  assert.equal(gitExitCode(null), 0);
});
