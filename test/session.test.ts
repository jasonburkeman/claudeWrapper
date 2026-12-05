import { test } from "node:test";
import assert from "node:assert/strict";
import type { Options, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { WrappedSession, type QueryFn } from "../src/session.ts";

interface Call { options?: Options }

/** Fake Agent SDK query(): answers each user message with an assistant text + result. */
function fakeQuery(log: { calls: Call[]; ops: string[] }, reply = (t: string) => `echo: ${t}`): QueryFn {
  return ({ prompt, options }) => {
    log.calls.push({ options });
    let cumulative = 0;
    const sid = `sid-${log.calls.length}`;
    async function* gen() {
      for await (const m of prompt as AsyncIterable<SDKUserMessage>) {
        const text = String(m.message.content);
        yield {
          type: "assistant", parent_tool_use_id: null, session_id: sid, uuid: "u",
          message: { content: [{ type: "text", text: reply(text) }], usage: { input_tokens: 10, cache_read_input_tokens: 1000, cache_creation_input_tokens: 0, output_tokens: 5 } },
        };
        cumulative += 0.01;
        yield {
          type: "result", subtype: "success", is_error: false, result: reply(text), session_id: sid,
          total_cost_usd: cumulative, modelUsage: {},
        };
      }
    }
    const it = gen();
    return Object.assign(it, {
      interrupt: async () => { log.ops.push("interrupt"); return undefined; },
      setModel: async (m?: string) => { log.ops.push(`setModel:${m}`); },
      applyFlagSettings: async (s: Record<string, unknown>) => { log.ops.push(`effort:${s.effortLevel}`); },
    }) as never;
  };
}

test("session starts with the routed model and effort", async () => {
  const log = { calls: [] as Call[], ops: [] as string[] };
  const s = new WrappedSession({ cwd: "/tmp", tier: 2, effort: "high", queryFn: fakeQuery(log) });
  const r = await s.send("hi");
  assert.equal(r.text, "echo: hi");
  assert.equal(log.calls[0]?.options?.model, "claude-opus-5-5");
  assert.equal(log.calls[0]?.options?.effort, "high");
  assert.equal(s.contextTokens, 1010);
  await s.close();
});

test("per-turn cost is the delta of the SDK's cumulative total", async () => {
  const log = { calls: [] as Call[], ops: [] as string[] };
  const s = new WrappedSession({ cwd: "/tmp", tier: 1, effort: "medium", queryFn: fakeQuery(log) });
  const a = await s.send("one");
  const b = await s.send("two");
  assert.ok(Math.abs(a.costUSD - 0.01) < 1e-9);
  assert.ok(Math.abs(b.costUSD - 0.01) < 1e-9);
  assert.ok(Math.abs(s.totalCostUSD - 0.02) < 1e-9);
  await s.close();
});

test("model and effort change mid-session through setModel / applyFlagSettings", async () => {
  const log = { calls: [] as Call[], ops: [] as string[] };
  const s = new WrappedSession({ cwd: "/tmp", tier: 1, effort: "medium", queryFn: fakeQuery(log) });
  await s.send("one");
  await s.setTier(0, "test");
  await s.setEffort("low", "test");
  await s.setTier(0, "no-op");
  assert.deepEqual(log.ops, ["setModel:claude-haiku-5-5", "effort:low"]);
  await s.close();
});

test("force stop and switch (full) interrupts then switches on the same session", async () => {
  const log = { calls: [] as Call[], ops: [] as string[] };
  const s = new WrappedSession({ cwd: "/tmp", tier: 1, effort: "medium", queryFn: fakeQuery(log) });
  await s.send("one");
  s.running = true; // simulate a turn in flight
  const next = await s.forceStopAndSwitch(3, "full", "user");
  assert.equal(next, s);
  assert.deepEqual(log.ops, ["interrupt", "setModel:claude-fable-5-2"]);
  await s.close();
});

test("force stop and switch (summary) forks on Haiku, then starts a fresh session seeded with the summary", async () => {
  const log = { calls: [] as Call[], ops: [] as string[] };
  const s = new WrappedSession({ cwd: "/tmp", tier: 2, effort: "high", queryFn: fakeQuery(log, (t) => (t.startsWith("Write a handoff") ? "SUMMARY" : `echo: ${t}`)) });
  await s.send("work");
  const next = await s.forceStopAndSwitch(0, "summary", "cheap now");
  assert.notEqual(next, s);
  // calls: original, Haiku fork (resume + forkSession), new target session
  assert.equal(log.calls[1]?.options?.model, "claude-haiku-5-5");
  assert.equal(log.calls[1]?.options?.resume, "sid-1");
  assert.equal(log.calls[1]?.options?.forkSession, true);
  assert.equal(log.calls[2]?.options?.model, "claude-haiku-5-5");
  assert.equal(log.calls[2]?.options?.resume, undefined);
  assert.equal(next.pendingSeed, "SUMMARY");
  await next.close();
});

test("describeTool: short lines like Claude's own UI", async () => {
  const { describeTool } = await import("../src/manager.ts");
  assert.equal(describeTool("Read", { file_path: "/workspace/app/src/a.ts" }, "/workspace/app"), "Read src/a.ts");
  assert.equal(describeTool("Bash", { command: "npm test\necho done" }), "Ran npm test");
  assert.equal(describeTool("Grep", { pattern: "TODO" }), 'Searched for "TODO"');
  assert.equal(describeTool("Edit", { file_path: "/other/x.ts" }, "/workspace/app"), "Edited /other/x.ts");
  assert.equal(describeTool("Mystery", {}), "Used Mystery");
  assert.match(describeTool("Bash", { command: "x".repeat(200) }), /^Ran x{79}…$/);
});
