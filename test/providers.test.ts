import { test } from "node:test";
import assert from "node:assert/strict";
import type { Options, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { DemoProvider, historyFor, isChatModel, OpenRouter, sseChunks, toModels } from "../src/providers.ts";
import { otherModelsNote, SessionManager } from "../src/manager.ts";
import { mockQuery, mockSettings } from "../src/mock.ts";
import type { QueryFn } from "../src/session.ts";

mockSettings.delayMs = 0;

const sample = {
  data: [
    { id: "openai/gpt-x", name: "OpenAI: GPT X", context_length: 400000, pricing: { prompt: "0.00000125", completion: "0.00001" } },
    { id: "anthropic/claude-x", name: "Claude via OpenRouter", context_length: 200000, pricing: { prompt: "0.000003", completion: "0.000015" } },
    { id: "openrouter/auto", name: "Auto router", context_length: 0, pricing: { prompt: "-1", completion: "-1" } },
    { id: "someco/tiny", name: "Tiny", context_length: 8000, pricing: { prompt: "0", completion: "0" } },
  ],
};

function body(lines: string[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream({ start(c) { for (const l of lines) c.enqueue(enc.encode(l)); c.close(); } });
}

test("toModels: drops Claude (runs natively) and variable-price routers; prices per 1M; featured first", () => {
  const ms = toModels(sample);
  assert.deepEqual(ms.map((m) => m.id), ["openai/gpt-x", "someco/tiny"]);
  assert.equal(ms[0]!.inPerM, 1.25);
  assert.equal(ms[0]!.outPerM, 10);
  assert.equal(ms[0]!.featured, true);
  assert.equal(ms[1]!.featured, false);
  assert.deepEqual(toModels({ nope: 1 }), []);
});

test("toModels: leaves out batch-only variants and models that don't chat in text", () => {
  const ms = toModels({ data: [
    { id: "deepseek/deepseek-v4-flash-0731:batch", name: "batch", pricing: { prompt: "0.00000005", completion: "0.00000014" }, supported_parameters: ["tools"] },
    { id: "deepseek/deepseek-v4-flash-0731", name: "chat", pricing: { prompt: "0.0000001", completion: "0.0000003" }, supported_parameters: ["tools"] },
    { id: "qwen/qwen-x:free", name: "free", pricing: { prompt: "0", completion: "0" } },
    { id: "someco/image-gen", name: "image", pricing: { prompt: "0", completion: "0" }, architecture: { input_modalities: ["text"], output_modalities: ["image"] } },
  ] });
  assert.deepEqual(ms.map((m) => m.id).sort(), ["deepseek/deepseek-v4-flash-0731", "qwen/qwen-x:free"]);
  assert.equal(ms.find((m) => m.id.startsWith("deepseek"))!.supportsTools, true);
  assert.equal(isChatModel("openai/gpt-6.1-terra:batch"), false);
  assert.equal(isChatModel("openai/gpt-6.1-terra:online"), true);
});

test("sseChunks: handles split lines, comments and [DONE]", async () => {
  const out = [];
  for await (const c of sseChunks(body([": OPENROUTER PROCESSING\n\n", 'data: {"a":', '1}\n\ndata: {"a":2}\n', "data: [DONE]\n", 'data: {"a":3}\n']))) out.push(c);
  assert.deepEqual(out, [{ a: 1 }, { a: 2 }]);
});

test("OpenRouter.chat: streams text, reads usage cost, sends the key only as a header", async () => {
  const seen: { url: string; init: RequestInit }[] = [];
  const fake = (async (url: string, init: RequestInit) => {
    seen.push({ url, init });
    return new Response(body([
      'data: {"choices":[{"delta":{"content":"Hel"}}]}\n',
      'data: {"choices":[{"delta":{"content":"lo"}}]}\n',
      'data: {"choices":[{"delta":{}}],"usage":{"prompt_tokens":12,"completion_tokens":3,"cost":0.00042}}\n',
      "data: [DONE]\n",
    ]), { status: 200 });
  }) as unknown as typeof fetch;
  const or = new OpenRouter(() => "sk-or-test", fake);
  const deltas: string[] = [];
  const r = await or.chat("openai/gpt-x", [{ role: "user", content: "hi" }], { system: "sys", onDelta: (t) => deltas.push(t) });
  assert.equal(r.text, "Hello");
  assert.deepEqual(deltas, ["Hel", "lo"]);
  assert.equal(r.costUSD, 0.00042);
  assert.equal(r.inputTokens, 12);
  assert.equal((seen[0]!.init.headers as Record<string, string>).authorization, "Bearer sk-or-test");
  const sent = JSON.parse(String(seen[0]!.init.body));
  assert.equal(sent.model, "openai/gpt-x");
  assert.equal(sent.messages[0].role, "system");
  assert.ok(!String(seen[0]!.url).includes("sk-or"));

  const noKey = new OpenRouter(() => undefined, fake);
  assert.equal(noKey.configured(), false);
  await assert.rejects(noKey.chat("x", [], { system: "", onDelta: () => {} }), /No OpenRouter key/);

  const failing = new OpenRouter(() => "k", (async () => new Response("bad model", { status: 400 })) as unknown as typeof fetch);
  await assert.rejects(failing.chat("x", [{ role: "user", content: "hi" }], { system: "", onDelta: () => {} }), /HTTP 400: bad model/);
});

test("historyFor: user/assistant only, starts on a user turn, newest kept within budget", () => {
  const h = historyFor([
    { role: "assistant", text: "old" }, { role: "system", text: "Switched" }, { role: "user", text: "a".repeat(50) },
    { role: "assistant", text: "b".repeat(50) }, { role: "user", text: "now" },
  ], 60);
  assert.deepEqual(h.map((x) => x.role), ["user"], "a leading assistant reply is dropped");
  assert.equal(h[h.length - 1]!.content, "now");
});

/** Records what Claude was sent. */
function recording(sent: string[]): QueryFn {
  const inner = mockQuery();
  return ({ prompt, options }: { prompt: AsyncIterable<SDKUserMessage>; options?: Options }) => {
    async function* tap() { for await (const m of prompt) { sent.push(String(m.message.content)); yield m; } }
    return inner({ prompt: tap(), ...(options ? { options } : {}) });
  };
}

test("manager: chat moves to another model and back; Claude hears what was said; spend shows the model", async () => {
  const sent: string[] = [];
  const m = new SessionManager(recording(sent), null, { external: new DemoProvider(), sideClassifier: null });
  const p = m.createProject("app", "");
  const s = m.createSession(p.id);
  await m.send(s.id, "explain the router");
  assert.equal((await m.externalModels()).configured, true);

  await m.setExternal(s.id, "openai/gpt-demo");
  const t = await m.send(s.id, "second opinion please");
  assert.equal(t.externalModel, "openai/gpt-demo");
  assert.equal(t.auto, false);
  const reply = m.session(s.id).messages.filter((x) => x.role === "assistant").pop()!;
  assert.equal(reply.model, "GPT (demo)");
  assert.match(reply.text, /second opinion/);
  assert.equal(sent.length, 1, "Claude wasn't called for the other model's turn");
  assert.ok(m.spend().byProject[p.id]!.byModel["openai/gpt-demo"]! > 0);

  await m.setExternal(s.id, null);
  await m.send(s.id, "ok, now make the change");
  assert.match(sent[1]!, /<other-models>[\s\S]*second opinion please[\s\S]*GPT \(demo\):/);
  assert.match(sent[1]!, /ok, now make the change$/);
  await m.send(s.id, "thanks");
  assert.doesNotMatch(sent[2]!, /other-models/, "only told once");

  await assert.rejects(m.setExternal(s.id, "nope/unknown"), /isn't offered/);
});

test("manager: no provider or no key gives a plain message", async () => {
  const m = new SessionManager(mockQuery(), null, { external: null });
  const p = m.createProject("app", "");
  const s = m.createSession(p.id);
  assert.equal((await m.externalModels()).configured, false);
  await assert.rejects(m.setExternal(s.id, "openai/gpt-x"), /OpenRouter key/);
});

test("otherModelsNote: nothing missed leaves the message as is", () => {
  assert.equal(otherModelsNote([{ role: "system", text: "x", at: "" }], "hi"), "hi");
});
