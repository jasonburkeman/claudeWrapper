import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import type { Options, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { SessionManager } from "../src/manager.ts";
import type { QueryFn } from "../src/session.ts";
import { insideWorkspace, pushWork, recapFromMessages, resumeWorkBranch, stateUploader, workBranch, type HostedConfig } from "../src/hosted.ts";
import { startServer } from "../src/server.ts";
import { verifyAccessJwt, _resetAccessCache } from "../deploy/cloudflare/access.ts";

/** A query() that answers every message and records what it was sent. */
function recording(sent: string[]): QueryFn {
  return ({ prompt }: { prompt: AsyncIterable<SDKUserMessage>; options?: Options }) => {
    async function* gen() {
      for await (const m of prompt) {
        sent.push(String(m.message.content));
        yield { type: "assistant", parent_tool_use_id: null, session_id: "s1", message: { content: [{ type: "text", text: "done" }], usage: { input_tokens: 1, output_tokens: 1 } } };
        yield { type: "result", subtype: "success", is_error: false, result: "done", session_id: "s1", total_cost_usd: 0.01, modelUsage: {} };
      }
    }
    return Object.assign(gen(), { interrupt: async () => {}, setModel: async () => {}, applyFlagSettings: async () => {} }) as never;
  };
}

// Git on Windows usually has core.autocrlf=true globally, which turns "one\n" into "one\r\n" on
// checkout. These tests are about branches, not line endings: turn it off for every git they start.
process.env.GIT_CONFIG_COUNT = "1";
process.env.GIT_CONFIG_KEY_0 = "core.autocrlf";
process.env.GIT_CONFIG_VALUE_0 = "false";
const text = (path: string) => readFileSync(path, "utf8").replace(/\r\n/g, "\n");

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" } });

test("workspace check: only the workspace and folders inside it", () => {
  assert.equal(insideWorkspace("/workspace", "/workspace"), true);
  assert.equal(insideWorkspace("/workspace", "/workspace/app"), true);
  assert.equal(insideWorkspace("/workspace", "/workspace/../etc"), false);
  assert.equal(insideWorkspace("/workspace", "/workspace2"), false);
  assert.equal(insideWorkspace("/workspace", ""), false);
});

test("pushWork commits Claude's changes to cw/<session> with no chat text, and skips when nothing changed", async () => {
  const root = mkdtempSync(join(tmpdir(), "cw-push-"));
  const remote = join(root, "remote.git");
  git(root, "init", "-q", "--bare", remote);
  const seed = join(root, "seed");
  git(root, "clone", "-q", remote, seed);
  writeFileSync(join(seed, "a.txt"), "one\n");
  git(seed, "add", "-A");
  git(seed, "commit", "-q", "-m", "init");
  git(seed, "push", "-q", "origin", "HEAD");
  const work = join(root, "work");
  git(root, "clone", "-q", remote, work);

  assert.equal(await pushWork(work, "abcdef12-3456", 1), null, "nothing changed yet");
  writeFileSync(join(work, "a.txt"), "two\n");
  const r = await pushWork(work, "abcdef12-3456", 2);
  assert.ok(r?.ok, r?.note);
  assert.match(r!.note, /cw\/abcdef12/);
  const log = git(remote, "log", "-1", "--format=%s", "cw/abcdef12");
  assert.equal(log.trim(), "claudeWrapper: session abcdef12, turn 2");
  assert.equal(await pushWork(work, "abcdef12-3456", 3), null, "already pushed");
  assert.equal(workBranch("../../evil"), "cw/evil");
});

test("recap keeps the newest messages within the budget and skips system notes", () => {
  const msgs = [
    { role: "user", text: "first question" },
    { role: "system", text: "Switched up" },
    { role: "assistant", text: "first answer" },
    { role: "user", text: "x".repeat(50) },
  ];
  const r = recapFromMessages(msgs, 80);
  assert.match(r, /server restarted/);
  assert.match(r, /User: x{50}/);
  assert.doesNotMatch(r, /Switched up/);
  assert.doesNotMatch(r, /first question/, "older messages are dropped when over budget");
  assert.equal(recapFromMessages([]), "");
});

test("hosted manager: chat is saved, a restart continues from a recap, spend cap and workspace are enforced", async () => {
  const ws = mkdtempSync(join(tmpdir(), "cw-ws-"));
  mkdirSync(join(ws, "app"));
  const store = join(mkdtempSync(join(tmpdir(), "cw-st-")), "state.json");
  let flushed = 0;
  const pushed: string[] = [];
  const hosted = {
    workspace: ws, monthlyBudgetUSD: 0.015, onFlush: () => { flushed += 1; },
    afterTurn: async (_d: string, id: string, turn: number) => { pushed.push(`${id}:${turn}`); return { ok: true, note: `Changes pushed to ${workBranch(id)}` }; },
    recap: (m: { role: string; text: string }[]) => recapFromMessages(m),
  };
  const sent: string[] = [];
  const m1 = new SessionManager(recording(sent), store, { validatePaths: true, hosted });
  assert.throws(() => m1.createProject("x", tmpdir()), /projects live in/);
  const p = m1.createProject("app", join(ws, "app"));
  const s = m1.createSession(p.id);
  await m1.send(s.id, "please add a readme");
  m1.flush();
  await m1.closeAll();
  assert.ok(flushed > 0);
  assert.equal(pushed.length, 1);
  const saved = JSON.parse(readFileSync(store, "utf8"));
  assert.ok(saved.sessions[0].messages.some((x: { text: string }) => x.text === "please add a readme"), "chat text is saved in hosted mode");
  assert.ok(saved.sessions[0].messages.some((x: { text: string }) => /Changes pushed to cw\//.test(x.text)));

  // "Restart": a new manager loads the saved state; Claude Code's conversation is gone.
  const sent2: string[] = [];
  const m2 = new SessionManager(recording(sent2), store, { validatePaths: true, hosted: { ...hosted, monthlyBudgetUSD: 100 } });
  assert.equal(m2.session(s.id).claudeSessionId, null);
  await m2.send(s.id, "now add tests");
  assert.match(sent2[0]!, /<handoff-summary>[\s\S]*please add a readme[\s\S]*<\/handoff-summary>[\s\S]*now add tests/);
  await m2.closeAll();

  // Over the monthly cap: refused up front.
  const m3 = new SessionManager(recording([]), store, { validatePaths: true, hosted });
  assert.throws(() => m3.precheck(s.id), (e: Error & { status?: number }) => e.status === 402 && /monthly cap/.test(e.message));
  await m3.closeAll();
});

test("state uploader sends the newest state and coalesces bursts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cw-up-"));
  const cfg: HostedConfig = { workspace: dir, stateUrl: "http://state.test/state", monthlyBudgetUSD: 1, upstreamSecret: null, localStatePath: join(dir, "s.json") };
  const bodies: string[] = [];
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => { release = r; });
  const up = stateUploader(cfg, async (_u, init) => { bodies.push(init?.body ?? ""); if (bodies.length === 1) await gate; return { ok: true, status: 204, text: async () => "" }; });
  writeFileSync(cfg.localStatePath, "1");
  up.push();
  writeFileSync(cfg.localStatePath, "2"); up.push();
  writeFileSync(cfg.localStatePath, "3"); up.push();
  release();
  await up.drain();
  assert.deepEqual(bodies, ["1", "3"]);
});

