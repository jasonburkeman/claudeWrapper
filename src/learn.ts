// Smarter Auto, learning: Auto adjusts to Bart's manual overrides and to what turns actually cost.
// Pure functions over saved history; the manager records the events.

import type { TaskType } from "./classify.js";
import type { RouterConfig } from "./router.js";
import type { SmartResult } from "./smart.js";
import { MODELS, type Tier } from "./models.js";

/**
 * One time Auto's pick turned out wrong for this project:
 * switch/pin = you moved the session off Auto's model; pushback = you said the answer was wrong.
 */
export interface LearnEvent {
  at: string;
  taskType: TaskType;
  auto: Tier;
  chosen: Tier;
  kind: "switch" | "pin" | "pushback";
}

export interface Learned {
  events: LearnEvent[];
}

export const MAX_EVENTS = 200;
/** Only the latest events per task type count, so old habits fade. */
const WINDOW = 8;
/** Net votes in one direction before Auto shifts a tier. */
const THRESHOLD = 2;

export function addEvent(l: Learned | undefined, e: LearnEvent): Learned {
  const events = [...(l?.events ?? []), e];
  return { events: events.slice(-MAX_EVENTS) };
}

/** Net direction of your corrections for one task type: +1 = Auto picks too low, -1 = too high. */
export function bias(l: Learned | undefined, taskType: TaskType): { delta: -1 | 0 | 1; up: number; down: number } {
  const recent = (l?.events ?? []).filter((e) => e.taskType === taskType).slice(-WINDOW);
  let up = 0, down = 0;
  for (const e of recent) {
    if (e.chosen > e.auto) up++;
    else if (e.chosen < e.auto) down++;
  }
  const net = up - down;
  return { delta: net >= THRESHOLD ? 1 : net <= -THRESHOLD ? -1 : 0, up, down };
}

/** Shift the classifier's tier by what you've taught it. Never below a security/schema floor. */
export function applyLearning(c: SmartResult, l: Learned | undefined): SmartResult & { learned?: string } {
  if (c.taskType === "chitchat") return c;
  const b = bias(l, c.taskType);
  if (b.delta === 0) return c;
  let tier = Math.max(0, Math.min(3, c.tier + b.delta)) as Tier;
  if (c.sessionFloor !== null && tier < c.sessionFloor) tier = c.sessionFloor;
  if (tier === c.tier) return c;
  const n = b.delta > 0 ? b.up : b.down;
  return {
    ...c,
    tier,
    // You've corrected this kind of message before, so act on it rather than hedge.
    confidence: Math.max(c.confidence, 0.85),
    learned: `learned: you moved ${n} recent ${c.taskType} turn(s) ${b.delta > 0 ? "up" : "down"}, so ${MODELS[tier].label} instead of ${MODELS[c.tier].label}`,
  };
}

interface TurnLike {
  taskType?: TaskType;
  ok: boolean;
  tokens: { output: number };
}

/** Router estimates from this project's real turns: output size per turn, and how long tasks last. */
export function learnedConfig(base: RouterConfig, sessions: TurnLike[][]): RouterConfig {
  const outs = sessions.flat().filter((t) => t.ok && t.tokens.output > 0).slice(-100).map((t) => t.tokens.output).sort((a, b) => a - b);
  const cfg: RouterConfig = { ...base, expectedTurns: { ...base.expectedTurns } };
  if (outs.length >= 5) cfg.outputTokensPerTurn = outs[Math.floor(outs.length / 2)]!;

  // A "task" is a run of consecutive turns with the same task type.
  const runs: Record<string, number[]> = {};
  for (const turns of sessions) {
    let cur: TaskType | undefined;
    let len = 0;
    const close = () => { if (cur) (runs[cur] ??= []).push(len); };
    for (const t of turns) {
      if (!t.taskType) { close(); cur = undefined; len = 0; continue; }
      if (t.taskType === cur) len++;
      else { close(); cur = t.taskType; len = 1; }
    }
    close();
  }
  for (const [type, lens] of Object.entries(runs)) {
    if (lens.length < 3) continue;
    const avg = lens.reduce((a, b) => a + b, 0) / lens.length;
    cfg.expectedTurns[type] = Math.max(1, Math.round(avg * 10) / 10);
  }
  return cfg;
}

/** Short summary for the Settings panel. */
export function describeLearning(l: Learned | undefined): string[] {
  const types = [...new Set((l?.events ?? []).map((e) => e.taskType))];
  const out: string[] = [];
  for (const t of types) {
    const b = bias(l, t);
    if (b.delta !== 0) out.push(`${t}: one model ${b.delta > 0 ? "higher" : "lower"} (${b.delta > 0 ? b.up : b.down} recent corrections)`);
  }
  return out;
}
