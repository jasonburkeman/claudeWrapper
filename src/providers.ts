// Other models (non-Claude) through OpenRouter: plain chat, no tools, no file access.
// Claude stays on the Agent SDK; Auto never picks these.
//
// Key handling:
//   PC:     OPENROUTER_API_KEY in the environment (never saved by the app).
//   Hosted: the Worker secret OPENROUTER_API_KEY. The container only gets a placeholder and
//           CW_OPENROUTER=1; the Worker's Egress swaps in the real key for openrouter.ai.
//
// API (verified against openrouter.ai docs, Dec 2026):
//   GET  /api/v1/models                 public list: id, name, context_length, pricing.{prompt,completion} (USD per token, strings)
//   POST /api/v1/chat/completions       OpenAI-style; stream: true sends SSE "data: {chunk}" lines and "data: [DONE]";
//                                       usage {prompt_tokens, completion_tokens, cost} is always included (cost in USD credits).

export const OPENROUTER_BASE = "https://openrouter.ai/api/v1";

export interface ExternalModel {
  id: string;
  name: string;
  /** Company, from the id prefix ("openai", "google", ...). */
  provider: string;
  contextLength: number;
  /** USD per 1M tokens. */
  inPerM: number;
  outPerM: number;
  /** Shown first in the picker. */
  featured: boolean;
  /** OpenRouter lists "tools" in supported_parameters: it can drive the agent loop. */
  supportsTools?: boolean;
}

export interface ChatTurn { role: "user" | "assistant"; content: string }

export interface ExternalResult {
  text: string;
  /** All prompt tokens, cached ones included (OpenRouter's prompt_tokens). */
  inputTokens: number;
  outputTokens: number;
  costUSD: number;
  /** Prompt tokens read from / written to the provider's cache (prompt_tokens_details). */
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  /** What caching saved on this call, USD (OpenRouter's cache_discount; negative when a write cost extra). */
  cacheDiscountUSD?: number;
}

export interface ExternalProvider {
  /** False when no key is set: the picker says how to add one. */
  configured(): boolean;
  models(): Promise<ExternalModel[]>;
  chat(model: string, messages: ChatTurn[], opts: ChatOpts): Promise<ExternalResult>;
}

export interface ChatOpts {
  system: string;
  onDelta: (t: string) => void;
  signal?: AbortSignal;
  /** The wrapper's session id: OpenRouter keeps the conversation on one provider so its prompt cache gets hits. */
  sessionId?: string;
}

// ---------- prompt caching (openrouter.ai/docs/guides/best-practices/prompt-caching, checked Dec 2026) ----------
// OpenAI, Grok, Moonshot, DeepSeek, Z.AI and Gemini 2.5+ cache automatically. Alibaba's Qwen models
// below only cache with a cache_control breakpoint. Claude isn't offered through OpenRouter here.
// Sticky routing: with session_id set, every request of a conversation goes to the same provider,
// so its cache is the one that gets read.
const EXPLICIT_CACHE = /^qwen\/(qwen3-max|qwen-plus|qwen3\.6-plus|qwen3-coder-plus|qwen3-coder-flash)(:|$)/;

/** True when the model only caches with an explicit cache_control breakpoint. */
export function needsCacheBreakpoint(modelId: string): boolean {
  return EXPLICIT_CACHE.test(modelId);
}

/**
 * The system message, with a cache breakpoint on it for models that need one. The system prompt is
 * the stable start of every request, so it's where the cache pays. Plain string for everyone else.
 */
export function systemMessage(modelId: string, text: string): { role: "system"; content: string | { type: "text"; text: string; cache_control: { type: "ephemeral" } }[] } {
  return needsCacheBreakpoint(modelId)
    ? { role: "system", content: [{ type: "text", text, cache_control: { type: "ephemeral" } }] }
    : { role: "system", content: text };
}

/** OpenRouter's session_id: at most 256 characters. */
export function routingSession(id: string | undefined): { session_id: string } | Record<string, never> {
  return id ? { session_id: id.slice(0, 256) } : {};
}

/** Cache figures from an OpenRouter usage block (and the response's cache_discount). */
export function cacheUsage(u: unknown, discount?: unknown): Pick<ExternalResult, "cacheReadTokens" | "cacheWriteTokens" | "cacheDiscountUSD"> {
  const d = (u as { prompt_tokens_details?: { cached_tokens?: unknown; cache_write_tokens?: unknown } } | undefined)?.prompt_tokens_details;
  const out: Pick<ExternalResult, "cacheReadTokens" | "cacheWriteTokens" | "cacheDiscountUSD"> = {};
  if (typeof d?.cached_tokens === "number") out.cacheReadTokens = d.cached_tokens;
  if (typeof d?.cache_write_tokens === "number") out.cacheWriteTokens = d.cache_write_tokens;
  if (typeof discount === "number" && Number.isFinite(discount)) out.cacheDiscountUSD = discount;
  return out;
}

