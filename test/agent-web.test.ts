import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager, type SessionRecord } from "../src/manager.ts";
import { ScriptedModel } from "../src/agent/model.ts";
import { MemoryLedger, MoneyGuard } from "../src/agent/money.ts";
import type { ExternalProvider } from "../src/providers.ts";

process.env.GIT_CONFIG_COUNT = "1";
process.env.GIT_CONFIG_KEY_0 = "core.autocrlf";
process.env.GIT_CONFIG_VALUE_0 = "false";

function repo(): string {
  const d = mkdtempSync(join(tmpdir(), "cw-agentweb-"));
  writeFileSync(join(d, "a.ts"), "export const y = 2;\n");
  const g = (...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@localhost", ...a], { cwd: d, stdio: "pipe" });
  g("init", "-q"); g("add", "-A"); g("commit", "-qm", "start");
  return d;
}

const provider: ExternalProvider = {
  configured: () => true,
  models: async () => [
    { id: "x/agent", name: "Agent X", provider: "x", contextLength: 100_000, inPerM: 0.1, outPerM: 0.4, featured: true, supportsTools: true },
    { id: "x/chat", name: "Chat X", provider: "x", contextLength: 100_000, inPerM: 0.1, outPerM: 0.4, featured: true, supportsTools: false },
  ],
  chat: async () => ({ text: "hi", inputTokens: 1, outputTokens: 1, costUSD: 0 }),
};

const call = (name: string, args: unknown, id = name) => ({ id, name, arguments: JSON.stringify(args) });

/** Wait until the session shows an unanswered question card, then return it. */
async function nextAsk(m: SessionManager, sid: string, kind: string): Promise<{ id: string; options: { id: string }[] }> {
  for (let i = 0; i < 200; i++) {
    const a = m.session(sid).messages.find((x) => x.ask && !x.ask.answer && x.ask.kind === kind)?.ask;
    if (a) return a;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`no ${kind} question appeared: ${m.session(sid).messages.map((x) => x.text).join(" | ")}`);
}

function setup(model: ScriptedModel) {
  const dir = repo();
  const guard = new MoneyGuard({ perSessionUSD: 1, perDayUSD: 5 }, new MemoryLedger());
  const m = new SessionManager(undefined, null, { validatePaths: false, external: provider, sideClassifier: null, agent: { guard, model: async () => model } });
  const p = m.createProject("app", dir);
  const s = m.createSession(p.id);
  return { m, s, dir, guard };
}

test("agent mode in the app: spend card, command card, then Apply brings the change into the folder", async () => {
  const model = new ScriptedModel("x/agent", [
    { toolCalls: [call("edit_file", { path: "a.ts", old_text: "y = 2", new_text: "y = 3" })], costUSD: 0.001 },
    { toolCalls: [call("run", { command: "npm test" })], costUSD: 0.001 },
    { toolCalls: [call("finish", { summary: "y is 3" })], costUSD: 0.001 },
  ], { inPerM: 0.1, outPerM: 0.4 }, true);
  const { m, s, dir, guard } = setup(model);
  const ext = await m.setExternal(s.id, "x/agent");
  assert.equal(ext.external?.agent, true);
  assert.match(ext.messages.at(-1)!.text, /agent mode/);

  const turn = m.send(s.id, "make y 3");
  const spend = await nextAsk(m, s.id, "spend");
  assert.equal(model.calls, 0, "nothing paid before approval");
  await m.answer(s.id, spend.id, "approve");
  const cmd = await nextAsk(m, s.id, "command");
  await m.answer(s.id, cmd.id, "deny");
  const rec = await turn;
  assert.equal(rec.ok, true);
  assert.ok(Math.abs(guard.spentInSession(s.id) - 0.003) < 1e-9);
  const sess: SessionRecord = m.session(s.id);
  assert.ok(sess.messages.some((x) => /^Start check:/.test(x.text)));
  const reply = sess.messages.find((x) => x.role === "assistant")!;
  assert.deepEqual(reply.steps, ["Edited a.ts", "Ran npm test"]);
  assert.equal(reply.text, "y is 3");
  assert.match(readFileSync(join(dir, "a.ts"), "utf8"), /y = 2/, "not applied yet");
  const apply = await nextAsk(m, s.id, "apply");
  await m.answer(s.id, apply.id, "apply");
  assert.match(readFileSync(join(dir, "a.ts"), "utf8"), /y = 3/);
  assert.ok(m.session(s.id).messages.some((x) => /Applied 1 file/.test(x.text)));
  await assert.rejects(m.answer(s.id, apply.id, "apply"), /already answered/);
  await m.closeAll();
});

test("agent mode: declining spend makes no paid call; models without tools stay chat only", async () => {
  const model = new ScriptedModel("x/agent", [{ toolCalls: [call("finish", { summary: "x" })] }], { inPerM: 0.1, outPerM: 0.4 }, true);
  const { m, s } = setup(model);
  assert.equal((await m.setExternal(s.id, "x/chat")).external?.agent, false);
  await m.setExternal(s.id, "x/agent");
  const turn = m.send(s.id, "make y 3");
  const spend = await nextAsk(m, s.id, "spend");
  await m.answer(s.id, spend.id, "no");
  await turn;
  assert.equal(model.calls, 0);
  assert.ok(m.session(s.id).messages.some((x) => /not approved/.test(x.text)));
  await m.closeAll();
});

test("agent mode: security work on an unrated model is not run (floor)", async () => {
  const model = new ScriptedModel("x/agent", [{}], { inPerM: 0.1, outPerM: 0.4 }, true);
  const { m, s } = setup(model);
  await m.setExternal(s.id, "x/agent");
  const rec = await m.send(s.id, "fix the jwt auth token check");
  assert.equal(rec.ok, false);
  assert.equal(model.calls, 0);
  assert.ok(m.session(s.id).messages.some((x) => /Not run: security work stays on Opus/.test(x.text)));
  await m.closeAll();
});

test("agent mode: stopping a turn expires its open question", async () => {
  const model = new ScriptedModel("x/agent", [{}], { inPerM: 0.1, outPerM: 0.4 }, true);
  const { m, s } = setup(model);
  await m.setExternal(s.id, "x/agent");
  const turn = m.send(s.id, "make y 3");
  const spend = await nextAsk(m, s.id, "spend");
  await m.stop(s.id);
  await turn;
  assert.equal(m.session(s.id).messages.find((x) => x.ask?.id === spend.id)!.ask!.answer, "expired");
  assert.equal(model.calls, 0);
  await m.closeAll();
});
