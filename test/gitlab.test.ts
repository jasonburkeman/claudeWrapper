import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GitHubConnector, type FetchFn, type GitRunner } from "../src/github.ts";
import { GitLabConnector, gitlabCloneCommand, networkError, normalizeBaseUrl, parseGitLabRepo } from "../src/gitlab.ts";
import { SecretStore } from "../src/secrets.ts";
import { mockSettings } from "../src/mock.ts";
import { cloneProvider, startServer } from "../src/server.ts";

mockSettings.delayMs = 0;
const TOKEN = "glpat-AbCdEfGhIjKlMnOpQrSt";
const GH_TOKEN = "github_pat_11AAAAAAA0abcdefghijklmnopqrstuvwxyz0123456789";
const BASIC = Buffer.from(`oauth2:${TOKEN}`).toString("base64");

type Call = { url: string; headers: Record<string, string> };
function fakeGitLab(opts: { base?: string; scopes?: string[]; projects?: unknown[]; selfStatus?: number } = {}): { fetchFn: FetchFn; calls: Call[] } {
  const base = opts.base ?? "https://gitlab.com";
  const calls: Call[] = [];
  const fetchFn: FetchFn = async (url, init) => {
    calls.push({ url, headers: init?.headers ?? {} });
    const j = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, headers: { get: () => null }, json: async () => body });
    if (!url.startsWith(`${base}/api/v4/`)) return j(404, {});
    if (init?.headers?.["private-token"] !== TOKEN) return j(401, { message: "401 Unauthorized" });
    if (url.endsWith("/user")) return j(200, { username: "bart" });
    if (url.endsWith("/personal_access_tokens/self")) return j(opts.selfStatus ?? 200, { scopes: opts.scopes ?? ["read_api", "read_repository"] });
    if (url.includes("/projects?")) {
      const page = Number(new URL(url).searchParams.get("page"));
      return j(200, page === 1 ? (opts.projects ?? [
        { path_with_namespace: "acme/platform/billing", path: "billing", description: "Billing", default_branch: "main", last_activity_at: "2026-12-15T00:00:00Z" },
        { path_with_namespace: "bart/notes", path: "notes", description: "", default_branch: "trunk", last_activity_at: "2026-12-01T00:00:00Z", visibility: "public" },
        { path_with_namespace: "../evil", path: "evil" },
      ]) : []);
    }
    return j(404, {});
  };
  return { fetchFn, calls };
}

test("base URL: https only, no credentials, keeps a sub-path, defaults to gitlab.com", () => {
  assert.equal(normalizeBaseUrl(""), "https://gitlab.com");
  assert.equal(normalizeBaseUrl("gitlab.example.com/"), "https://gitlab.example.com");
  assert.equal(normalizeBaseUrl("https://Git.Example.com:8443/gitlab/"), "https://git.example.com:8443/gitlab");
  assert.throws(() => normalizeBaseUrl("http://gitlab.internal"), /https/);
  assert.throws(() => normalizeBaseUrl("https://u:p@gitlab.com"), /user name/);
  assert.throws(() => normalizeBaseUrl("https://gitlab.com/?x=1"), /\?/);
  assert.throws(() => normalizeBaseUrl("ftp://gitlab.com"), /https/);
});

test("repo input: GitLab paths and URLs on the connected server only", () => {
  assert.equal(parseGitLabRepo("group/name"), "group/name");
  assert.equal(parseGitLabRepo("https://gitlab.com/acme/platform/billing.git"), "acme/platform/billing");
  assert.equal(parseGitLabRepo("gitlab.com/acme/platform/billing/-/tree/main"), "acme/platform/billing");
  assert.equal(parseGitLabRepo("https://www.gitlab.com/a/b/"), "a/b");
  assert.equal(parseGitLabRepo("https://git.corp.example/gitlab/team/app", "https://git.corp.example/gitlab"), "team/app");
  assert.equal(parseGitLabRepo("git.corp.example/gitlab/team/app.git", "https://git.corp.example/gitlab"), "team/app");
  const bad: [string, string?][] = [
    ["https://evil.example/a/b"], ["https://github.com/a/b"], ["http://gitlab.com/a/b"], ["git@gitlab.com:a/b.git"],
    ["file:///etc/passwd"], ["a"], ["a/../b"], ["--upload-pack=x/y"], ["a/b; rm -rf /"], ["https://user:pw@gitlab.com/a/b"],
    ["https://git.corp.example/other/team/app", "https://git.corp.example/gitlab"], ["a/b."],
  ];
  for (const [input, base] of bad) assert.throws(() => parseGitLabRepo(input, base), undefined, input);
});

