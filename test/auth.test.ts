import { test } from "node:test";
import assert from "node:assert/strict";
import { authStatus, isAuthError, type Runner } from "../src/auth.ts";
import { mockSettings } from "../src/mock.ts";
import { startServer } from "../src/server.ts";

mockSettings.delayMs = 0;
const fake = (out: object | string, code = 0): Runner => async () => ({ code, stdout: typeof out === "string" ? out : JSON.stringify(out), stderr: "" });
const BIN = "C:\\dev\\claudeWrapper\\node_modules\\@anthropic-ai\\claude-agent-sdk-win32-x64\\claude.exe";

test("signed in with a Claude account: subscription, nothing to fix", async () => {
  const a = await authStatus({ bin: BIN, env: {}, runner: fake({ loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty", configDirectory: "C:\\Users\\u\\.claude" }) });
  assert.equal(a.loggedIn, true);
  assert.equal(a.kind, "subscription");
  assert.deepEqual(a.fix, []);
});

test("not signed in: steps include the exact sign-in command for the copy of Claude Code the app runs", async () => {
  const a = await authStatus({ bin: BIN, env: {}, runner: fake({ loggedIn: false, configDirectory: "C:\\Users\\u\\.claude" }) });
  assert.equal(a.loggedIn, false);
  assert.equal(a.kind, "none");
  assert.equal(a.loginCommand, "npm run login");
  assert.ok(a.fix.some((f) => f.includes(a.loginCommand)));
  assert.ok(a.fix.some((f) => f.includes("C:\\Users\\u\\.claude")), "says where it looked");
});

test("an API key in the environment overrides the Claude sign-in, and the app says so (names only, never values)", async () => {
  const env = { ANTHROPIC_API_KEY: "sk-ant-secret-value" };
  const a = await authStatus({ bin: "claude", env, runner: fake({ loggedIn: true, apiProvider: "firstParty", apiKeySource: "ANTHROPIC_API_KEY" }) });
  assert.equal(a.kind, "api-key");
  assert.deepEqual(a.overriding, ["ANTHROPIC_API_KEY"]);
  assert.ok(a.fix.some((f) => /Remove-Item Env:ANTHROPIC_API_KEY/.test(f)));
  assert.ok(!JSON.stringify(a).includes("sk-ant-secret-value"));
});

test("Claude Code missing or broken: a clear error instead of a crash", async () => {
  const a = await authStatus({ bin: "claude", env: {}, runner: async () => ({ code: 127, stdout: "", stderr: "Claude Code not found (claude)." }) });
  assert.equal(a.checked, false);
  assert.match(a.error ?? "", /not found/);
  assert.ok(a.fix.length > 0);
});

test("auth errors from a turn are recognised", () => {
  assert.ok(isAuthError("Not logged in · Please run /login"));
  assert.ok(isAuthError("Invalid API key · Fix external API key"));
  assert.ok(!isAuthError("Here is the refactor you asked for."));
});

test("API: /api/auth reports the sign-in in live mode and nothing in demo mode", async () => {
  let calls = 0;
  const live = await startServer({ port: 0, demo: false, storePath: null, discover: async () => [],
    auth: async () => { calls++; return authStatus({ bin: "claude", env: {}, runner: fake({ loggedIn: false }) }); } });
  const demo = await startServer({ port: 0, demo: true, storePath: null });
  const get = async (srv: typeof live, q = "") => (await (await fetch(new URL(`/api/auth${q}`, srv.url), { headers: { "x-cw-token": srv.token } })).json()) as any;
  try {
    assert.equal((await get(live)).loggedIn, false);
    await get(live);
    assert.equal(calls, 1, "cached");
    await get(live, "?fresh=1");
    assert.equal(calls, 2, "Check again bypasses the cache");
    assert.equal((await get(demo)).demo, true);
  } finally {
    await live.close();
    await demo.close();
  }
});
