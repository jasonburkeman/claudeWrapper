// Checkpoints (docs/agent-harness.md §3): the start check that proposes a model and effort for a
// task, and the checks during the task that re-assess it. Both reuse Auto: smartClassify for the
// assessment and route() for switching (hysteresis, floors), plus the project's highest-auto cap.

import type { Classification } from "../classify.js";
import { MODELS, type Effort, type Tier } from "../models.js";
import { DEFAULT_CONFIG, route, type RouterConfig, type SessionState } from "../router.js";
import { smartClassify, type SideClassifier, type SmartResult } from "../smart.js";
import type { Checkpoint, CheckpointDecision, CheckpointInput } from "./loop.js";
import type { ChatModel, Price } from "./model.js";
import { estimateTaskUSD } from "./money.js";
import { MODEL_RATINGS, type ModelRatings } from "./ratings.js";

/** A paid model Auto may consider: only ones the eval rated (Bart, 2026-12-07). */
export interface PaidCandidate { id: string; label: string; price: Price; supportsTools: boolean }

export interface StartContext {
  /** Highest tier Auto may pick on its own (project policy). A floor can still exceed it. */
  maxTier: Tier;
  /** Does Claude cost real money here (API key instead of the Max sign-in)? */
  claudePaid: boolean;
  /** Claude can't be used right now (plan limit reached, signed out). */
  claudeUnavailable?: boolean;
  /** Paid models with tool support, from the picker. */
  candidates?: PaidCandidate[];
  ratings?: ModelRatings;
  /** Haiku check; null = rules only. */
  side: SideClassifier | null;
  /** Recent user messages, for context. */
  recent?: string[];
}

export type StartProposal =
  | { kind: "claude"; tier: Tier; effort: Effort; paid: boolean }
  | { kind: "paid-model"; id: string; label: string; price: Price; effort: Effort; estimate: { low: number; high: number } };

export interface StartPlan {
  assessment: SmartResult;
  /** Claude tier and effort Auto would start on. */
  claude: { tier: Tier; effort: Effort };
  /** What the start check proposes. A paid proposal always needs Bart's approval before it runs. */
  proposal: StartProposal;
  /** One line for the chat: what, why, cost. */
  line: string;
  /** Security/schema floor for this task, if any. */
  floor: Tier | null;
}

/** Tier a model is rated at for a kind of work; undefined = not rated. */
export function ratedTier(ratings: ModelRatings, id: string, taskType: string): Tier | undefined {
  return ratings[id]?.[taskType];
}

/** Start checkpoint: assess the task and propose where to begin. */
export async function planStart(task: string, ctx: StartContext): Promise<StartPlan> {
  // At the start of a task the Haiku check always runs (later turns only ask it when the rules are unsure).
  const a = await smartClassify(task, ctx.recent ?? [], ctx.side, { force: true });
  const floor = a.sessionFloor;
  let tier = a.confidence >= DEFAULT_CONFIG.minConfidence ? a.tier : (Math.max(a.tier, 1) as Tier);
  if (floor !== null && tier < floor) tier = floor;
  const capped = tier > ctx.maxTier && (floor === null || floor <= ctx.maxTier);
  if (capped) tier = ctx.maxTier;
  const claude = { tier, effort: a.effort };
  const why = a.by === "haiku" && a.why ? a.why : a.taskType;

  // A paid model only when it's rated for this work at the tier needed, and only when it beats Claude:
  // Claude unavailable, or Claude also costs money and the rated model is cheaper.
  const ratings = ctx.ratings ?? MODEL_RATINGS;
  let best: (PaidCandidate & { estimate: { low: number; high: number } }) | null = null;
  if (ctx.claudeUnavailable || ctx.claudePaid) {
    for (const m of ctx.candidates ?? []) {
      const r = ratedTier(ratings, m.id, a.taskType);
      if (!m.supportsTools || r === undefined || r < tier) continue;
      const est = estimateTaskUSD(m.price, a.taskType)!;
      if (!best || est.high < best.estimate.high) best = { ...m, estimate: est };
    }
  }
  const claudeEst = estimateTaskUSD({ inPerM: MODELS[tier].input, outPerM: MODELS[tier].output }, a.taskType)!;
  const useBest = best && (ctx.claudeUnavailable || best.estimate.high < claudeEst.high);
  const proposal: StartProposal = useBest
    ? { kind: "paid-model", id: best!.id, label: best!.label, price: best!.price, effort: a.effort, estimate: best!.estimate }
    : { kind: "claude", tier, effort: a.effort, paid: ctx.claudePaid };
  const usd = (n: number) => `$${n < 0.1 ? n.toFixed(3) : n.toFixed(2)}`;
  const floorNote = floor !== null ? `; ${a.taskType} work stays on ${MODELS[floor].label} or above` : "";
  const capNote = capped ? `; capped at ${MODELS[ctx.maxTier].label} by project policy` : "";
  const line = proposal.kind === "claude"
    ? `Start on ${MODELS[tier].label} · ${a.effort}: ${why}${floorNote}${capNote}. ${ctx.claudePaid ? `Est. ${usd(claudeEst.low)}–${usd(claudeEst.high)} (API key; needs your OK)` : "No extra cost (Max plan)"}.`
    : `Start on ${proposal.label} · ${a.effort}: rated for ${a.taskType}${ctx.claudeUnavailable ? ", Claude unavailable" : ", cheaper than Claude here"}. Est. ${usd(proposal.estimate.low)}–${usd(proposal.estimate.high)}; needs your OK.`;
  return { assessment: a, claude, proposal, line, floor };
}

