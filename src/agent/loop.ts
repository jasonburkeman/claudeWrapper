// The wrapper's own agent loop (docs/agent-harness.md §1): model ↔ tools in a scratch checkout,
// with the money guard before every paid call and checkpoints that can change the model mid-task.

import type { AgentMessage, ChatModel, Completion } from "./model.js";
import { callCostUSD, type MoneyGuard } from "./money.js";
import { TOOL_SPECS, type ToolBox, type ToolCallResult } from "./tools.js";
import type { Effort, Tier } from "../models.js";

export const AGENT_SYSTEM = `You are a coding agent working in a copy of the user's project. Use the tools to look around, make the change, and check it.
- Read before you edit. Keep changes small and in the project's style.
- edit_file needs the exact current text; read the file again if an edit fails.
- Commands run in bash in the project folder, and the project's installed dependencies (node_modules) are there. Run the project's tests when there are any. Commands that run code need the user's permission; if one is refused, don't retry it, find another way or explain.
- Never try to read or change files outside the project, and never print secrets.
- When done, call finish with a short summary: what changed, how you checked it, and anything left open.`;

/** What checkpoints look at (docs/agent-harness.md §3). */
export interface Signals {
  /** Test runs that failed in a row. */
  testFailStreak: number;
  /** The same tool error, repeated. */
  repeatedError: number;
  /** Commands the user refused. */
  refused: number;
  /** The last test run passed. */
  testsGreen: boolean;
}

export type CheckpointReason = "periodic" | "escalation" | "boundary";

export interface CheckpointInput {
  reason: CheckpointReason;
  step: number;
  model: ChatModel;
  signals: Signals;
  /** Rough tokens in the conversation now. */
  contextTokens: number;
}

/**
 * What a checkpoint decides: keep going, switch to another model in this loop, or hand the task
 * to Claude (Agent SDK) at a tier, in the same checkout.
 */
export type CheckpointDecision =
  | { action: "stay"; reason: string }
  | { action: "switch"; model: ChatModel; reason: string }
  | { action: "handoff"; tier: Tier; effort: Effort; reason: string };

export type Checkpoint = (c: CheckpointInput) => Promise<CheckpointDecision>;

export interface ApprovalRequest {
  model: ChatModel;
  /** "start": first paid call of the session; "more": the approved amount is used up; "switch": a checkpoint moved to this paid model. */
  kind: "start" | "more" | "switch";
  spentUSD: number;
  approvedUSD: number;
  /** Most that can be approved without breaking a cap. */
  headroomUSD: number;
  /** Worst case for the next call. */
  nextCallUSD: number;
  /** Estimate for the whole task, when the price is known. */
  estimate: { low: number; high: number } | null;
}

/** Ask Bart. Returns the total USD he approves for this session, or null to stop. */
export type Approver = (r: ApprovalRequest) => Promise<number | null>;

export type AgentEvent =
  | { type: "text"; text: string }
  | { type: "tool"; name: string; args: string }
  | { type: "tool-result"; name: string; result: ToolCallResult }
  | { type: "cost"; model: string; costUSD: number; sessionUSD: number }
  | { type: "checkpoint"; reason: CheckpointReason; from: string; to: string; why: string }
  | { type: "checkpoint-stay"; reason: CheckpointReason; model: string; why: string }
  | { type: "stopped"; why: string };

export interface AgentOptions {
  sessionId: string;
  task: string;
  model: ChatModel;
  tools: ToolBox;
  guard: MoneyGuard;
  approve: Approver;
  /** Optional: re-assess the model (PR B wires Auto in here). */
  checkpoint?: Checkpoint;
  /** Task estimate shown on the first approval. */
  estimate?: (m: ChatModel) => { low: number; high: number } | null;
  maxSteps?: number;
  /** Periodic checkpoint every N model calls. */
  checkpointEvery?: number;
  maxOutputTokens?: number;
  onEvent?: (e: AgentEvent) => void;
  signal?: AbortSignal;
  /** Earlier conversation to continue from (handoffs). */
  history?: AgentMessage[];
}

export type AgentStatus = "done" | "answered" | "max-steps" | "declined" | "cap" | "aborted" | "error" | "handoff";

export interface AgentResult {
  status: AgentStatus;
  summary: string;
  steps: number;
  costUSD: number;
  model: string;
  messages: AgentMessage[];
  /** Tokens over all model calls; input excludes cached tokens. */
  tokens: { input: number; cacheRead: number; cacheWrite: number; output: number };
  error?: string;
  /** status "handoff": continue on Claude at this tier and effort. */
  handoff?: { tier: Tier; effort: Effort; reason: string };
}

