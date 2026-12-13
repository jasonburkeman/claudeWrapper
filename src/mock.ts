// Demo mode: a simulated Agent SDK query() so the command center works without an API key.
// It models the prompt cache per model (a model switch makes the next turn cold) and prices
// tokens from the same table the router uses, so costs and cache hit rates behave realistically.

import type { Options, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { HANDOFF_PROMPT, type QueryFn } from "./session.js";
import { inputPrice, MODELS, outputPrice, tierOfModel, type Tier } from "./models.js";

const SYSTEM_TOKENS = 3_000;
const tokens = (s: string) => Math.max(1, Math.ceil(s.length / 4));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let counter = 0;

/** Shared knobs; demo seeding sets delayMs to 0 so startup is instant. */
export const mockSettings = { delayMs: 120 };

/** Demo plan usage, shared across demo sessions like a real plan's 5-hour window. */
const demoPlan = { used: 0.35, resetsAt: Math.floor(Date.now() / 1000) + 3 * 3600 };

export function mockQuery(opts: { delayMs?: number } = {}): QueryFn {
  const delayOf = () => opts.delayMs ?? mockSettings.delayMs;
  return ({ prompt, options }: { prompt: AsyncIterable<SDKUserMessage>; options?: Options }) => {
    const sessionId = options?.resume && options.forkSession ? `demo-fork-${++counter}` : options?.resume ?? `demo-${Date.now().toString(36)}-${++counter}`;
    let model = options?.model ?? MODELS[1].id;
    let effort: string = (options?.effort as string) ?? "medium";
    let history = SYSTEM_TOKENS + (options?.resume ? 20_000 : 0);
    let cachedModel: string | null = null;
    let cachedTokens = 0;
    let cumulative = 0;
    let interrupted = false;
    let compactAt = Number((options?.settings as { autoCompactWindow?: number } | undefined)?.autoCompactWindow) || 0;

    async function* gen() {
      for await (const m of prompt) {
        interrupted = false;
        // Attachments: images and PDFs count as ~1,500 tokens each in the demo, and show as [image] / [pdf].
        const content = m.message.content as string | { type: string; text?: string }[];
        const text = typeof content === "string" ? content
          : content.map((b) => b.type === "text" ? b.text ?? "" : `[${b.type === "document" ? "pdf" : b.type}]`).join(" ") + " " + "x".repeat(6_000 * content.filter((b) => b.type !== "text").length);
        const tier = (tierOfModel(model) ?? 1) as Tier;
        history += tokens(text);
        // Auto-compact like Claude Code: past ~90% of the window, older turns become a short summary.
        if (compactAt && history > compactAt * 0.9) {
          const pre = history;
          history = SYSTEM_TOKENS + 2_000 + tokens(text);
          cachedModel = null;
          yield { type: "system", subtype: "compact_boundary", session_id: sessionId, uuid: `c-${counter}`, compact_metadata: { trigger: "auto", pre_tokens: pre, post_tokens: history } };
        }

        // Cache model: same model → read what was cached; new model → everything is a cold write.
        const warm = cachedModel === model ? Math.min(cachedTokens, history) : 0;
        const cacheWrite = history - warm;
        const input = 0;

        const isSummary = text.startsWith(HANDOFF_PROMPT.slice(0, 30));
        const reply = isSummary ? demoSummary() : demoReply(MODELS[tier].label, effort, text);
        const chunks = reply.match(/.{1,40}(\s|$)/g) ?? [reply];
        let produced = "";
        for (const c of chunks) {
          if (interrupted) break;
          await sleep(delayOf());
          produced += c;
        }
        const output = tokens(produced) + (effort === "high" || effort === "xhigh" ? 400 : effort === "medium" ? 150 : 30);
        const cost =
          (warm * MODELS[tier].cacheRead +
            cacheWrite * inputPrice(tier, history) * MODELS[tier].cacheWriteMultiplier +
            output * outputPrice(tier, history)) /
          1e6;
        cumulative += cost;
        history += output;
        cachedModel = model;
        cachedTokens = history;

        yield {
          type: "assistant", parent_tool_use_id: null, session_id: sessionId, uuid: `a-${counter}`,
          message: {
            model, role: "assistant",
            content: [{ type: "text", text: produced + (interrupted ? " [interrupted]" : "") }],
            usage: { input_tokens: input, cache_read_input_tokens: warm, cache_creation_input_tokens: cacheWrite, output_tokens: output },
          },
        };
        // Plan usage, like Claude Code sends on a Max sign-in: the 5-hour window fills with spend.
        demoPlan.used = Math.min(0.99, demoPlan.used + cost / 2);
        yield {
          type: "rate_limit_event", session_id: sessionId, uuid: `r-${counter}`,
          rate_limit_info: { status: demoPlan.used >= 0.9 ? "allowed_warning" : "allowed", rateLimitType: "five_hour", utilization: demoPlan.used, resetsAt: demoPlan.resetsAt },
        };
        yield {
          type: "result", subtype: interrupted ? "error_during_execution" : "success", is_error: interrupted,
          result: produced, session_id: sessionId, total_cost_usd: cumulative,
          modelUsage: { [model]: { inputTokens: input, outputTokens: output, cacheReadInputTokens: warm, cacheCreationInputTokens: cacheWrite, costUSD: cost, webSearchRequests: 0, contextWindow: 1_000_000, maxOutputTokens: 128_000 } },
        };
      }
    }

    const it = gen();
    return Object.assign(it, {
      interrupt: async () => { interrupted = true; return undefined; },
      setModel: async (m?: string) => { model = m ?? MODELS[1].id; },
      applyFlagSettings: async (s: { effortLevel?: string | null; autoCompactWindow?: number | null }) => {
        if (s.effortLevel) effort = s.effortLevel;
        if (s.autoCompactWindow !== undefined) compactAt = s.autoCompactWindow ?? 0;
      },
    }) as never;
  };
}

function demoReply(label: string, effort: string, text: string): string {
  const short = text.replace(/<handoff-summary>[\s\S]*<\/handoff-summary>\s*/, "").slice(0, 80);
  return `(demo reply from ${label}, effort ${effort}) This is a simulated answer to "${short}". In live mode this would be Claude's real response, with tool calls and file edits shown here as they happen. The routing badge above shows why this model was picked.`;
}

function demoSummary(): string {
  return [
    "Goal: (demo) finish the current task on a cheaper model.",
    "Decisions made: routing policy set; Opus used for the design work.",
    "Current state: last turn was interrupted mid-answer.",
    "Open issues: none recorded in demo mode.",
    "Key files and commands: src/router.ts, npm test.",
  ].join("\n");
}