test("hosted server: only requests carrying the Worker's secret get in; browsing stays in the workspace", async () => {
  const ws = mkdtempSync(join(tmpdir(), "cw-hs-"));
  const statePath = join(mkdtempSync(join(tmpdir(), "cw-hs-st-")), "state.json");
  const srv = await startServer({ port: 0, demo: false, storePath: statePath, hosted: { workspace: ws, stateUrl: null, monthlyBudgetUSD: 10, upstreamSecret: "s3cret", localStatePath: statePath } });
  const url = (p: string) => new URL(p, srv.url);
  try {
    assert.equal((await fetch(url("/healthz"))).status, 200);
    assert.equal((await fetch(url("/"))).status, 403);
    const page = await fetch(url("/"), { headers: { "x-cw-upstream": "s3cret" } });
    assert.equal(page.status, 200);
    assert.match(await page.text(), /hosted/);
    const h = { "x-cw-upstream": "s3cret", "x-cw-token": srv.token };
    assert.equal((await fetch(url("/api/folders?path=/etc"), { headers: h })).status, 403);
    const f = await (await fetch(url("/api/folders"), { headers: h })).json() as { path: string };
    assert.equal(f.path, ws);
    const d = await (await fetch(url("/api/discover"), { headers: h })).json() as { projects: unknown[] };
    assert.deepEqual(d.projects, []);
    const st = await (await fetch(url("/api/state"), { headers: h })).json() as { mode: string; hosted: { monthlyBudgetUSD: number } };
    assert.equal(st.mode, "hosted");
    assert.equal(st.hosted.monthlyBudgetUSD, 10);
    // The Worker passes the signed-in email; the app shows it next to Sign out.
    const who = await (await fetch(url("/api/state"), { headers: { ...h, "x-cw-user": "owner@example.com" } })).json() as { hosted: { user: string | null } };
    assert.equal(who.hosted.user, "owner@example.com");
    const c = await (await fetch(url("/api/connectors/github"), { method: "POST", headers: { ...h, "content-type": "application/json" }, body: JSON.stringify({ token: "x".repeat(30) }) })).json() as { error: string };
    assert.match(c.error, /Cloudflare secret/);
  } finally {
    await srv.close();
  }
});