const TEST_CMD = /(^|\s)(npm( run)? test|npx (jest|vitest|mocha)|jest|vitest|mocha|pytest|go test|cargo test|dotnet test|node --test|tsx --test)\b/;
/** Trim old tool output once the conversation passes this many characters (~100K tokens). */
const TRIM_ABOVE_CHARS = 400_000;
/** Per-call allowance when the model's price is unknown. */
const UNKNOWN_PRICE_CALL_USD = 0.1;

export function approxTokens(messages: AgentMessage[]): number {
  let chars = 6_000; // tool specs + overhead
  for (const m of messages) {
    chars += (m.content ?? "").length;
    if (m.role === "assistant") for (const t of m.tool_calls ?? []) chars += t.function.arguments.length + 40;
  }
  return Math.ceil(chars / 4);
}

/**
 * Keep the conversation under budget: old tool output goes first, the latest 8 messages stay.
 * Once over budget it trims down to 70% in one go, so the start of the conversation (and the
 * provider's prompt cache for it) then stays unchanged for several steps instead of shifting every call.
 */
export function trimHistory(messages: AgentMessage[], maxChars = TRIM_ABOVE_CHARS): void {
  let total = messages.reduce((s, m) => s + (m.content ?? "").length, 0);
  if (total <= maxChars) return;
  const target = Math.floor(maxChars * 0.7);
  for (let i = 0; i < messages.length - 8 && total > target; i++) {
    const m = messages[i]!;
    if (m.role !== "tool" || m.content.length < 400) continue;
    total -= m.content.length - 40;
    m.content = "[older tool output removed to save space]";
  }
}

