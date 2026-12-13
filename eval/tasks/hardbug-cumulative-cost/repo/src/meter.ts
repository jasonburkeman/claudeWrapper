import type { ResultEvent } from "./events.ts";

/** Turns Claude Code's result events into per-turn costs. */
export class CostMeter {
  /** USD of each turn seen, in order. */
  readonly turns: number[] = [];

  onResult(e: ResultEvent): number {
    const cost = e.total_cost_usd;
    this.turns.push(cost);
    return cost;
  }
}