/** Providers shown first. Claude is left out on purpose: it runs natively with tools. */
const FEATURED_PREFIXES = ["openai/", "google/", "x-ai/", "deepseek/", "meta-llama/", "mistralai/", "qwen/", "moonshotai/"];

export function toModels(data: unknown): ExternalModel[] {
  const list = (data as { data?: unknown[] })?.data;
  if (!Array.isArray(list)) return [];
  const out: ExternalModel[] = [];
  for (const raw of list) {
    const m = raw as { id?: unknown; name?: unknown; context_length?: unknown; pricing?: { prompt?: unknown; completion?: unknown }; supported_parameters?: unknown; architecture?: { input_modalities?: unknown; output_modalities?: unknown } };
    if (typeof m.id !== "string" || m.id.startsWith("anthropic/")) continue;
    if (!isChatModel(m.id, m.architecture)) continue;
    const inP = Number(m.pricing?.prompt), outP = Number(m.pricing?.completion);
    if (!Number.isFinite(inP) || !Number.isFinite(outP) || inP < 0 || outP < 0) continue; // "-1" = variable pricing (routers)
    out.push({
      id: m.id,
      name: typeof m.name === "string" ? m.name : m.id,
      provider: m.id.split("/")[0]!,
      contextLength: Number(m.context_length) || 0,
      inPerM: Math.round(inP * 1e6 * 1000) / 1000,
      outPerM: Math.round(outP * 1e6 * 1000) / 1000,
      featured: FEATURED_PREFIXES.some((p) => m.id!.toString().startsWith(p)),
      supportsTools: Array.isArray(m.supported_parameters) && m.supported_parameters.includes("tools"),
    });
  }
  return out.sort((a, b) => Number(b.featured) - Number(a.featured) || a.provider.localeCompare(b.provider) || a.name.localeCompare(b.name));
}

/**
 * Can this model answer /chat/completions with text? Leaves out batch-only variants (":batch" ids
 * answer HTTP 404 "cannot be used with the chat/completions endpoint") and models that don't take
 * or don't produce text (image, audio or embedding only).
 */
export function isChatModel(id: string, arch?: { input_modalities?: unknown; output_modalities?: unknown }): boolean {
  const variant = id.includes(":") ? id.slice(id.lastIndexOf(":") + 1).toLowerCase() : "";
  if (variant === "batch" || variant === "async") return false;
  const has = (v: unknown) => !Array.isArray(v) || v.includes("text");
  return has(arch?.input_modalities) && has(arch?.output_modalities);
}

/** Parse an SSE body into chunks. Tolerates comments (": OPENROUTER PROCESSING") and split lines. */
export async function* sseChunks(body: ReadableStream<Uint8Array>): AsyncGenerator<Record<string, unknown>> {
  const dec = new TextDecoder();
  let buf = "";
  for await (const part of body as unknown as AsyncIterable<Uint8Array>) {
    buf += dec.decode(part, { stream: true });
    let i: number;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (data === "[DONE]") return;
      try { yield JSON.parse(data) as Record<string, unknown>; } catch { /* partial or keep-alive */ }
    }
  }
}

export class OpenRouter implements ExternalProvider {
  private cache: { at: number; models: ExternalModel[] } | null = null;

  constructor(
    private readonly key: () => string | undefined = () => process.env.OPENROUTER_API_KEY,
    private readonly fetchFn: typeof fetch = fetch,
  ) {}

  configured(): boolean {
    return Boolean(this.key());
  }

  async models(): Promise<ExternalModel[]> {
    if (this.cache && Date.now() - this.cache.at < 60 * 60_000) return this.cache.models;
    const r = await this.fetchFn(`${OPENROUTER_BASE}/models`, { headers: this.headers() });
    if (!r.ok) throw new Error(`OpenRouter model list failed (HTTP ${r.status})`);
    const models = toModels(await r.json());
    this.cache = { at: Date.now(), models };
    return models;
  }

