import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Options, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { SessionManager, explainFailure } from "../src/manager.ts";
import { mockQuery, mockSettings } from "../src/mock.ts";
import type { QueryFn } from "../src/session.ts";
import { startServer } from "../src/server.ts";

mockSettings.delayMs = 0;

/** A query() whose Claude Code process fails: right away, or after one good turn. */
function failing(mode: "start" | "resume-missing" | "streaming", calls: Options[] = []): QueryFn {
  return ({ prompt, options }) => {
    calls.push(options ?? {});
    async function* gen() {
      if (mode === "start") throw new Error("Claude Code native binary exists but failed to launch. The spawn failed (ENOENT) because its working directory does not exist");
      for await (const m of prompt as AsyncIterable<SDKUserMessage>) {
        if (mode === "resume-missing" && options?.resume) {
          yield { type: "result", subtype: "error_during_execution", is_error: true, errors: [`No conversation found with session ID: ${options.resume}`], session_id: "x", total_cost_usd: 0, modelUsage: {} };
          throw new Error(`Claude Code returned an error result: No conversation found with session ID: ${options.resume}`);
        }
        const text = String(m.message.content);
        // Partial messages first, then the complete message: the text must appear once.
        for (const part of ["he", "llo"]) yield { type: "stream_event", parent_tool_use_id: null, session_id: "s1", event: { type: "content_block_delta", delta: { type: "text_delta", text: part } } };
        yield { type: "assistant", parent_tool_use_id: null, session_id: "s1", message: { content: [{ type: "text", text: "hello" }], usage: { input_tokens: 1, output_tokens: 1 } } };
        yield { type: "result", subtype: "success", is_error: false, result: `re: ${text}`, session_id: "s1", total_cost_usd: 0.001, modelUsage: {} };
      }
    }
    const it = gen();
    return Object.assign(it, { interrupt: async () => {}, setModel: async () => {}, applyFlagSettings: async () => {} }) as never;
  };
}

test("Claude Code failing to start ends the turn with a visible message instead of hanging", async () => {
  const m = new SessionManager(failing("start"), null);
  const p = m.createProject("app", "");
  const s = m.createSession(p.id);
  const rec = await m.send(s.id, "hi");
  assert.equal(rec.ok, false);
  const after = m.session(s.id);
  assert.equal(after.status, "idle");
  const sys = after.messages.filter((x) => x.role === "system").map((x) => x.text).join("\n");
  assert.match(sys, /Claude didn't answer: .*failed to launch/);
  assert.match(sys, /npm install/);
  // The next message starts Claude Code again rather than writing into a dead process.
  const again = await m.send(s.id, "hi again");
  assert.equal(again.ok, false);
  await m.closeAll();
});

test("a conversation that can't be reopened (folder changed) continues fresh, once, and says so", async () => {
  const calls: Options[] = [];
  const m = new SessionManager(failing("resume-missing", calls), null);
  const p = m.createProject("app", "");
  const s = m.createSession(p.id);
  m.session(s.id).claudeSessionId = "old-session-id";
  const rec = await m.send(s.id, "carry on");
  assert.equal(rec.ok, true, "the retry without resume answered");
  assert.equal(calls[0]!.resume, "old-session-id");
  assert.equal(calls[1]!.resume, undefined);
  const after = m.session(s.id);
  assert.match(after.messages.map((x) => x.text).join("\n"), /Couldn't reopen this session's earlier conversation/);
  assert.equal(after.claudeSessionId, "s1");
  await m.closeAll();
});

test("streamed text appears once, as it arrives", async () => {
  const m = new SessionManager(failing("streaming"), null);
  const deltas: string[] = [];
  const phases: string[] = [];
  m.on("delta", (d: { text: string }) => deltas.push(d.text));
  m.on("progress", (d: { phase: string }) => phases.push(d.phase));
  const p = m.createProject("app", "");
  const s = m.createSession(p.id);
  await m.send(s.id, "hi");
  assert.deepEqual(deltas, ["he", "llo"]);
  assert.equal(m.session(s.id).messages.find((x) => x.role === "assistant")!.text, "hello");
  assert.equal(phases[0], "starting");
  assert.ok(phases.includes("writing"));
  assert.equal(m.session(s.id).progress, null, "cleared when the turn ends");
  await m.closeAll();
});

test("a missing project folder is refused up front with a plain fix", async () => {
  const gone = join(mkdtempSync(join(tmpdir(), "cw-gone-")), "moved-away");
  const m = new SessionManager(mockQuery(), null, { validatePaths: false });
  const p = m.createProject("app", gone);
  const s = m.createSession(p.id);
  const strict = new SessionManager(mockQuery(), null, { validatePaths: true });
  (strict as unknown as { projects: Map<string, unknown> }).projects.set(p.id, m.project(p.id));
  (strict as unknown as { sessions: Map<string, unknown> }).sessions.set(s.id, m.session(s.id));
  assert.throws(() => strict.precheck(s.id), /doesn't exist any more/);
  assert.match(explainFailure("spawn failed (ENOENT) because its working directory", gone), /Working folder/);
});

test("API: send answers 400 right away for a missing folder; selfcheck reports each step", async () => {
  const srv = await startServer({ port: 0, demo: true, storePath: null });
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(new URL(path, srv.url), { method, headers: { "content-type": "application/json", "x-cw-token": srv.token }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, data: (await res.json()) as any };
  };
  try {
    assert.equal((await call("POST", `/api/sessions/${srv.manager.listSessions()[0]!.id}/send`, { text: "" })).status, 400);
    const r = await call("POST", "/api/selfcheck", { projectId: srv.manager.listProjects()[0]!.id });
    assert.equal(r.status, 200);
    assert.equal(r.data.ok, true);
    assert.ok(r.data.steps.some((x: { name: string }) => /answers a test message/.test(x.name)));
  } finally {
    await srv.close();
  }
});

test("a restart mid-turn marks the session stopped and says so in the chat", async () => {
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const dir = mkdtempSync(join(tmpdir(), "cw-restart-"));
  const store = join(dir, "state.json");
  const m1 = new SessionManager(mockQuery(), store, { validatePaths: false });
  const p = m1.createProject("p", dir);
  const s = m1.createSession(p.id);
  // What the saved file looks like when the container dies while a turn (or a re-clone) runs.
  const raw = { version: 1, projects: m1.listProjects(), sessions: [{ ...m1.session(s.id), status: "running", messages: [{ role: "system", text: "Cloning…", at: new Date().toISOString() }] }] };
  writeFileSync(store, JSON.stringify(raw));
  const m2 = new SessionManager(mockQuery(), store, { validatePaths: false });
  const after = m2.session(s.id);
  assert.equal(after.status, "stopped");
  assert.match(after.messages[after.messages.length - 1]!.text, /restarted while Claude was working/);
});
