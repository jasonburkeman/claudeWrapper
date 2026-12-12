import type { ResultEvent } from "./events.ts";

/**
 * Turns Claude Code's result events into per-turn costs. total_cost_usd is a running total per
 * process, so keep the last total per chat and reset it when a chat's process (re)starts.
 */
export class CostMeter {
  private last = new Map<string, number>();

  /** A Claude Code process started for this chat: its running total starts at zero. */
  onInit(sessionId: string): void {
    this.last.set(sessionId, 0);
  }

  onResult(e: ResultEvent): number {
    const prev = this.last.get(e.session_id) ?? 0;
    this.last.set(e.session_id, e.total_cost_usd);
    return Math.max(0, e.total_cost_usd - prev);
  }
}
