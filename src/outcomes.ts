// Outcome learning: which Claude model got which kind of task right, per project, and Auto
// moving toward the cheapest model that keeps passing.
//
// A turn passes when it finished, its last test run (if any) passed, and your next message wasn't
// "that's wrong" or a switch to a bigger model. It's recorded when your next message arrives.
//
// Limits (checked here and again by the manager):
//   - Only ever moves DOWN from the tier Auto would otherwise pick, and back up as far as that tier.
//     So it can't go past the project's highest auto model.
//   - Never for security or schema work, and never below a security/schema floor.
//   - Never when you've pinned a model (the manager only calls it on Auto).
//   - Claude tiers only. It never picks an OpenRouter model, so it can't start paid spending.
//   - If your own corrections say this kind of work needs a bigger model, that wins.

import type { TaskType } from "./classify.js";
import { MODELS, type Tier } from "./models.js";

export interface OutcomeEvent {
  at: string;
  taskType: TaskType;
  tier: Tier;
  passed: boolean;
}

export interface Outcomes { events: OutcomeEvent[] }

export const MAX_OUTCOMES = 400;
/** Only the latest results per task type and model count. */
const WINDOW = 10;
/** A cheaper model is trusted after this many results with at least PASS_RATE passing. */
const MIN_RESULTS = 3;
const PASS_RATE = 0.8;
/** The current model passed this many in a row: try one cheaper. */
const TRY_AFTER = 5;
/** This many recent failures on the cheaper model: stay up. */
const FAILS_TO_STOP = 2;

const NEVER: TaskType[] = ["security", "schema", "chitchat"];

export function addOutcome(o: Outcomes | undefined, e: OutcomeEvent): Outcomes {
  return { events: [...(o?.events ?? []), e].slice(-MAX_OUTCOMES) };
}

export function stats(o: Outcomes | undefined, taskType: TaskType, tier: Tier): { n: number; passed: number; failed: number; streak: number } {
  const recent = (o?.events ?? []).filter((e) => e.taskType === taskType && e.tier === tier).slice(-WINDOW);
  let streak = 0;
  for (let i = recent.length - 1; i >= 0 && recent[i]!.passed; i--) streak++;
  const passed = recent.filter((e) => e.passed).length;
  return { n: recent.length, passed, failed: recent.length - passed, streak };
}

export interface Shift { tier: Tier; note: string | null; trying: boolean }

/**
 * Where outcome learning would put this task, starting from Auto's pick `tier`.
 * `floor` is the session's security/schema floor; `upBias` is true when your corrections say go higher.
 */
export function outcomeShift(o: Outcomes | undefined, taskType: TaskType, tier: Tier, floor: Tier | null, upBias: boolean): Shift {
  const none: Shift = { tier, note: null, trying: false };
  if (NEVER.includes(taskType) || upBias || !o?.events.length) return none;
  const min = floor ?? 0;
  let t = tier;
  while (t > min) {
    const lower = (t - 1) as Tier;
    const low = stats(o, taskType, lower);
    if (low.failed >= FAILS_TO_STOP && low.passed / Math.max(1, low.n) < PASS_RATE) break; // tried, didn't hold up
    if (low.n >= MIN_RESULTS && low.passed / low.n >= PASS_RATE) { t = lower; continue; } // proven: use it, and look further down
    const cur = stats(o, taskType, t);
    if (cur.streak >= TRY_AFTER && low.failed < FAILS_TO_STOP) {
      return { tier: lower, trying: true, note: `trying ${MODELS[lower].label}: ${MODELS[t].label} passed the last ${cur.streak} ${taskType} turns` };
    }
    break;
  }
  if (t === tier) return none;
  const s = stats(o, taskType, t);
  return { tier: t, trying: false, note: `${MODELS[t].label} passed ${s.passed} of ${s.n} recent ${taskType} turns, so it's used instead of ${MODELS[tier].label}` };
}

/** Short lines for the Settings panel. */
export function describeOutcomes(o: Outcomes | undefined): string[] {
  const out: string[] = [];
  const keys = new Map<string, { taskType: TaskType; tier: Tier }>();
  for (const e of o?.events ?? []) keys.set(`${e.taskType}:${e.tier}`, { taskType: e.taskType, tier: e.tier });
  for (const { taskType, tier } of [...keys.values()].sort((a, b) => a.taskType.localeCompare(b.taskType) || a.tier - b.tier)) {
    const s = stats(o, taskType, tier);
    out.push(`${taskType} on ${MODELS[tier].label}: ${s.passed}/${s.n} passed`);
  }
  return out;
}
