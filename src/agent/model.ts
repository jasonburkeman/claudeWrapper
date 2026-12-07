// Models the agent loop can drive. One interface, so the loop doesn't care who answers.
//
// OpenRouter tool calling (checked against openrouter.ai/docs/features/tool-calling, Dec 2026):
//   request:  tools: [{ type: "function", function: { name, description, parameters } }] on every request
//   reply:    choices[0].message.tool_calls: [{ id, type: "function", function: { name, arguments: "<json string>" } }]
//   results:  { role: "tool", tool_call_id, content: "<string>" }
//   usage:    { prompt_tokens, completion_tokens, cost } (cost in USD credits)

import { cacheUsage, needsCacheBreakpoint, OPENROUTER_BASE, routingSession, systemMessage } from "../providers.js";
import type { ToolSpec } from "./tools.js";

export interface ToolCall { id: string; name: string; arguments: string }

export type AgentMessage =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string | null; tool_calls?: { id: string; type: "function"; function: { name: string; arguments: string } }[] }
  | { role: "tool"; tool_call_id: string; content: string };

export interface Completion {
  text: string;
  toolCalls: ToolCall[];
  inputTokens: number;
  outputTokens: number;
  /** What the provider says the call cost, USD. null when it didn't say. */
  costUSD: number | null;
  /** Prompt tokens read from / written to the provider's cache, when it says. */
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

export interface CompleteOpts {
  maxTokens: number;
  signal?: AbortSignal;
  /** Keeps a conversation on one provider so its prompt cache gets hits (OpenRouter session_id). */
  sessionId?: string;
}

export interface Price { inPerM: number; outPerM: number }

export interface ChatModel {
  /** Provider id, e.g. "openai/gpt-5.1". */
  id: string;
  label: string;
  /** USD per 1M tokens; null when unknown or variable. */
  price: Price | null;
  /** True when calls cost real money (needs approval, counts against caps). */
  paid: boolean;
  complete(messages: AgentMessage[], tools: ToolSpec[], opts: CompleteOpts): Promise<Completion>;
}

/**
 * The OpenRouter key from the environment, cleaned up, or an error saying what's wrong with it.
 * Catches the usual paste slips: empty, wrapped in quotes or <>, a placeholder, spaces inside.
 */
export function readOpenRouterKey(env: NodeJS.ProcessEnv = process.env): { key: string } | { error: string } {
  const raw = env.OPENROUTER_API_KEY;
  const set = 'Set it in this PowerShell window:  $env:OPENROUTER_API_KEY = "sk-or-..."  (from openrouter.ai/settings/keys), then run again.';
  if (raw === undefined) return { error: `OPENROUTER_API_KEY isn't set. ${set}` };
  const key = raw.trim().replace(/^["'](.*)["']$/, "$1").trim();
  if (!key) return { error: `OPENROUTER_API_KEY is empty. ${set}` };
  if (/[<>]|your|\s/i.test(key)) return { error: `OPENROUTER_API_KEY looks like a placeholder or has spaces in it, not a real key. ${set}` };
  return { key };
}

/**
 * Check the key with OpenRouter before asking anyone to approve spend (GET /api/v1/key).
 * Returns null when it's accepted, else a plain message. Never includes the key.
 */
export async function checkOpenRouterKey(key: string, fetchFn: typeof fetch = fetch): Promise<string | null> {
  let r: Response;
  try {
    r = await fetchFn(`${OPENROUTER_BASE}/key`, { headers: { authorization: `Bearer ${key}`, "x-title": "claudeWrapper" } });
  } catch (e) {
    return `Couldn't reach OpenRouter to check the key: ${e instanceof Error ? e.message : String(e)}`;
  }
  if (r.ok) return null;
  if (r.status === 401 || r.status === 403) return `OpenRouter didn't accept OPENROUTER_API_KEY (HTTP ${r.status}). Check the key at openrouter.ai/settings/keys and set it again in this window.`;
  return `OpenRouter answered HTTP ${r.status} when checking the key; try again in a minute.`;
}

export class OpenRouterAgentModel implements ChatModel {
  readonly paid = true;

  constructor(
    readonly id: string,
    readonly label: string,
    readonly price: Price | null,
    private readonly key: () => string | undefined = () => { const k = readOpenRouterKey(); return "key" in k ? k.key : undefined; },
    private readonly fetchFn: typeof fetch = fetch,
  ) {}

  async complete(messages: AgentMessage[], tools: ToolSpec[], opts: CompleteOpts): Promise<Completion> {
    const k = this.key();
    if (!k) throw new Error("No OpenRouter key set (OPENROUTER_API_KEY)");
    const r = await this.fetchFn(`${OPENROUTER_BASE}/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${k}`, "content-type": "application/json", "x-title": "claudeWrapper" },
      body: JSON.stringify({ model: this.id, messages: withCacheBreakpoint(this.id, messages), tools, max_tokens: opts.maxTokens, usage: { include: true }, ...routingSession(opts.sessionId) }),
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
    if (!r.ok) {
      const detail = await r.text().catch(() => "");
      throw new Error(`OpenRouter answered HTTP ${r.status}${detail ? `: ${detail.slice(0, 300)}` : ""}`);
    }
    return parseCompletion(await r.json());
  }
}

/** The leading system message gets a cache breakpoint on models that only cache with one. */
export function withCacheBreakpoint(modelId: string, messages: AgentMessage[]): unknown[] {
  const first = messages[0];
  if (first?.role !== "system" || !needsCacheBreakpoint(modelId)) return messages;
  return [systemMessage(modelId, first.content), ...messages.slice(1)];
}

/** Parse an OpenAI-style chat completion body. Exported for tests. */
export function parseCompletion(body: unknown): Completion {
  const b = body as {
    error?: { message?: string };
    choices?: { message?: { content?: string | null; tool_calls?: { id?: string; function?: { name?: string; arguments?: string } }[] } }[];
    usage?: { prompt_tokens?: number; completion_tokens?: number; cost?: number };
    cache_discount?: number;
  };
  if (b?.error) throw new Error(`OpenRouter: ${b.error.message ?? "error"}`);
  const msg = b?.choices?.[0]?.message;
  if (!msg) throw new Error("OpenRouter sent no answer");
  const toolCalls: ToolCall[] = (msg.tool_calls ?? [])
    .filter((t) => t.function?.name)
    .map((t, i) => ({ id: t.id || `call_${i}`, name: t.function!.name!, arguments: t.function!.arguments ?? "{}" }));
  return {
    text: typeof msg.content === "string" ? msg.content : "",
    toolCalls,
    inputTokens: b.usage?.prompt_tokens ?? 0,
    outputTokens: b.usage?.completion_tokens ?? 0,
    costUSD: typeof b.usage?.cost === "number" ? b.usage.cost : null,
    ...cacheUsage(b.usage),
  };
}

/** Scripted model for tests and demo mode: plays back the turns it was given. */
export class ScriptedModel implements ChatModel {
  readonly label: string;
  calls = 0;
  readonly seen: AgentMessage[][] = [];

  constructor(
    readonly id: string,
    private readonly script: (Partial<Completion> | ((messages: AgentMessage[]) => Partial<Completion>))[],
    readonly price: Price | null = null,
    readonly paid = false,
  ) {
    this.label = id;
  }

  async complete(messages: AgentMessage[]): Promise<Completion> {
    this.seen.push(messages.slice());
    const step = this.script[Math.min(this.calls++, this.script.length - 1)];
    const c = typeof step === "function" ? step(messages) : step ?? {};
    return { text: "", toolCalls: [], inputTokens: 1000, outputTokens: 100, costUSD: null, ...c };
  }
}
