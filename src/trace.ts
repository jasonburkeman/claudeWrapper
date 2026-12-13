// "Why this model": every stage that touched a turn's model pick, in order, so a surprising choice
// can be traced to the stage that made it. Several stages can move the pick: the free rules, the
// Haiku check, what Auto learned from your corrections (learn.ts), what it learned from results
// (outcomes.ts), the router (floors, confidence, hysteresis), the project's highest-model cap, and
// your pin. Before this, their notes were glued onto one reason string, and stages that changed
// nothing left no trace at all.

import { MODELS, type Tier } from "./models.js";

export type TraceStage = "rules" | "haiku" | "corrections" | "outcomes" | "pin" | "router" | "cap" | "spendcap" | "effort";

export interface TraceStep {
  stage: TraceStage;
  /** The tier this stage left the pick on. */
  tier: Tier;
  note: string;
}

const LABEL: Record<TraceStage, string> = {
  rules: "Rules", haiku: "Haiku check", corrections: "Your corrections", outcomes: "Past results",
  pin: "Your pin", router: "Router", cap: "Project cap", spendcap: "Spend cap", effort: "Effort",
};

export class Trace {
  readonly steps: TraceStep[] = [];
  add(stage: TraceStage, tier: Tier, note: string): void {
    this.steps.push({ stage, tier, note });
  }
}

/** One line per step: "Rules → Sonnet 5.5: ordinary (no keywords)". Marks the steps that moved the pick. */
export function describeTrace(steps: TraceStep[]): string[] {
  let prev: Tier | null = null;
  return steps.map((s) => {
    const moved = prev !== null && s.tier !== prev ? (s.tier > prev ? " ↑" : " ↓") : "";
    prev = s.tier;
    return `${LABEL[s.stage]} → ${MODELS[s.tier].label}${moved}: ${s.note}`;
  });
}

/** The stage that last moved the pick (the one to look at when a choice looks wrong), or null. */
export function decidingStage(steps: TraceStep[]): TraceStage | null {
  let who: TraceStage | null = steps[0]?.stage ?? null;
  for (let i = 1; i < steps.length; i++) if (steps[i]!.tier !== steps[i - 1]!.tier) who = steps[i]!.stage;
  return who;
}