test("connect: token checked with the server, saved 0600 next to the GitHub one, only a hint comes back", async () => {
  const file = join(mkdtempSync(join(tmpdir(), "cw-gl-")), "sub", "secrets.json");
  const store = new SecretStore(file);
  const { fetchFn, calls } = fakeGitLab({ base: "https://git.corp.example/gitlab" });
  const gl = new GitLabConnector(store, fetchFn);
  await assert.rejects(gl.connect("short"), /doesn't look like/);
  await assert.rejects(gl.connect("glpat-wrongwrongwrongwrong", "https://git.corp.example/gitlab"), /rejected the token/);
  await assert.rejects(gl.connect(TOKEN, "http://git.corp.example/gitlab"), /https/);
  const st = await gl.connect(` ${TOKEN}\n`, "git.corp.example/gitlab/");
  assert.equal(st.login, "bart");
  assert.equal(st.baseUrl, "https://git.corp.example/gitlab");
  assert.ok(!JSON.stringify(st).includes(TOKEN));
  assert.ok(calls.every((c) => c.url.startsWith("https://git.corp.example/gitlab/api/v4/")), "token only goes to the configured server");
  assert.ok(calls.every((c) => !c.url.includes(TOKEN)), "never in a URL");
  if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o600);
  // GitHub and GitLab share the file; removing one keeps the other.
  const gh = new GitHubConnector(store, async (url, init) => ({ ok: init?.headers?.authorization === `Bearer ${GH_TOKEN}`, status: 200, headers: { get: () => null }, json: async () => ({ login: "octo" }) }));
  await gh.connect(GH_TOKEN);
  assert.equal(new GitLabConnector(file, fetchFn).status().connected, true, "survives a restart and the GitHub save");
  gl.disconnect();
  const disk = readFileSync(file, "utf8");
  assert.ok(!disk.includes(TOKEN) && disk.includes(GH_TOKEN));
  assert.equal(gh.status().connected, true);
});

test("connect: says which scope is missing; older servers without /self still connect", async () => {
  const { fetchFn } = fakeGitLab({ scopes: ["read_api"] });
  await assert.rejects(new GitLabConnector(null, fetchFn).connect(TOKEN), /missing the read_repository scope/);
  const none = fakeGitLab({ scopes: ["read_user"] });
  await assert.rejects(new GitLabConnector(null, none.fetchFn).connect(TOKEN), /read_api and read_repository scopes/);
  const api = fakeGitLab({ scopes: ["api"] });
  assert.equal((await new GitLabConnector(null, api.fetchFn).connect(TOKEN)).connected, true);
  const old = fakeGitLab({ selfStatus: 404 });
  assert.equal((await new GitLabConnector(null, old.fetchFn).connect(TOKEN)).connected, true);
});

test("repos: member projects, newest activity first, odd paths dropped, private unless known public", async () => {
  const { fetchFn, calls } = fakeGitLab();
  const gl = new GitLabConnector(null, fetchFn);
  await assert.rejects(gl.repos(), /connect GitLab first/);
  await gl.connect(TOKEN);
  const r = await gl.repos();
  assert.deepEqual(r.map((x) => x.fullName), ["acme/platform/billing", "bart/notes"]);
  assert.deepEqual(r[0], { provider: "gitlab", fullName: "acme/platform/billing", name: "billing", owner: "acme/platform", private: true, description: "Billing", defaultBranch: "main", updatedAt: "2026-12-15T00:00:00Z", cloneUrl: "https://gitlab.com/acme/platform/billing.git", webUrl: "https://gitlab.com/acme/platform/billing" });
  assert.equal(r[1]!.private, false);
  assert.equal(r[1]!.description, null);
  const list = calls.find((c) => c.url.includes("/projects?"))!;
  assert.match(list.url, /membership=true/);
  assert.match(list.url, /order_by=last_activity_at/);
  assert.equal(calls.filter((c) => c.url.includes("/projects?")).length, 1, "short page: no second request");
});

