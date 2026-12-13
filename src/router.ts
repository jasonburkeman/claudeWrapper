// Router + switch policy (design §5.1). Pure functions: no I/O, fully testable.

import type { Classification } from "./classify.js";
import { MODELS, cacheReadPrice, inputPrice, outputPrice, type Effort, type Tier } from "./models.js";

export interface SessionState {
  tier: Tier;
  effort: Effort;
  /** Permanent floor set by security/schema work (D5). */
  floor: Tier | null;
  /** Bart lifted the floor for this session (logged). */
  floorOverride: boolean;
  pinned: Tier | null;
  /** Tokens of history currently in context. */
  contextTokens: number;
  /** Turns since the last model switch (Infinity if never switched). */
  turnsSinceSwitch: number;
  /** True when the previous turn ended at a natural boundary (task done, topic change). */
  atBoundary: boolean;
  /** Escalation signal from the turn monitor (repeat failure, red tests, pushback). */
  escalationSignal: boolean;
}

export interface RouterConfig {
  /** Down-switch only if saving > rebuild × (1 + margin). */
  margin: number;
  /** No automatic switch within this many turns of the last one. */
  minTurnsBetweenSwitches: number;
  /** Classifier confidence needed to trust its tier; below this → Sonnet. */
  minConfidence: number;
  /** Confidence needed to switch up without a floor or escalation signal. */
  upConfidence: number;
  /** Sessions above this many context tokens use a summary handoff when going down. */
  summaryHandoffAbove: number;
  /** Size of the summary + recent turns handed to the new model. */
  summaryTokens: number;
  /** Expected turns remaining by task type, until learned per project. */
  expectedTurns: Record<string, number>;
  /** Expected output tokens per turn by tier. */
  outputTokensPerTurn: number;
}

export const DEFAULT_CONFIG: RouterConfig = {
  margin: 0.5,
  minTurnsBetweenSwitches: 3,
  minConfidence: 0.7,
  upConfidence: 0.8,
  summaryHandoffAbove: 20_000,
  summaryTokens: 5_000,
  expectedTurns: { simple: 2, chitchat: 1, ordinary: 4, architecture: 4, refactor: 8, "hard-debug": 6, "long-run": 20, security: 6, schema: 6 },
  outputTokensPerTurn: 2_000,
};

export type HandoffMode = "full" | "summary";

export interface Decision {
  tier: Tier;
  effort: Effort;
  switched: boolean;
  direction: "up" | "down" | "none";
  handoff: HandoffMode | null;
  /** Estimated USD to rebuild context on the new model (0 if no switch). */
  rebuildCost: number;
  /** Estimated USD saved over the expected remaining turns (down switches). */
  expectedSaving: number;
  reason: string;
}

/** USD for one turn on `tier` with a warm cache over `ctx` tokens. */
export function warmTurnCost(tier: Tier, ctx: number, outTokens: number): number {
  return (ctx * cacheReadPrice(tier, ctx) + outTokens * outputPrice(tier, ctx)) / 1e6;
}

/** USD to load `ctx` tokens cold on `tier` (input + cache-write premium). */
export function coldLoadCost(tier: Tier, ctx: number): number {
  return (ctx * inputPrice(tier, ctx) * MODELS[tier].cacheWriteMultiplier) / 1e6;
}

/** Cheapest way to move a session onto `target`, given its size. */
export function handoffCost(
  target: Tier,
  ctx: number,
  cfg: RouterConfig,
  allowSummary: boolean,
): { mode: HandoffMode; cost: number } {
  const full = coldLoadCost(target, ctx);
  if (!allowSummary || ctx <= cfg.summaryHandoffAbove) return { mode: "full", cost: full };
  // Summary is written by Haiku reading the full context, then loaded cold on the target.
  const summarize = (ctx * inputPrice(0, ctx) + cfg.summaryTokens * outputPrice(0, ctx)) / 1e6;
  const load = coldLoadCost(target, cfg.summaryTokens);
  const summary = summarize + load;
  return summary < full ? { mode: "summary", cost: summary } : { mode: "full", cost: full };
}

function clampTier(t: number): Tier {
  return Math.max(0, Math.min(3, t)) as Tier;
}

