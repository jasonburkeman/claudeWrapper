// Session launcher (design §2, §5.4). Wraps one Claude Agent SDK query() in streaming-input
// mode so the wrapper can change model and effort between turns, and interrupt a running turn.
//
// Agent SDK calls used (verified against @anthropic-ai/claude-agent-sdk 0.3.335 sdk.d.ts):
//   query({ prompt: AsyncIterable<SDKUserMessage>, options: { model, effort, cwd, resume, forkSession } })
//   Query.interrupt()                         stop the running turn
//   Query.setModel(model)                     model for subsequent responses (streaming input only)
//   Query.applyFlagSettings({ effortLevel })  effort mid-session (streaming input only)

import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import {
  query as sdkQuery,
  type Options,
  type Query,
  type SDKMessage,
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { MODELS, type Effort, type Tier } from "./models.js";
import type { HandoffMode } from "./router.js";

export type QueryFn = (params: { prompt: AsyncIterable<SDKUserMessage>; options?: Options }) => Query;

/**
 * Hosted mode sets CW_CLAUDE_NICE (see cli.ts). Claude Code processes then start at that much lower
 * CPU priority than the dashboard itself. On the container's half CPU, two Claude Code processes
 * starting at once (the Haiku check and the session) used to starve the web app for minutes; the
 * dashboard then failed its health checks and was restarted, which wiped the clone it had just made.
 */
export function claudeNice(env: NodeJS.ProcessEnv = process.env): number | null {
  const n = Number(env.CW_CLAUDE_NICE);
  return Number.isInteger(n) && n > 0 && n <= 19 ? n : null;
}

/** Agent SDK options that run Claude Code under `nice` when claudeNice() is set; otherwise none. */
export function gentleSpawnOptions(env: NodeJS.ProcessEnv = process.env): Pick<Options, "spawnClaudeCodeProcess"> {
  const n = claudeNice(env);
  if (n === null) return {};
  return {
    spawnClaudeCodeProcess: ({ command, args, cwd, env: childEnv, signal }) =>
      spawn("nice", ["-n", String(n), command, ...args], { cwd, env: childEnv, signal, stdio: ["pipe", "pipe", "pipe"] }),
  };
}

/** The real Agent SDK query(), with gentleSpawnOptions() applied. */
export const defaultQuery: QueryFn = (params) => sdkQuery({ ...params, options: { ...gentleSpawnOptions(), ...params.options } });

export interface SessionOptions {
  cwd: string;
  tier: Tier;
  effort: Effort;
  permissionMode?: Options["permissionMode"];
  /** Injected for tests; defaults to the real Agent SDK. */
  queryFn?: QueryFn;
  /** Extra SDK options (e.g. persistSession: false for the connection test). */
  extra?: Partial<Options>;
  /** Claude Code's autoCompactWindow: compact (summarize older turns) once the context nears this many tokens. null = Claude Code's default. */
  compactWindow?: number | null;
}

export interface TurnUsage {
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
  costUSD: number;
}

/** Main-thread token totals for one turn, summed over its API requests. */
export interface TurnTokens {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
}

export type SessionEvent =
  | { type: "message"; message: SDKMessage }
  /** `usage` is cumulative per model for the whole query, as the SDK reports it. */
  | { type: "turn-end"; ok: boolean; text: string; costUSD: number; usage: TurnUsage[]; turn: TurnTokens }
  | { type: "model"; tier: Tier; effort: Effort; reason: string }
  | { type: "interrupted" }
  /** Claude Code summarized older turns to make room (context trimming). */
  | { type: "compacted"; trigger: "manual" | "auto"; preTokens: number; postTokens: number | null }
  | { type: "closed" };

/** Minimal async queue used as the streaming prompt. */
class InputQueue implements AsyncIterable<SDKUserMessage> {
  private items: SDKUserMessage[] = [];
  private waiters: ((r: IteratorResult<SDKUserMessage>) => void)[] = [];
  private done = false;

  push(m: SDKUserMessage): void {
    if (this.done) throw new Error("session is closed");
    const w = this.waiters.shift();
    if (w) w({ value: m, done: false });
    else this.items.push(m);
  }

  isClosed(): boolean {
    return this.done;
  }

  close(): void {
    this.done = true;
    for (const w of this.waiters.splice(0)) w({ value: undefined, done: true });
  }

  [Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    return {
      next: () => {
        const m = this.items.shift();
        if (m) return Promise.resolve({ value: m, done: false });
        if (this.done) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => this.waiters.push(resolve));
      },
    };
  }
}

