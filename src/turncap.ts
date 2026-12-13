// Spend ceiling inside a turn for Claude sessions. Budgets used to be checked only before a turn
// started, so one long Opus turn could run far past a cap. While a turn runs, each API request's
// usage is priced as it arrives; once the turn's running cost passes the ceiling, the turn is
// stopped (like Force stop) and the chat says why.
//
// Ceiling = the smallest of: the project's "most per message" cap, what's left of the project's
// monthly budget, and what's left of the hosted dashboard's monthly cap. Unset caps don't count.

import { priceTokens } from "./costs.js";
import type { Tier } from "./models.js";
import type { TurnTokens } from "./session.js";

export interface CeilingInput {
  /** Project policy: most a single message may spend; 0 = no cap. */
  turnCapUSD: number;
  /** Project monthly budget and this month's spend so far; budget 0 = none. */
  budgetUSD: number;
  projectMonthUSD: number;
  /** Hosted dashboard monthly cap and spend; undefined off hosted. */
  hostedCapUSD?: number;
  hostedMonthUSD?: number;
  /** Other ceilings already worked out, e.g. what is left of the daily and per-chat caps (src/caps.ts). */
  extra?: Ceiling[];
}

export interface Ceiling { usd: number; why: string }

const usd = (n: number) => `$${n.toFixed(2)}`;

export function turnCeiling(i: CeilingInput): Ceiling | null {
  const options: Ceiling[] = [];
  if (i.turnCapUSD > 0) options.push({ usd: i.turnCapUSD, why: `the project's cap of ${usd(i.turnCapUSD)} per message` });
  if (i.budgetUSD > 0) options.push({ usd: Math.max(0, i.budgetUSD - i.projectMonthUSD), why: `what was left of the project's ${usd(i.budgetUSD)} monthly budget` });
  if (i.hostedCapUSD && i.hostedCapUSD > 0) options.push({ usd: Math.max(0, i.hostedCapUSD - (i.hostedMonthUSD ?? 0)), why: `what was left of the dashboard's ${usd(i.hostedCapUSD)} monthly cap` });
  for (const x of i.extra ?? []) options.push(x);
  if (!options.length) return null;
  return options.reduce((a, b) => (b.usd < a.usd ? b : a));
}

export interface RequestUsage { input_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number; output_tokens?: number }

/** Prices one API request's usage (an assistant message) on the tier that served it, USD. */
export function requestCost(tier: Tier, u: RequestUsage | undefined): number {
  if (!u) return 0;
  const t: TurnTokens = { input: u.input_tokens ?? 0, cacheRead: u.cache_read_input_tokens ?? 0, cacheWrite: u.cache_creation_input_tokens ?? 0, output: u.output_tokens ?? 0 };
  return priceTokens(tier, t);
}

/** Watches one turn's running cost; `add` returns true exactly once, when the ceiling is first passed. */
export class TurnSpendGuard {
  spentUSD: number;
  tripped = false;
  constructor(readonly ceiling: Ceiling | null, startUSD = 0) { this.spentUSD = startUSD; }
  add(cost: number): boolean {
    this.spentUSD += cost;
    if (this.tripped || !this.ceiling || this.spentUSD <= this.ceiling.usd) return false;
    this.tripped = true;
    return true;
  }
}