test("hosted server: the page token survives a container restart, so open tabs keep working", async () => {
  const start = async () => {
    const ws = mkdtempSync(join(tmpdir(), "cw-hr-"));
    const statePath = join(mkdtempSync(join(tmpdir(), "cw-hr-st-")), "state.json");
    return startServer({ port: 0, demo: false, storePath: statePath, hosted: { workspace: ws, stateUrl: null, monthlyBudgetUSD: 10, upstreamSecret: "s3cret", localStatePath: statePath } });
  };
  const a = await start();
  const tokenBefore = a.token;
  await a.close();
  const b = await start();
  try {
    assert.equal(b.token, tokenBefore);
    assert.notEqual(b.token, "s3cret");
    const r = await fetch(new URL("/api/state", b.url), { headers: { "x-cw-upstream": "s3cret", "x-cw-token": tokenBefore } });
    assert.equal(r.status, 200);
  } finally {
    await b.close();
  }
});

// ---------- Cloudflare Access login check ----------

const b64url = (b: Uint8Array | string) => Buffer.from(b).toString("base64url");

async function signer() {
  const kp = await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
  const jwk = await crypto.subtle.exportKey("jwk", kp.publicKey);
  const certs = async () => ({ ok: true, status: 200, json: async () => ({ keys: [{ ...jwk, kid: "k1" }] }) });
  const sign = async (payload: Record<string, unknown>, kid = "k1") => {
    const head = b64url(JSON.stringify({ alg: "RS256", kid }));
    const body = b64url(JSON.stringify(payload));
    const sig = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", kp.privateKey, new TextEncoder().encode(`${head}.${body}`)));
    return `${head}.${body}.${b64url(sig)}`;
  };
  return { certs, sign };
}