  async chat(model: string, messages: ChatTurn[], opts: ChatOpts): Promise<ExternalResult> {
    if (!this.configured()) throw new Error("No OpenRouter key set");
    const r = await this.fetchFn(`${OPENROUTER_BASE}/chat/completions`, {
      method: "POST",
      headers: { ...this.headers(), "content-type": "application/json" },
      body: JSON.stringify({ model, stream: true, messages: [systemMessage(model, opts.system), ...messages], ...routingSession(opts.sessionId) }),
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
    if (!r.ok || !r.body) {
      const detail = await r.text().catch(() => "");
      throw new Error(`OpenRouter answered HTTP ${r.status}${detail ? `: ${detail.slice(0, 300)}` : ""}`);
    }
    const res: ExternalResult = { text: "", inputTokens: 0, outputTokens: 0, costUSD: 0 };
    for await (const c of sseChunks(r.body)) {
      const err = c.error as { message?: string } | undefined;
      if (err) throw new Error(`OpenRouter: ${err.message ?? "error"}`);
      const delta = (c.choices as { delta?: { content?: string } }[] | undefined)?.[0]?.delta?.content;
      if (delta) { res.text += delta; opts.onDelta(delta); }
      const u = c.usage as { prompt_tokens?: number; completion_tokens?: number; cost?: number } | undefined;
      if (u) {
        res.inputTokens = u.prompt_tokens ?? res.inputTokens;
        res.outputTokens = u.completion_tokens ?? res.outputTokens;
        res.costUSD = typeof u.cost === "number" ? u.cost : res.costUSD;
        Object.assign(res, cacheUsage(u, c.cache_discount));
      }
    }
    return res;
  }

  private headers(): Record<string, string> {
    const k = this.key();
    // X-Title shows in OpenRouter's activity page; no personal details.
    return { ...(k ? { authorization: `Bearer ${k}` } : {}), "x-title": "claudeWrapper" };
  }
}

/** Demo mode: a few fake models and canned replies, no network. */
export class DemoProvider implements ExternalProvider {
  configured(): boolean { return true; }
  async models(): Promise<ExternalModel[]> {
    return [
      { id: "openai/gpt-demo", name: "GPT (demo)", provider: "openai", contextLength: 128_000, inPerM: 1.25, outPerM: 10, featured: true },
      { id: "google/gemini-demo", name: "Gemini (demo)", provider: "google", contextLength: 1_000_000, inPerM: 1.25, outPerM: 10, featured: true },
      { id: "meta-llama/llama-demo", name: "Llama (demo)", provider: "meta-llama", contextLength: 128_000, inPerM: 0.1, outPerM: 0.3, featured: true },
    ];
  }
  async chat(model: string, messages: ChatTurn[], opts: ChatOpts): Promise<ExternalResult> {
    const last = messages[messages.length - 1]?.content ?? "";
    const text = `(${model}, simulated) You said: ${last.slice(0, 120)}`;
    for (const w of text.match(/\S+\s*/g) ?? []) opts.onDelta(w);
    return { text, inputTokens: Math.ceil(messages.map((m) => m.content).join(" ").length / 4), outputTokens: Math.ceil(text.length / 4), costUSD: 0.00002 };
  }
}

/** Plain-chat system prompt: be honest that there are no tools here. */
export function externalSystemPrompt(projectName: string): string {
  return `You are a general assistant inside a developer's command center, chatting about the project "${projectName}". In this chat you have no tools: you cannot read or change files, run commands, or browse. If the user needs that, say they can switch the model back to Claude (Auto). Earlier assistant turns in this conversation may have come from other models.`;
}

/**
 * Last part of the chat as plain turns, within a rough character budget, and the older turns left out.
 *
 * The cut moves in steps of a third of the budget, not one message at a time, so the start of the
 * history (and the provider's prompt cache for it) stays the same for several turns in a row.
 */
export function historyCut(messages: { role: string; text: string }[], maxChars = 60_000): { turns: ChatTurn[]; dropped: ChatTurn[] } {
  const all = messages.filter((m) => (m.role === "user" || m.role === "assistant") && m.text.trim())
    .map((m) => ({ role: m.role as ChatTurn["role"], content: m.text }));
  const total = all.reduce((n, m) => n + m.content.length, 0);
  let skip = 0;
  if (total > maxChars) {
    const step = Math.max(1, Math.floor(maxChars / 3));
    // Drop whole steps from the front: the cut only moves when the total crosses the next step.
    const drop = Math.ceil((total - maxChars) / step) * step;
    let seen = 0;
    while (skip < all.length - 1 && seen < drop) seen += all[skip++]!.content.length;
  }
  while (all[skip]?.role === "assistant") skip++;
  return { turns: all.slice(skip), dropped: all.slice(0, skip) };
}

export function historyFor(messages: { role: string; text: string }[], maxChars = 60_000): ChatTurn[] {
  return historyCut(messages, maxChars).turns;
}
