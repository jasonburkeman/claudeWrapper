// Context trimming: send less of the old conversation on every turn, without losing the thread.
//
// Claude: Claude Code compacts its own conversation (summarizes older turns) when the context
// window fills. The wrapper sets Claude Code's `autoCompactWindow` setting lower, so it compacts
// earlier and later turns re-send far fewer tokens. Same session, same summarizer, same fallbacks
// as Claude Code's own /compact. Off for security and schema work, where detail matters more.
//
// Other models (plain chat): old turns past the history budget used to be dropped. Now a Haiku
// summary of them goes into the system prompt. If the summary fails, the turn goes ahead without
// it, exactly as before.
//
// Files: nothing to trim. Claude and the agent tools read files on demand; the wrapper never
// pastes whole files into a prompt.

import { tmpdir } from "node:os";
import type { SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { MODELS } from "./models.js";
import type { ChatTurn } from "./providers.js";
import { userMessage, type QueryFn } from "./session.js";

/** Claude Code refuses an auto-compact window below this. */
export const MIN_COMPACT_WINDOW = 100_000;
export const DEFAULT_TRIM_AT = 120_000;

/** Writes a summary of older turns, given the previous summary (if any). null = couldn't. */
export type Summarizer = (previous: string | null, turns: ChatTurn[]) => Promise<{ text: string; costUSD: number } | null>;

export const SUMMARY_SYSTEM = `You compress the older part of a chat between a developer and an AI assistant, so a model can continue the chat without it.
Write at most 250 words, plain text. Keep: the goal, decisions made, facts and numbers given, names (files, functions, people's roles), open questions. Drop pleasantries and anything later turns replaced.
If a previous summary is given, merge it with the new turns into one summary. No preamble.`;

export function summaryPrompt(previous: string | null, turns: ChatTurn[]): string {
  const body = turns.map((t) => `${t.role === "user" ? "Developer" : "Assistant"}: ${t.content.slice(0, 4_000)}`).join("\n\n");
  return `${previous ? `Previous summary:\n${previous}\n\n` : ""}Older turns to fold in:\n\n${body.slice(0, 60_000)}`;
}

/** One Haiku turn through the Agent SDK: no tools, nothing saved. Same shape as the Haiku check. */
export function haikuSummarizer(queryFn: QueryFn, timeoutMs = 30_000): Summarizer {
  return async (previous, turns) => {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), timeoutMs);
    async function* one(): AsyncIterable<SDKUserMessage> { yield userMessage(summaryPrompt(previous, turns)); }
    try {
      const q = queryFn({
        prompt: one(),
        options: {
          model: MODELS[0].id, effort: "low", maxTurns: 1, tools: [], persistSession: false, settingSources: [],
          systemPrompt: SUMMARY_SYSTEM, cwd: tmpdir(), abortController: abort,
        },
      });
      for await (const m of q as AsyncIterable<{ type: string; subtype?: string; result?: string; total_cost_usd?: number }>) {
        if (m.type !== "result") continue;
        const text = m.subtype === "success" && typeof m.result === "string" ? m.result.trim() : "";
        return text.length >= 20 ? { text: text.slice(0, 4_000), costUSD: m.total_cost_usd ?? 0 } : null;
      }
      return null;
    } catch {
      return null; // offline, signed out, timeout: the turn goes on without a summary
    } finally {
      clearTimeout(timer);
    }
  };
}

/** The system prompt with the summary of older turns added at the end. */
export function withSummary(system: string, summary: string | null | undefined): string {
  return summary ? `${system}\n\nSummary of the earlier part of this chat (older turns are not shown):\n${summary}` : system;
}

/** Claude Code's auto-compact window for this session, or null to leave Claude Code's default. */
export function compactWindow(policy: { trimContext?: boolean; trimAtTokens?: number }, floorActive: boolean): number | null {
  if (policy.trimContext === false || floorActive) return null;
  return Math.max(MIN_COMPACT_WINDOW, Math.round(policy.trimAtTokens ?? DEFAULT_TRIM_AT));
}