test("Access check: accepts only a current, correctly signed login for the allowed email", async () => {
  _resetAccessCache();
  const { certs, sign } = await signer();
  const cfg = { teamDomain: "team.cloudflareaccess.com", aud: "aud123", allowedEmail: "Owner@Example.com" };
  const now = Date.now();
  const good = { iss: "https://team.cloudflareaccess.com", aud: ["aud123"], email: "owner@example.com", exp: Math.floor(now / 1000) + 600 };
  assert.deepEqual(await verifyAccessJwt(await sign(good), cfg, certs, now), { email: "owner@example.com" });
  await assert.rejects(verifyAccessJwt(await sign({ ...good, email: "someone@example.com" }), cfg, certs, now), /isn't allowed/);
  // A missing secret is named in the error, so the owner knows which one to set.
  await assert.rejects(verifyAccessJwt(await sign(good), { ...cfg, aud: "" }, certs, now), /no value for ACCESS_AUD\./);
  await assert.rejects(verifyAccessJwt(await sign(good), { ...cfg, allowedEmail: " " }, certs, now), /no value for ALLOWED_EMAIL\./);
  // Two allowed emails, comma separated: both get in, anyone else doesn't.
  const two = { ...cfg, allowedEmail: "owner@example.com, Second@Example.org" };
  assert.equal((await verifyAccessJwt(await sign({ ...good, email: "second@example.org" }), two, certs, now)).email, "second@example.org");
  assert.equal((await verifyAccessJwt(await sign(good), two, certs, now)).email, good.email);
  await assert.rejects(verifyAccessJwt(await sign({ ...good, email: "someone@example.com" }), two, certs, now), /isn't allowed/);
  await assert.rejects(verifyAccessJwt(await sign({ ...good, exp: Math.floor(now / 1000) - 600 }), cfg, certs, now), /expired/);
  await assert.rejects(verifyAccessJwt(await sign({ ...good, aud: ["other"] }), cfg, certs, now), /different Access application/);
  await assert.rejects(verifyAccessJwt(await sign({ ...good, iss: "https://evil.cloudflareaccess.com" }), cfg, certs, now), /wrong Access team/);
  const tampered = (await sign(good)).split(".");
  tampered[1] = b64url(JSON.stringify({ ...good, email: "owner@example.com", exp: good.exp + 99999 }));
  await assert.rejects(verifyAccessJwt(tampered.join("."), cfg, certs, now), /signature is invalid/);
  await assert.rejects(verifyAccessJwt("not-a-jwt", cfg, certs, now), /malformed/);
  await assert.rejects(verifyAccessJwt(await sign(good), { ...cfg, aud: "" }, certs, now), /isn't configured/);
});

test("no chat text or secrets in the Cloudflare config", () => {
  const cfg = readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8");
  assert.doesNotMatch(cfg, /sk-ant-|ghp_|github_pat_|@[a-z0-9-]+\.(com|net|org)/i);
  assert.match(cfg, /"workers_dev": false/);
  assert.ok(existsSync(new URL("../deploy/cloudflare/README.md", import.meta.url)));
});

test("container forwarding uses plain HTTP and keeps path and query", async () => {
  const { containerUrl } = await import("../deploy/cloudflare/forward.ts");
  assert.equal(containerUrl("https://dash.example.com/"), "http://container/");
  assert.equal(containerUrl("https://dash.example.com/api/sessions/abc?x=1&y=two"), "http://container/api/sessions/abc?x=1&y=two");
  assert.equal(containerUrl("https://dash.example.com/favicon.ico"), "http://container/favicon.ico");
});

test("hosted server: removing a project deletes its clone in the workspace and nothing outside it", async () => {
  const ws = mkdtempSync(join(tmpdir(), "cw-rm-"));
  const statePath = join(mkdtempSync(join(tmpdir(), "cw-rm-st-")), "state.json");
  mkdirSync(join(ws, "keep")); mkdirSync(join(ws, "gone"));
  const srv = await startServer({ port: 0, demo: false, storePath: statePath, hosted: { workspace: ws, stateUrl: null, monthlyBudgetUSD: 10, upstreamSecret: "s3cret", localStatePath: statePath } });
  const h = { "x-cw-upstream": "s3cret", "x-cw-token": srv.token, "content-type": "application/json" };
  const url = (p: string) => new URL(p, srv.url);
  try {
    const keep = srv.manager.createProject("keep", join(ws, "keep"));
    const gone = srv.manager.createProject("gone", join(ws, "gone"));
    srv.manager.createSession(gone.id, {});
    const r = await fetch(url(`/api/projects/${gone.id}`), { method: "DELETE", headers: h });
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), { removed: "gone", folderDeleted: true });
    assert.equal(existsSync(join(ws, "gone")), false);
    assert.equal(existsSync(join(ws, "keep")), true);
    assert.deepEqual(srv.manager.listProjects().map((p) => p.id), [keep.id]);
    assert.equal(srv.manager.listSessions(gone.id).length, 0);
    assert.equal((await fetch(url(`/api/projects/${gone.id}`), { method: "DELETE", headers: h })).status, 404);
  } finally {
    await srv.close();
  }
});

test("hosted: a failed re-clone after a restart is shown in the chat", async () => {
  const ws = mkdtempSync(join(tmpdir(), "cw-rc-"));
  const m = new SessionManager(recording([]), null, {
    validatePaths: false,
    hosted: { workspace: ws, monthlyBudgetUSD: 10, reclone: async () => { throw new Error("git clone failed: timed out"); } },
  });
  const p = m.createProject("site", join(ws, "site"));
  m.setProjectRepo(p.id, "owner/site");
  const s = m.createSession(p.id, {});
  await assert.rejects(m.send(s.id, "hello"), /timed out/);
  const last = m.session(s.id).messages.at(-1)!;
  assert.equal(last.role, "system");
  assert.match(last.text, /Couldn't clone owner\/site: git clone failed: timed out\. Send the message again to retry\./);
  assert.equal(m.session(s.id).status === "running", false);
  await m.closeAll();
});

test("withTimeout returns the value, or TIMED_OUT when the promise is too slow", async () => {
  const { withTimeout, TIMED_OUT } = await import("../deploy/cloudflare/forward.ts");
  assert.equal(await withTimeout(Promise.resolve(7), 50), 7);
  assert.equal(await withTimeout(new Promise(() => {}), 20), TIMED_OUT);
});

test("each tool call shows up as a step on the reply, live and saved", async () => {
  const q: QueryFn = ({ prompt }: { prompt: AsyncIterable<SDKUserMessage>; options?: Options }) => {
    async function* gen() {
      for await (const _m of prompt) {
        yield { type: "assistant", parent_tool_use_id: null, session_id: "s1", message: { content: [{ type: "tool_use", name: "Read", input: { file_path: "/w/README.md" } }], usage: { input_tokens: 1, output_tokens: 1 } } };
        yield { type: "assistant", parent_tool_use_id: null, session_id: "s1", message: { content: [{ type: "tool_use", name: "Bash", input: { command: "npm test" } }], usage: { input_tokens: 1, output_tokens: 1 } } };
        yield { type: "assistant", parent_tool_use_id: null, session_id: "s1", message: { content: [{ type: "text", text: "all good" }], usage: { input_tokens: 1, output_tokens: 1 } } };
        yield { type: "result", subtype: "success", is_error: false, result: "all good", session_id: "s1", total_cost_usd: 0.01, modelUsage: {} };
      }
    }
    return Object.assign(gen(), { interrupt: async () => {}, setModel: async () => {}, applyFlagSettings: async () => {} }) as never;
  };
  const m = new SessionManager(q, null, { validatePaths: false });
  const p = m.createProject("w", "/w");
  const s = m.createSession(p.id, {});
  const live: string[] = [];
  m.on("step", (d: { text: string }) => live.push(d.text));
  await m.send(s.id, "check it");
  const reply = m.session(s.id).messages.find((x) => x.role === "assistant")!;
  assert.deepEqual(reply.steps, ["Read README.md", "Ran npm test"]);
  assert.deepEqual(live, ["Read README.md", "Ran npm test"]);
  assert.equal(reply.text, "all good");
  await m.closeAll();
});

test("after a re-clone, the session continues on its cw/ branch so earlier work is there", async () => {
  const root = mkdtempSync(join(tmpdir(), "cw-resume-"));
  const remote = join(root, "remote.git");
  git(root, "init", "-q", "--bare", remote);
  const seed = join(root, "seed");
  git(root, "clone", "-q", remote, seed);
  writeFileSync(join(seed, "a.txt"), "one\n");
  git(seed, "add", "-A"); git(seed, "commit", "-qm", "init"); git(seed, "push", "-q", "origin", "HEAD:refs/heads/main");
  // Earlier turn: work pushed to the session's branch.
  const sid = "abcd1234-xyz";
  writeFileSync(join(seed, "a.txt"), "two\n");
  await pushWork(seed, sid, 1);
  // Restart: fresh clone of the default branch, then resume.
  const fresh = join(root, "fresh");
  git(root, "clone", "-q", "-b", "main", remote, fresh);
  assert.equal(text(join(fresh, "a.txt")), "one\n");
  assert.equal(await resumeWorkBranch(fresh, sid), true);
  assert.equal(text(join(fresh, "a.txt")), "two\n");
  // A session that never pushed stays on the default branch.
  const other = join(root, "other");
  git(root, "clone", "-q", "-b", "main", remote, other);
  assert.equal(await resumeWorkBranch(other, "never-pushed"), false);
  // The next turn pushes as a fast-forward.
  writeFileSync(join(fresh, "a.txt"), "three\n");
  const r = await pushWork(fresh, sid, 2);
  assert.equal(r?.ok, true);
});
