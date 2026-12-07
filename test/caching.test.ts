import { test } from "node:test";
import assert from "node:assert/strict";
import { cacheUsage, historyFor, needsCacheBreakpoint, OpenRouter, routingSession, systemMessage } from "../src/providers.ts";
import { OpenRouterAgentModel, parseCompletion, withCacheBreakpoint, type AgentMessage } from "../src/agent/model.ts";
import { trimHistory } from "../src/agent/loop.ts";
import { cacheSaved, costReport } from "../src/costs.ts";

function body(chunks: string[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream({ start(c) { for (const x of chunks) c.enqueue(enc.encode(x)); c.close(); } });
}

test("only the Qwen models that need it get a cache breakpoint on the system prompt", () => {
  assert.equal(needsCacheBreakpoint("qwen/qwen3-coder-plus"), true);
  assert.equal(needsCacheBreakpoint("qwen/qwen3-max"), true);
  assert.equal(needsCacheBreakpoint("qwen/qwen3-max-2026-01-01"), false, "snapshots don't support it");
  assert.equal(needsCacheBreakpoint("openai/gpt-5.1"), false, "OpenAI caches automatically");
  assert.deepEqual(systemMessage("openai/gpt-5.1", "sys"), { role: "system", content: "sys" });
  assert.deepEqual(systemMessage("qwen/qwen-plus", "sys"), { role: "system", content: [{ type: "text", text: "sys", cache_control: { type: "ephemeral" } }] });
  const msgs: AgentMessage[] = [{ role: "system", content: "s" }, { role: "user", content: "u" }];
  assert.equal(withCacheBreakpoint("deepseek/deepseek-v3", msgs), msgs);
  assert.ok(Array.isArray((withCacheBreakpoint("qwen/qwen-plus", msgs)[0] as { content: unknown }).content));
  assert.deepEqual(routingSession("x".repeat(300)), { session_id: "x".repeat(256) });
  assert.deepEqual(routingSession(undefined), {});
});

test("chat sends session_id for sticky routing and reads cached tokens and the cache discount", async () => {
  let sent: any;
  const fake = (async (_url: string, init: RequestInit) => {
    sent = JSON.parse(String(init.body));
    return new Response(body([
      'data: {"choices":[{"delta":{"content":"ok"}}]}\n',
      'data: {"choices":[{"delta":{}}],"cache_discount":0.0021,"usage":{"prompt_tokens":5000,"completion_tokens":3,"cost":0.0004,"prompt_tokens_details":{"cached_tokens":4000,"cache_write_tokens":0}}}\n',
      "data: [DONE]\n",
    ]), { status: 200 });
  }) as unknown as typeof fetch;
  const r = await new OpenRouter(() => "k", fake).chat("openai/gpt-x", [{ role: "user", content: "hi" }], { system: "sys", onDelta: () => {}, sessionId: "s1" });
  assert.equal(sent.session_id, "s1");
  assert.equal(r.cacheReadTokens, 4000);
  assert.equal(r.cacheWriteTokens, 0);
  assert.equal(r.cacheDiscountUSD, 0.0021);
});

test("agent model sends session_id; parseCompletion reads cached tokens", async () => {
  let sent: any;
  const fake = (async (_u: string, init: RequestInit) => {
    sent = JSON.parse(String(init.body));
    return new Response(JSON.stringify({ choices: [{ message: { content: "hi" } }], usage: { prompt_tokens: 100, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 60 } } }), { status: 200 });
  }) as unknown as typeof fetch;
  const m = new OpenRouterAgentModel("qwen/qwen-plus", "Qwen", null, () => "k", fake);
  const c = await m.complete([{ role: "system", content: "s" }, { role: "user", content: "u" }], [], { maxTokens: 10, sessionId: "abc" });
  assert.equal(sent.session_id, "abc");
  assert.equal(sent.messages[0].content[0].cache_control.type, "ephemeral");
  assert.equal(c.cacheReadTokens, 60);
  assert.deepEqual(cacheUsage({}), {});
  assert.equal(parseCompletion({ choices: [{ message: { content: "" } }] }).cacheReadTokens, undefined);
});

test("historyFor keeps the same start for several turns once over budget", () => {
  const chat: { role: string; text: string }[] = [];
  const starts: string[] = [];
  for (let i = 0; i < 30; i++) {
    chat.push({ role: "user", text: `u${i} ` + "x".repeat(96) }, { role: "assistant", text: `a${i} ` + "y".repeat(96) });
    const h = historyFor(chat, 1500);
    assert.ok(h.reduce((n, m) => n + m.content.length, 0) <= 1500 + 100);
    assert.equal(h[0]!.role, "user");
    starts.push(h[0]!.content.slice(0, 4));
  }
  // The start changes far less often than once per turn.
  const changes = starts.filter((s, i) => i > 0 && s !== starts[i - 1]).length;
  assert.ok(changes > 0 && changes <= 12, `start changed ${changes} times`);
});

test("trimHistory trims to 70% in one go, so the next calls leave old messages alone", () => {
  const big = "x".repeat(1000);
  const msgs: AgentMessage[] = [{ role: "system", content: "s" }, ...Array.from({ length: 12 }, (_, i) => ({ role: "tool" as const, tool_call_id: String(i), content: big }))];
  trimHistory(msgs, 10_000);
  const removed = msgs.filter((m) => /removed/.test(m.content ?? "")).length;
  assert.ok(removed >= 4, `removed ${removed}`);
  const snapshot = JSON.stringify(msgs);
  msgs.push({ role: "tool", tool_call_id: "n", content: "x".repeat(500) });
  trimHistory(msgs, 10_000);
  assert.equal(JSON.stringify(msgs.slice(0, -1)), snapshot, "under budget: nothing earlier changes");
});

test("cache savings: Claude reads at the cache price, writes cost 25% extra; other models use OpenRouter's figure", () => {
  // Sonnet: input $2/M, cache read $0.1/M, write $2.5/M
  const claude = { at: "2026-12-07T00:00:00Z", tier: 1 as const, tokens: { input: 0, cacheRead: 1_000_000, cacheWrite: 100_000, output: 0 }, costUSD: 0 };
  assert.ok(Math.abs(cacheSaved(claude) - (1.9 - 0.05)) < 1e-9);
  assert.equal(cacheSaved({ ...claude, externalModel: "openai/x", cacheSavedUSD: 0.01 }), 0.01);
  const r = costReport([{ projectId: "p", turns: [claude] }], { now: Date.parse("2026-12-07T12:00:00Z") });
  assert.equal(r.totals.cacheReadTokens, 1_000_000);
  assert.equal(r.totals.promptTokens, 1_100_000);
});