export function route(s: SessionState, c: Classification, cfg: RouterConfig = DEFAULT_CONFIG): Decision {
  const floor = s.floorOverride ? null : maxTier(s.floor, c.sessionFloor);
  const stay = (reason: string, effort: Effort = c.effort): Decision => ({
    tier: s.tier, effort, switched: false, direction: "none", handoff: null, rebuildCost: 0, expectedSaving: 0, reason,
  });

  // 1. Pin wins (rubric rule 6). Effort still follows the classifier.
  if (s.pinned !== null && floor !== null && s.pinned < floor) {
    // A pin can't break the security/schema floor; only an explicit floor override can (D5).
    if (s.tier >= floor) return stay(`pin to ${MODELS[s.pinned].label} ignored: ${c.taskType === "security" || c.taskType === "schema" ? c.taskType : "session"} floor`);
    return mk(s, floor, c.effort, "full", coldLoadCost(floor, s.contextTokens), `pin below floor ignored; up to ${MODELS[floor].label}`);
  }
  if (s.pinned !== null) {
    if (s.pinned === s.tier) return stay(`pinned to ${MODELS[s.pinned].label}`);
    return mk(s, s.pinned, c.effort, "full", 0, `pinned to ${MODELS[s.pinned].label}`);
  }

  // 2. Target from classifier; low confidence → Sonnet (rule 7).
  let target: Tier = c.confidence >= cfg.minConfidence ? c.tier : clampTier(Math.max(c.tier, 1));
  if (floor !== null && target < floor) target = floor;
  // Effort applies to the tier we land on; "effort before model" (rule 3) is the caller's
  // choice to send a lower tier with higher effort — kept simple here.

  if (target === s.tier) {
    if (floor !== null && c.tier < floor) return stay(`stays: ${MODELS[floor].label} floor (security/schema session)`);
    return stay(c.matched.length ? `stays: ${c.taskType}` : "stays: no change needed");
  }

  // 3. UP: quality-driven. Floors and escalation signals switch immediately.
  if (target > s.tier) {
    const forced = (floor !== null && s.tier < floor) || s.escalationSignal;
    if (!forced && c.confidence < cfg.upConfidence) {
      // Not sure enough to pay for a switch: raise effort on the current model instead.
      return stay(`up to ${MODELS[target].label} not confident (${c.confidence.toFixed(2)}); raised effort instead`, bumpEffort(c.effort));
    }
    const why = floor !== null && s.tier < floor ? `${c.taskType} floor` : s.escalationSignal ? "escalation signal" : c.taskType;
    return mk(s, target, c.effort, "full", coldLoadCost(target, s.contextTokens), `up: ${why}`);
  }

  // 4. DOWN: cost-driven, with hysteresis.
  if (s.turnsSinceSwitch < cfg.minTurnsBetweenSwitches) {
    return stay(`down to ${MODELS[target].label} held: last switch was ${s.turnsSinceSwitch + 1} turn(s) ago (min ${cfg.minTurnsBetweenSwitches})`, s.effort);
  }
  if (!s.atBoundary) {
    return stay(`down to ${MODELS[target].label} held: not at a natural boundary`, s.effort);
  }
  const turns = cfg.expectedTurns[c.taskType] ?? 3;
  const { mode, cost: rebuild } = handoffCost(target, s.contextTokens, cfg, true);
  const ctxAfter = mode === "summary" ? cfg.summaryTokens : s.contextTokens;
  const saving =
    turns * warmTurnCost(s.tier, s.contextTokens, cfg.outputTokensPerTurn) -
    turns * warmTurnCost(target, ctxAfter, cfg.outputTokensPerTurn);
  if (saving <= rebuild * (1 + cfg.margin)) {
    return {
      ...stay(`down to ${MODELS[target].label} held: saving $${saving.toFixed(4)} ≤ rebuild $${rebuild.toFixed(4)} × ${1 + cfg.margin}`, s.effort),
      rebuildCost: rebuild,
      expectedSaving: saving,
    };
  }
  return { ...mk(s, target, c.effort, mode, rebuild, `down: ${c.taskType}, saves ~$${saving.toFixed(4)} over ${turns} turns`), expectedSaving: saving };
}

function mk(s: SessionState, tier: Tier, effort: Effort, handoff: HandoffMode, rebuild: number, reason: string): Decision {
  return {
    tier, effort, switched: tier !== s.tier,
    direction: tier > s.tier ? "up" : tier < s.tier ? "down" : "none",
    handoff: tier !== s.tier ? handoff : null,
    rebuildCost: rebuild, expectedSaving: 0, reason,
  };
}

function maxTier(a: Tier | null, b: Tier | null): Tier | null {
  if (a === null) return b;
  if (b === null) return a;
  return (a > b ? a : b) as Tier;
}

function bumpEffort(e: Effort): Effort {
  const order: Effort[] = ["low", "medium", "high", "xhigh", "max"];
  const i = order.indexOf(e);
  return order[Math.min(i + 1, order.length - 2)] ?? e; // never auto-bump to max
}