/** blocks: images and PDFs (src/attachments.ts), sent before the text, as the Messages API recommends. */
export function userMessage(text: string, blocks: unknown[] = []): SDKUserMessage {
  return {
    type: "user",
    message: { role: "user", content: blocks.length ? [...blocks, { type: "text", text }] : text },
    parent_tool_use_id: null,
    origin: { kind: "human" },
  } as SDKUserMessage;
}

export class WrappedSession extends EventEmitter {
  tier: Tier;
  effort: Effort;
  sessionId: string | null = null;
  running = false;
  totalCostUSD = 0;
  /** Prompt size of the latest main-thread request (input + cache read + cache write). */
  contextTokens = 0;
  /** Auto-compact window in effect, null = Claude Code's default. */
  compactWindow: number | null;
  private turnTokens: TurnTokens = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };

  private input = new InputQueue();
  private q: Query;
  private readonly queryFn: QueryFn;
  private readonly opts: SessionOptions;
  private pump: Promise<void>;
  private lastCumulativeCost = 0;
  /** Set once the Claude Code process has stopped (crashed, failed to start, or closed). */
  dead = false;
  /** Why it stopped, in Claude Code's words, plus the end of its error output. */
  lastError: string | null = null;
  private stderrTail = "";

  constructor(opts: SessionOptions, resumeFrom?: { sessionId: string; fork: boolean }) {
    super();
    this.opts = opts;
    this.tier = opts.tier;
    this.effort = opts.effort;
    this.compactWindow = opts.compactWindow ?? null;
    this.queryFn = opts.queryFn ?? defaultQuery;
    this.q = this.queryFn({
      prompt: this.input,
      options: {
        cwd: opts.cwd,
        model: MODELS[opts.tier].id,
        effort: opts.effort,
        permissionMode: opts.permissionMode ?? "default",
        includePartialMessages: true, // stream text as Claude writes it, not only when a message is complete
        stderr: (d: string) => { this.stderrTail = (this.stderrTail + d).slice(-4000); },
        ...(opts.extra ?? {}),
        ...(this.compactWindow ? { settings: { ...(typeof opts.extra?.settings === "object" ? opts.extra.settings : {}), autoCompactWindow: this.compactWindow } } : {}),
        ...(resumeFrom ? { resume: resumeFrom.sessionId, forkSession: resumeFrom.fork } : {}),
      },
    });
    this.pump = this.consume();
  }

  /** Send a user message. Resolves when the turn ends. */
  send(text: string, blocks: unknown[] = []): Promise<Extract<SessionEvent, { type: "turn-end" }>> {
    const done = new Promise<Extract<SessionEvent, { type: "turn-end" }>>((resolve) => {
      const on = (e: SessionEvent) => {
        if (e.type === "turn-end") {
          this.off("event", on);
          resolve(e);
        }
      };
      this.on("event", on);
    });
    this.running = true;
    this.turnTokens = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
    if (this.dead) {
      // The process is gone: fail this turn now instead of waiting forever.
      queueMicrotask(() => this.failTurn(this.lastError ?? "Claude Code is not running"));
      return done;
    }
    this.input.push(userMessage(text, blocks));
    return done;
  }

  async setTier(tier: Tier, reason: string): Promise<void> {
    if (tier === this.tier) return;
    await this.q.setModel(MODELS[tier].id);
    this.tier = tier;
    this.emitEvent({ type: "model", tier, effort: this.effort, reason });
  }

  async setEffort(effort: Effort, reason: string): Promise<void> {
    if (effort === this.effort) return;
    await this.q.applyFlagSettings({ effortLevel: effort });
    this.effort = effort;
    this.emitEvent({ type: "model", tier: this.tier, effort, reason });
  }

  /** Change when Claude Code compacts this conversation (null = its default). */
  async setCompactWindow(tokens: number | null): Promise<void> {
    if (tokens === this.compactWindow) return;
    await this.q.applyFlagSettings({ autoCompactWindow: tokens });
    this.compactWindow = tokens;
  }

  /** Force stop: interrupt the running turn (D3). The SDK closes open tool calls itself. */
  async interrupt(): Promise<void> {
    await this.q.interrupt();
    this.running = false;
    this.emitEvent({ type: "interrupted" });
  }

  async close(): Promise<void> {
    this.input.close();
    await this.pump.catch(() => undefined);
    this.emitEvent({ type: "closed" });
  }

  private emitEvent(e: SessionEvent): void {
    this.emit("event", e);
  }

  /** End the current turn as failed, so callers never wait on a turn that can't finish. */
  private failTurn(reason: string): void {
    if (!this.running) return;
    this.running = false;
    this.emitEvent({ type: "turn-end", ok: false, text: reason, costUSD: 0, usage: [], turn: { ...this.turnTokens } });
  }

  private async consume(): Promise<void> {
    try {
      await this.consumeInner();
      if (!this.input.isClosed()) this.lastError ??= "Claude Code stopped unexpectedly";
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      const tail = this.stderrTail.trim().split("\n").slice(-3).join(" ").trim();
      this.lastError = tail && !msg.includes(tail) ? `${msg} (${tail})` : msg;
    } finally {
      this.dead = true;
      this.failTurn(this.lastError ?? "Claude Code stopped");
    }
  }

  private async consumeInner(): Promise<void> {
    for await (const m of this.q) {
      if ("session_id" in m && typeof m.session_id === "string") this.sessionId = m.session_id;
      if (m.type === "assistant" && m.parent_tool_use_id === null) {
        const u = m.message.usage;
        const ctx = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
        if (ctx > 0) this.contextTokens = ctx;
        this.turnTokens.input += u.input_tokens ?? 0;
        this.turnTokens.cacheRead += u.cache_read_input_tokens ?? 0;
        this.turnTokens.cacheWrite += u.cache_creation_input_tokens ?? 0;
        this.turnTokens.output += u.output_tokens ?? 0;
      }
      this.emitEvent({ type: "message", message: m });
      if (m.type === "system" && m.subtype === "compact_boundary") {
        const md = (m as { compact_metadata?: { trigger?: "manual" | "auto"; pre_tokens?: number; post_tokens?: number } }).compact_metadata;
        this.emitEvent({ type: "compacted", trigger: md?.trigger ?? "auto", preTokens: md?.pre_tokens ?? 0, postTokens: md?.post_tokens ?? null });
      }
      if (m.type === "result") {
        // total_cost_usd is cumulative across turns in streaming-input sessions.
        const turnCost = Math.max(0, m.total_cost_usd - this.lastCumulativeCost);
        this.lastCumulativeCost = m.total_cost_usd;
        this.totalCostUSD = m.total_cost_usd;
        const usage: TurnUsage[] = Object.entries(m.modelUsage ?? {}).map(([model, u]) => ({
          model,
          inputTokens: u.inputTokens,
          outputTokens: u.outputTokens,
          cacheReadInputTokens: u.cacheReadInputTokens,
          cacheCreationInputTokens: u.cacheCreationInputTokens,
          costUSD: u.costUSD,
        }));
        this.running = false;
        this.emitEvent({
          type: "turn-end",
          ok: m.subtype === "success" && !m.is_error,
          text: m.subtype === "success" ? m.result : (("errors" in m && Array.isArray(m.errors) && m.errors.length ? m.errors.join("; ") : "") || m.subtype),
          costUSD: turnCost,
          usage,
          turn: { ...this.turnTokens },
        });
      }
    }
  }

  /**
   * Force stop and switch (design §5.4).
   * - "full": interrupt, then setModel on the same session (history kept, cache rebuilt).
   * - "summary": interrupt, have Haiku write a handoff summary from a fork of this session,
   *   then start a fresh session on the target seeded with that summary.
   * Returns the session to use from now on (may be a new one).
   */
  async forceStopAndSwitch(tier: Tier, mode: HandoffMode, reason: string): Promise<WrappedSession> {
    if (this.running) await this.interrupt();
    if (mode === "full") {
      await this.setTier(tier, `force switch: ${reason}`);
      return this;
    }
    if (!this.sessionId) throw new Error("no session id yet; cannot build a summary handoff");
    const summary = await this.writeHandoffSummary();
    await this.close();
    const next = new WrappedSession({ ...this.opts, tier, effort: this.effort, compactWindow: this.compactWindow });
    next.emitEvent({ type: "model", tier, effort: this.effort, reason: `summary handoff: ${reason}` });
    next.pendingSeed = summary;
    return next;
  }

  /** Text to prepend to the first message of a summary-handoff session. */
  pendingSeed: string | null = null;

  private async writeHandoffSummary(): Promise<string> {
    const fork = new WrappedSession(
      { ...this.opts, tier: 0, effort: "low", permissionMode: "plan" },
      { sessionId: this.sessionId!, fork: true },
    );
    try {
      const r = await fork.send(HANDOFF_PROMPT);
      this.totalCostUSD += r.costUSD;
      return r.text;
    } finally {
      await fork.close();
    }
  }
}

export const HANDOFF_PROMPT = `Write a handoff summary of this conversation for another model that will continue the work.
Use these headings: Goal, Decisions made, Current state, Open issues, Key files and commands.
Be specific (paths, names, error messages). No preamble. Do not use any tools.`;

export function seedMessage(summary: string, text: string): string {
  return `<handoff-summary>\n${summary}\n</handoff-summary>\n\nThe previous turn was interrupted and moved to you with the summary above. Continue from that state.\n\n${text}`;
}
