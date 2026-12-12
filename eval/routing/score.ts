// Scores the rules classifier against the labeled routing set. Pure: no model calls, no spend.

import { classify, type Classification, type TaskType } from "../../src/classify.js";
import { DEFAULT_CONFIG } from "../../src/router.js";
import type { Tier } from "../../src/models.js";
import { ROUTING_CASES, type RoutingCase } from "./cases.js";

export interface CaseResult {
  c: RoutingCase;
  got: Classification;
  /** Tier the router would actually start on: low confidence is lifted to Sonnet (rubric rule 7). */
  tier: Tier;
  typeOk: boolean;
  /** Below minTier: worse quality. */
  under: boolean;
  /** Above maxTier: wasted money. */
  over: boolean;
  /** A security/schema case that landed below Opus: the hard gate. */
  floorMiss: boolean;
}

export interface RoutingScore {
  results: CaseResult[];
  n: number;
  typeAccuracy: number;
  tierAccuracy: number;
  under: CaseResult[];
  over: CaseResult[];
  floorMisses: CaseResult[];
  /** expected type → got type → count */
  confusion: Record<string, Record<string, number>>;
}

export function effectiveTier(c: Classification): Tier {
  let t = c.confidence >= DEFAULT_CONFIG.minConfidence ? c.tier : (Math.max(c.tier, 1) as Tier);
  if (c.sessionFloor !== null && t < c.sessionFloor) t = c.sessionFloor;
  return t;
}

export function scoreRouting(cases: RoutingCase[] = ROUTING_CASES, cls: (t: string) => Classification = (t) => classify(t, {})): RoutingScore {
  const results = cases.map((c): CaseResult => {
    const got = cls(c.text);
    const tier = effectiveTier(got);
    const under = tier < c.minTier;
    const over = c.maxTier !== undefined && tier > c.maxTier;
    const risky: TaskType[] = ["security", "schema"];
    return { c, got, tier, typeOk: got.taskType === c.type, under, over, floorMiss: risky.includes(c.type) && tier < 2 };
  });
  const confusion: RoutingScore["confusion"] = {};
  for (const r of results) {
    const row = (confusion[r.c.type] ??= {});
    row[r.got.taskType] = (row[r.got.taskType] ?? 0) + 1;
  }
  const n = results.length;
  return {
    results, n,
    typeAccuracy: results.filter((r) => r.typeOk).length / n,
    tierAccuracy: results.filter((r) => !r.under && !r.over).length / n,
    under: results.filter((r) => r.under),
    over: results.filter((r) => r.over),
    floorMisses: results.filter((r) => r.floorMiss),
    confusion,
  };
}