export async function runAgent(o: AgentOptions): Promise<AgentResult> {
  const maxSteps = o.maxSteps ?? 40;
  const every = o.checkpointEvery ?? 6;
  const maxOut = o.maxOutputTokens ?? 4_096;
  const emit = (e: AgentEvent) => o.onEvent?.(e);
  const messages: AgentMessage[] = o.history?.length ? o.history.slice() : [{ role: "system", content: AGENT_SYSTEM }];
  messages.push({ role: "user", content: o.task });
  const signals: Signals = { testFailStreak: 0, repeatedError: 0, refused: 0, testsGreen: false };
  let model = o.model;
  let cost = 0;
  const tokens = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
  let lastError = "";
  let lastText = "";
  let sinceCheckpoint = 0;
  let pending: CheckpointReason | null = null;
  let askedOnce = false;
  /** A checkpoint moved to a paid model: Bart approves that model before its first call. */
  let switchedToPaid = false;

  const end = (status: AgentStatus, summary: string, error?: string, handoff?: AgentResult["handoff"]): AgentResult => {
    if (status !== "done" && status !== "answered" && status !== "handoff") emit({ type: "stopped", why: summary });
    return { status, summary, steps: step, costUSD: cost, model: model.id, messages, tokens: { ...tokens }, ...(error ? { error } : {}), ...(handoff ? { handoff } : {}) };
  };

  let step = 0;
  for (; step < maxSteps; step++) {
    if (o.signal?.aborted) return end("aborted", "Stopped by the user.");

    // Checkpoint: every N calls, or straight away on a signal.
    if (o.checkpoint && step > 0 && (pending || sinceCheckpoint >= every)) {
      const reason = pending ?? "periodic";
      const next = await o.checkpoint({ reason, step, model, signals: { ...signals }, contextTokens: approxTokens(messages) });
      if (next.action === "handoff") {
        emit({ type: "checkpoint", reason, from: model.label, to: `Claude tier ${next.tier}`, why: next.reason });
        return end("handoff", next.reason, undefined, { tier: next.tier, effort: next.effort, reason: next.reason });
      }
      if (next.action === "switch" && next.model.id !== model.id) {
        emit({ type: "checkpoint", reason, from: model.label, to: next.model.label, why: next.reason });
        model = next.model;
        switchedToPaid = model.paid;
        signals.testFailStreak = 0;
        signals.repeatedError = 0;
      } else {
        emit({ type: "checkpoint-stay", reason, model: model.label, why: next.reason });
      }
      pending = null;
      sinceCheckpoint = 0;
    }

    // Money guard before every paid call.
    if (model.paid) {
      const worst = model.price ? callCostUSD(model.price, approxTokens(messages), maxOut) : UNKNOWN_PRICE_CALL_USD;
      let v = o.guard.check(o.sessionId, worst);
      if (v.ok && switchedToPaid) v = { ok: false, why: "needs-approval", approvedUSD: o.guard.approvedFor(o.sessionId), spentUSD: o.guard.spentInSession(o.sessionId) };
      while (!v.ok && v.why === "needs-approval") {
        const headroom = o.guard.headroom(o.sessionId);
        if (headroom < worst) { v = { ok: false, why: "session-cap", capUSD: o.guard.caps.perSessionUSD, spentUSD: v.spentUSD }; break; }
        const total = await o.approve({
          model, kind: switchedToPaid ? "switch" : askedOnce ? "more" : "start", spentUSD: v.spentUSD, approvedUSD: v.approvedUSD, headroomUSD: headroom,
          nextCallUSD: worst, estimate: o.estimate?.(model) ?? null,
        });
        askedOnce = true;
        const wasSwitch = switchedToPaid;
        switchedToPaid = false;
        if (total === null || (total <= v.approvedUSD && !wasSwitch)) return end("declined", `Paused: spending on ${model.label} was not approved.`);
        o.guard.approve(o.sessionId, total);
        v = o.guard.check(o.sessionId, worst);
      }
      if (!v.ok) {
        const which = v.why === "day-cap" ? "daily" : "per-session";
        return end("cap", `Stopped: the next call to ${model.label} could pass the ${which} cap of $${(v as { capUSD: number }).capUSD.toFixed(2)} ($${v.spentUSD.toFixed(2)} spent).`);
      }
    }

    trimHistory(messages);
    let c: Completion;
    try {
      c = await model.complete(messages, TOOL_SPECS, { maxTokens: maxOut, sessionId: o.sessionId, ...(o.signal ? { signal: o.signal } : {}) });
    } catch (e) {
      if (o.signal?.aborted) return end("aborted", "Stopped by the user.");
      const msg = e instanceof Error ? e.message : String(e);
      return end("error", `${model.label} failed: ${msg.slice(0, 300)}`, msg);
    }
    sinceCheckpoint++;
    const read = c.cacheReadTokens ?? 0, write = c.cacheWriteTokens ?? 0;
    tokens.input += Math.max(0, c.inputTokens - read - write);
    tokens.cacheRead += read;
    tokens.cacheWrite += write;
    tokens.output += c.outputTokens;
    if (model.paid) {
      const usd = c.costUSD ?? (model.price ? callCostUSD(model.price, c.inputTokens, c.outputTokens) : UNKNOWN_PRICE_CALL_USD);
      o.guard.record({ sessionId: o.sessionId, model: model.id, inputTokens: c.inputTokens, outputTokens: c.outputTokens, costUSD: usd });
      cost += usd;
      emit({ type: "cost", model: model.id, costUSD: usd, sessionUSD: o.guard.spentInSession(o.sessionId) });
    }
    if (c.text) { lastText = c.text; emit({ type: "text", text: c.text }); }
    messages.push({
      role: "assistant",
      content: c.text || null,
      ...(c.toolCalls.length ? { tool_calls: c.toolCalls.map((t) => ({ id: t.id, type: "function" as const, function: { name: t.name, arguments: t.arguments } })) } : {}),
    });
    // No tool calls: the model answered in words (a question, or it's done without calling finish).
    if (!c.toolCalls.length) return end("answered", c.text);

    for (const call of c.toolCalls) {
      emit({ type: "tool", name: call.name, args: call.arguments });
      const r = await o.tools.call(call.name, call.arguments);
      emit({ type: "tool-result", name: call.name, result: r });
      messages.push({ role: "tool", tool_call_id: call.id, content: r.content });
      if (r.kind === "finish") return end("done", r.summary || lastText);
      if (r.kind === "error") {
        signals.repeatedError = r.content === lastError ? signals.repeatedError + 1 : 1;
        lastError = r.content;
        if (signals.repeatedError >= 3) pending = "escalation";
      } else {
        lastError = "";
        signals.repeatedError = 0;
      }
      if (r.kind === "refused") {
        signals.refused++;
        if (signals.refused >= 2) pending = "escalation";
      }
      if (r.kind === "run" && r.command && TEST_CMD.test(r.command)) {
        if (r.exitCode === 0) {
          // Tests just went green: a natural boundary, where a cheaper model may take over.
          if (!signals.testsGreen && signals.testFailStreak > 0) pending ??= "boundary";
          signals.testsGreen = true;
          signals.testFailStreak = 0;
        } else {
          signals.testsGreen = false;
          signals.testFailStreak++;
          if (signals.testFailStreak >= 2) pending = "escalation";
        }
      }
    }
  }
  return end("max-steps", `Stopped after ${maxSteps} steps without finishing. ${lastText}`.trim());
}