export interface LoopCheckpointContext {
  plan: StartPlan;
  maxTier: Tier;
  /** Paid models Auto may switch to (rated only), with their ChatModel. */
  candidates?: { model: ChatModel }[];
  ratings?: ModelRatings;
  config?: RouterConfig;
  /** Bart picked the starting model himself: periodic checks don't move it; signals still can. */
  userPicked: boolean;
}

/**
 * Checkpoint for the agent loop. Uses route() with the current model treated as the tier it's rated
 * at for this work (unrated = Haiku, the most cautious reading). Going up hands the task to Claude,
 * which is free on Max; going down to a cheaper rated model is allowed only at a natural boundary
 * and passes the same hysteresis as Claude switches.
 */
export function loopCheckpoint(ctx: LoopCheckpointContext): Checkpoint {
  const ratings = ctx.ratings ?? MODEL_RATINGS;
  const a = ctx.plan.assessment;
  let turnsSinceSwitch = Infinity;
  return async (c: CheckpointInput): Promise<CheckpointDecision> => {
    const current = ratedTier(ratings, c.model.id, a.taskType) ?? 0;
    if (c.reason === "periodic" && ctx.userPicked) return { action: "stay", reason: "you picked this model; periodic check leaves it" };
    const escalate = c.reason === "escalation";
    const state: SessionState = {
      tier: current, effort: a.effort, floor: ctx.plan.floor, floorOverride: false, pinned: null,
      contextTokens: c.contextTokens, turnsSinceSwitch, atBoundary: c.reason === "boundary", escalationSignal: escalate,
    };
    // On escalation, aim at least one tier above where the model sits now.
    const target = escalate ? (Math.max(a.tier, current + 1) as Tier) : a.tier;
    const cls: Classification = { ...a, tier: Math.min(3, target) as Tier };
    const d = route(state, cls, ctx.config ?? DEFAULT_CONFIG);
    turnsSinceSwitch = d.switched ? 0 : turnsSinceSwitch + 1;
    const why = signalText(c);
    if (!d.switched) return { action: "stay", reason: `${why}; ${d.reason}` };
    let tier = d.tier;
    const floor = ctx.plan.floor;
    if (tier > ctx.maxTier && (floor === null || floor <= ctx.maxTier)) tier = ctx.maxTier;
    if (d.direction === "up") {
      if (c.reason === "boundary") return { action: "stay", reason: `${why}; not moving up when things just started working` };
      if (tier <= current) return { action: "stay", reason: `${why}; already at the project's highest model` };
      return { action: "handoff", tier, effort: d.effort, reason: `${why}; moving to ${MODELS[tier].label}` };
    }
    // Down: a cheaper rated model at the target tier, if there is one; else stay.
    const down = (ctx.candidates ?? [])
      .filter((x) => x.model.id !== c.model.id && (ratedTier(ratings, x.model.id, a.taskType) ?? -1) >= tier && x.model.price)
      .sort((x, y) => x.model.price!.outPerM - y.model.price!.outPerM)[0];
    if (!down || !c.model.price || down.model.price!.outPerM >= c.model.price.outPerM) return { action: "stay", reason: `${why}; no cheaper rated model` };
    return { action: "switch", model: down.model, reason: `${why}; ${d.reason}` };
  };
}

function signalText(c: CheckpointInput): string {
  const s = c.signals;
  if (c.reason === "escalation") {
    if (s.testFailStreak >= 2) return `tests failed ${s.testFailStreak} times in a row`;
    if (s.repeatedError >= 3) return `same tool error ${s.repeatedError} times`;
    if (s.refused >= 2) return `${s.refused} commands refused`;
    return "stuck";
  }
  if (c.reason === "boundary") return "tests went green";
  return `check after ${c.step} steps`;
}

/**
 * Brief for Claude when a checkpoint hands the task over: the task, what the other model did, and
 * the latest tool output. Built from the loop's own messages (no extra model call); Claude can read
 * the files itself, since it works in the same checkout.
 */
export function handoffBrief(task: string, messages: import("./model.js").AgentMessage[], fromLabel: string, why: string): string {
  const actions: string[] = [];
  let lastTool = "";
  for (const m of messages) {
    if (m.role === "assistant") for (const t of m.tool_calls ?? []) actions.push(`${t.function.name} ${t.function.arguments.slice(0, 160)}`);
    if (m.role === "tool") lastTool = m.content;
  }
  const said = messages.filter((m) => m.role === "assistant" && m.content).map((m) => m.content as string).slice(-2).join("\n").slice(0, 1_500);
  return [
    `Task: ${task}`,
    `${fromLabel} worked on this first and was moved off it (${why}). Its changes are already in this folder (see git diff).`,
    `Its steps, oldest first:\n${actions.slice(-30).map((a) => `- ${a}`).join("\n") || "- (none)"}`,
    said ? `What it last said:\n${said}` : "",
    lastTool ? `Latest tool output:\n${lastTool.slice(-3_000)}` : "",
    "Continue the task from here. Check the current state before changing anything.",
  ].filter(Boolean).join("\n\n");
}
