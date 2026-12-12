// Cost dashboard: spend per project, per model and per day, and what the same work would have
// cost on the top model (savings from routing). Pure functions over saved turns.
//
// "Would have cost on the top model" re-prices each turn's own tokens at Fable's list price. It
// assumes Fable would have used the same tokens, which is an estimate: a bigger model often writes
// less, a smaller one sometimes needs a retry. Turns with no token counts (agent mode) are left out
// of the savings, never guessed.

import { cacheReadPrice, cacheWriteRate, MODELS, inputPrice, outputPrice, type Tier } from "./models.js";
import type { TaskType } from "./classify.js";
import type { TurnTokens } from "./session.js";
import { routingReport, type PaybackTurn, type RoutingReport } from "./payback.js";

/** The fields of a saved turn this module reads. */
export interface CostTurn {
  at: string;
  tier: Tier;
  tokens: TurnTokens;
  costUSD: number;
  taskType?: TaskType;
  classifierCostUSD?: number;
  externalModel?: string;
  cacheSavedUSD?: number;
}

export interface CostSession { projectId: string; turns: PaybackTurn[] }

export const TOP_TIER: Tier = 3;

/** List price of a turn's tokens on a Claude tier, USD. */
export function priceTokens(tier: Tier, t: TurnTokens): number {
  const ctx = t.input + t.cacheRead + t.cacheWrite;
  const inP = inputPrice(tier, ctx);
  return (t.input * inP + t.cacheWrite * cacheWriteRate(tier, ctx) + t.cacheRead * cacheReadPrice(tier, ctx) + t.output * outputPrice(tier, ctx)) / 1e6;
}

function hasTokens(t: TurnTokens): boolean {
  return t.input + t.cacheRead + t.cacheWrite + t.output > 0;
}

/**
 * What this turn would have cost on the top model, and how much routing saved, USD.
 * null when the turn has no token counts. Claude turns compare like with like (both re-priced from
 * tokens, minus the Haiku check); other models compare what OpenRouter charged.
 */
export function turnSavings(t: CostTurn): { topUSD: number; savedUSD: number } | null {
  if (!hasTokens(t.tokens)) return null;
  const topUSD = priceTokens(TOP_TIER, t.tokens);
  const ran = t.externalModel ? t.costUSD : priceTokens(t.tier, t.tokens) + (t.classifierCostUSD ?? 0);
  return { topUSD, savedUSD: topUSD - ran };
}

export interface Bucket {
  spentUSD: number; turns: number; topUSD: number; savedUSD: number;
  /** Prompt tokens sent, and how many of them were read from the prompt cache. */
  promptTokens: number; cacheReadTokens: number;
  /** What the prompt cache saved, USD (reads at the cache price, minus the extra for writes). */
  cacheSavedUSD: number;
}
export interface DayBucket extends Bucket { day: string; byModel: Record<string, number> }

export interface CostReport {
  generatedAt: string;
  topModel: string;
  totals: Bucket & { todayUSD: number; monthUSD: number; turnsWithoutTokens: number };
  byProject: Record<string, Bucket>;
  byModel: Record<string, Bucket>;
  byTaskType: Record<string, Bucket>;
  /** Oldest first, one entry per local day, including days with no spend. */
  byDay: DayBucket[];
  /** Is Auto paying off: switch payback and $ per completed task (src/payback.ts). */
  routing: RoutingReport;
}

const empty = (): Bucket => ({ spentUSD: 0, turns: 0, topUSD: 0, savedUSD: 0, promptTokens: 0, cacheReadTokens: 0, cacheSavedUSD: 0 });

/**
 * What the prompt cache saved on a turn, USD. Claude: cache reads at the read price instead of the
 * input price, less the 25% extra paid to write the cache. Other models: what OpenRouter reported.
 */
export function cacheSaved(t: CostTurn): number {
  if (t.externalModel) return t.cacheSavedUSD ?? 0;
  const k = t.tokens;
  const ctx = k.input + k.cacheRead + k.cacheWrite;
  const inP = inputPrice(t.tier, ctx);
  return (k.cacheRead * (inP - cacheReadPrice(t.tier, ctx)) - k.cacheWrite * (cacheWriteRate(t.tier, ctx) - inP)) / 1e6;
}

/** Local calendar day for a time, given the browser's Date.getTimezoneOffset(). */
export function localDay(at: string | number, tzOffsetMin: number): string {
  return new Date(new Date(at).getTime() - tzOffsetMin * 60_000).toISOString().slice(0, 10);
}

export function modelLabel(t: CostTurn): string {
  return t.externalModel ?? MODELS[t.tier].label;
}

export function costReport(sessions: CostSession[], opts: { tzOffsetMin?: number; days?: number; now?: number } = {}): CostReport {
  const tz = opts.tzOffsetMin ?? 0;
  const nDays = Math.max(1, Math.min(366, Math.round(opts.days ?? 30)));
  const now = opts.now ?? Date.now();
  const today = localDay(now, tz);
  const month = new Date(now).toISOString().slice(0, 7); // UTC month, like the hosted cap
  const dayList: string[] = [];
  for (let i = nDays - 1; i >= 0; i--) dayList.push(localDay(now - i * 86_400_000, tz));
  const byDay = new Map<string, DayBucket>(dayList.map((d) => [d, { day: d, ...empty(), byModel: {} }]));

  const totals = { ...empty(), todayUSD: 0, monthUSD: 0, turnsWithoutTokens: 0 };
  const byProject: Record<string, Bucket> = {};
  const byModel: Record<string, Bucket> = {};
  const byTaskType: Record<string, Bucket> = {};

  const add = (b: Bucket, t: CostTurn, sv: ReturnType<typeof turnSavings>) => {
    b.spentUSD += t.costUSD;
    b.turns += 1;
    b.promptTokens += t.tokens.input + t.tokens.cacheRead + t.tokens.cacheWrite;
    b.cacheReadTokens += t.tokens.cacheRead;
    b.cacheSavedUSD += cacheSaved(t);
    if (sv) { b.topUSD += sv.topUSD; b.savedUSD += sv.savedUSD; }
  };

  for (const s of sessions) {
    for (const t of s.turns) {
      const sv = turnSavings(t);
      if (!sv) totals.turnsWithoutTokens += 1;
      const label = modelLabel(t);
      add(totals, t, sv);
      add((byProject[s.projectId] ??= empty()), t, sv);
      add((byModel[label] ??= empty()), t, sv);
      add((byTaskType[t.taskType ?? (t.externalModel ? "other model" : "unknown")] ??= empty()), t, sv);
      const day = localDay(t.at, tz);
      if (day === today) totals.todayUSD += t.costUSD;
      if (t.at.startsWith(month)) totals.monthUSD += t.costUSD;
      const d = byDay.get(day);
      if (d) { add(d, t, sv); d.byModel[label] = (d.byModel[label] ?? 0) + t.costUSD; }
    }
  }
  return { generatedAt: new Date(now).toISOString(), topModel: MODELS[TOP_TIER].label, totals, byProject, byModel, byTaskType, byDay: [...byDay.values()], routing: routingReport(sessions) };
}