test("clone command: token only in the environment, header scoped to the server, clean remote URL", () => {
  const { args, env } = gitlabCloneCommand("https://git.corp.example/gitlab", "team/app", "/tmp/x/app", TOKEN);
  assert.deepEqual(args, ["clone", "--", "https://git.corp.example/gitlab/team/app.git", "/tmp/x/app"]);
  assert.ok(!args.join(" ").includes(TOKEN));
  assert.equal(env.GIT_CONFIG_KEY_0, "http.https://git.corp.example/gitlab/.extraheader");
  assert.equal(env.GIT_CONFIG_VALUE_0, `Authorization: Basic ${BASIC}`);
  assert.equal(env.GIT_CONFIG_KEY_1, "credential.helper");
  assert.equal(env.GIT_TERMINAL_PROMPT, "0");
  assert.equal(gitlabCloneCommand("https://gitlab.com", "a/b", "/t", null).env.GIT_CONFIG_COUNT, "0");
});

test("clone: refuses existing folders, never shows the token, explains certificate errors", async () => {
  const parent = mkdtempSync(join(tmpdir(), "cw-glc-"));
  mkdirSync(join(parent, "taken"));
  let stderr = "";
  const runs: string[][] = [];
  const git: GitRunner = async (args) => {
    runs.push(args);
    if (stderr) return { code: 128, stderr };
    mkdirSync(args[3]!);
    return { code: 0, stderr: "" };
  };
  const { fetchFn } = fakeGitLab();
  const gl = new GitLabConnector(null, fetchFn, git);
  await gl.connect(TOKEN);
  await assert.rejects(gl.clone("acme/app", parent, "taken"), /already exists/);
  const ok = await gl.clone("https://gitlab.com/acme/platform/billing", parent);
  assert.deepEqual(ok, { path: join(parent, "billing"), fullName: "acme/platform/billing" });
  stderr = `fatal: unable to access 'https://gitlab.com/x/y.git/': header Authorization: Basic ${BASIC} token ${TOKEN}\nremote: HTTP Basic: Access denied\n`;
  const e1 = await gl.clone("acme/other", parent).catch((e) => e as Error);
  assert.ok(e1 instanceof Error && !e1.message.includes(TOKEN) && !e1.message.includes(BASIC), String(e1));
  assert.equal(runs.length, 3, "auth failure: one retry without the token (public projects)");
  assert.equal(runs[2]!.length, 4);
  stderr = "fatal: unable to access 'https://gitlab.com/a/b.git/': SSL certificate problem: self-signed certificate in certificate chain\n";
  await assert.rejects(gl.clone("acme/third", parent), /doesn't trust.*NODE_EXTRA_CA_CERTS.*http\.sslCAInfo/s);
  assert.equal(runs.length, 4, "certificate error: no retry, and never with TLS checks off");
  assert.ok(runs.every((a) => !a.some((x) => /sslVerify|insecure/i.test(x))));
});

test("network errors: self-signed and unknown hosts get a clear message, never a bypass", async () => {
  const tlsFetch: FetchFn = async () => { throw Object.assign(new TypeError("fetch failed"), { cause: { code: "SELF_SIGNED_CERT_IN_CHAIN" } }); };
  await assert.rejects(new GitLabConnector(null, tlsFetch).connect(TOKEN, "https://gitlab.internal"), /gitlab\.internal uses a certificate this computer doesn't trust.*NODE_EXTRA_CA_CERTS/s);
  assert.match(networkError({ cause: { code: "ENOTFOUND" } }, "https://gitlab.internal").message, /can't find gitlab\.internal.*VPN/);
  assert.match(networkError({ cause: { code: "ECONNREFUSED" } }, "https://gitlab.internal").message, /can't reach/);
});

test("clone routing: GitLab addresses go to GitLab, bare owner/name stays GitHub, other hosts are refused", async () => {
  const { fetchFn } = fakeGitLab({ base: "https://git.corp.example" });
  const gl = new GitLabConnector(null, fetchFn);
  assert.equal(cloneProvider("octo/app", "", gl), "github");
  assert.equal(cloneProvider("https://github.com/octo/app", "", gl), "github");
  assert.equal(cloneProvider("https://gitlab.com/a/b", "", gl), "gitlab");
  assert.equal(cloneProvider("gitlab.com/a/b", "", gl), "gitlab");
  assert.equal(cloneProvider("a/b", "gitlab", gl), "gitlab");
  assert.throws(() => cloneProvider("https://git.corp.example/a/b", "", gl), /isn't GitHub or your GitLab server/);
  await gl.connect(TOKEN, "https://git.corp.example");
  assert.equal(cloneProvider("https://git.corp.example/a/b", "", gl), "gitlab");
  assert.throws(() => cloneProvider("https://bitbucket.org/a/b", "", gl), /isn't GitHub/);
  assert.equal(cloneProvider("https://gitlab.com/a/b", "", null), "github", "hosted: GitHub only, whose parser then refuses it");
  assert.throws(() => cloneProvider("a/b", "gitlab", null), /hosted/);
});

test("server: connect, list in the picker beside GitHub, clone a GitLab URL, then it drops off the list", async () => {
  const { fetchFn } = fakeGitLab();
  const gitRuns: { args: string[]; env: NodeJS.ProcessEnv }[] = [];
  const gl = new GitLabConnector(null, fetchFn, async (args, env) => { gitRuns.push({ args, env }); mkdirSync(args[3]!); return { code: 0, stderr: "" }; });
  const parent = mkdtempSync(join(tmpdir(), "cw-gls-"));
  const srv = await startServer({ port: 0, demo: false, storePath: null, gitlab: gl, discover: async () => [] });
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(new URL(path, srv.url), { method, headers: { "content-type": "application/json", "x-cw-token": srv.token }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, data: (await res.json()) as any };
  };
  try {
    const before = await call("GET", "/api/account-repos");
    assert.equal(before.data.connected, false, "GitHub not connected");
    assert.equal(before.data.gitlab.connected, false);
    const con = await call("POST", "/api/connectors/gitlab", { token: TOKEN });
    assert.equal(con.status, 200, JSON.stringify(con.data));
    const c = await call("GET", "/api/connectors");
    assert.equal(c.data.gitlab.login, "bart");
    const acct = await call("GET", "/api/account-repos");
    assert.deepEqual(acct.data.gitlab.repos.map((r: any) => r.fullName), ["acme/platform/billing", "bart/notes"]);
    assert.ok(!JSON.stringify(acct.data).includes(TOKEN) && !JSON.stringify(c.data).includes(TOKEN));
    const cl = await call("POST", "/api/clone", { repo: "https://gitlab.com/acme/platform/billing.git", parentDir: parent });
    assert.equal(cl.status, 201, JSON.stringify(cl.data));
    assert.equal(cl.data.provider, "gitlab");
    assert.equal(cl.data.project.remote.url, "https://gitlab.com/acme/platform/billing");
    assert.equal(cl.data.project.repo ?? null, null, "not mistaken for a GitHub repo");
    assert.equal(gitRuns[0]!.args[2], "https://gitlab.com/acme/platform/billing.git");
    const after = await call("GET", "/api/account-repos");
    assert.deepEqual(after.data.gitlab.repos.map((r: any) => r.fullName), ["bart/notes"]);
    const bad = await call("POST", "/api/clone", { repo: "https://evil.example/a/b", parentDir: parent });
    assert.equal(bad.status, 400);
    assert.ok(!JSON.stringify(bad.data).includes(TOKEN));
    const off = await call("DELETE", "/api/connectors/gitlab");
    assert.equal(off.data.connected, false);
  } finally {
    await srv.close();
  }
});

test("hosted: no GitLab connector (the Worker only injects a GitHub token)", async () => {
  const ws = mkdtempSync(join(tmpdir(), "cw-glh-"));
  const srv = await startServer({ port: 0, demo: false, storePath: null, hosted: { workspace: ws, monthlyBudgetUSD: 10 } as never, github: new GitHubConnector(null), discover: async () => [] });
  try {
    const res = await fetch(new URL("/api/connectors", srv.url), { headers: { "x-cw-token": srv.token } });
    assert.equal(((await res.json()) as any).gitlab, null);
  } finally {
    await srv.close();
  }
});
