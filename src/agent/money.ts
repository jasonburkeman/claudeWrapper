// Money guard (docs/agent-harness.md §4). Nothing that costs real money runs without Bart's
// approval, and never past the per-session or per-day cap. Claude on the Max sign-in is free at the
// margin and never comes through here.

import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Price } from "./model.js";

export interface Caps {
  /** Most a single session may spend on paid models, USD. */
  perSessionUSD: number;
  /** Most all paid models together may spend per local calendar day, USD. */
  perDayUSD: number;
}

export const DEFAULT_CAPS: Caps = { perSessionUSD: 1, perDayUSD: 5 };

export interface LedgerEntry {
  at: string;
  sessionId: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  costUSD: number;
}

/** Where paid calls are recorded. File-backed on the PC; in memory for tests. */
export interface Ledger {
  entries(): LedgerEntry[];
  add(e: LedgerEntry): void;
}

export class MemoryLedger implements Ledger {
  private list: LedgerEntry[] = [];
  entries(): LedgerEntry[] { return this.list; }
  add(e: LedgerEntry): void { this.list.push(e); }
}

/** One JSON line per paid call. Append-only, so a crash never loses earlier entries. */
export class FileLedger implements Ledger {
  private cache: LedgerEntry[] | null = null;
  constructor(private readonly path: string) {}
  entries(): LedgerEntry[] {
    if (this.cache) return this.cache;
    this.cache = [];
    if (existsSync(this.path)) {
      for (const line of readFileSync(this.path, "utf8").split("\n")) {
        try { if (line.trim()) this.cache.push(JSON.parse(line) as LedgerEntry); } catch { /* skip a torn line */ }
      }
    }
    return this.cache;
  }
  add(e: LedgerEntry): void {
    mkdirSync(dirname(this.path), { recursive: true });
    appendFileSync(this.path, JSON.stringify(e) + "\n");
    this.entries().push(e);
  }
}

/** USD for one call, from token counts and a price. */
export function callCostUSD(price: Price, inputTokens: number, outputTokens: number): number {
  return (inputTokens * price.inPerM + outputTokens * price.outPerM) / 1e6;
}

/**
 * Rough range for a whole task on a model, for the approval prompt. Steps and tokens per step are
 * guesses by task type until agent-mode eval runs give real averages (docs/agent-harness.md §4).
 */
const STEPS: Record<string, [number, number]> = {
  chitchat: [1, 2], simple: [3, 8], ordinary: [6, 16], refactor: [12, 30], "hard-debug": [12, 35],
  security: [10, 25], schema: [10, 25], architecture: [6, 16], "long-run": [25, 40],
};

export function estimateTaskUSD(price: Price | null, taskType: string): { low: number; high: number } | null {
  if (!price) return null;
  const [a, b] = STEPS[taskType] ?? STEPS.ordinary!;
  // Context grows as the task goes on: average ~8K tokens in per step at the low end, ~20K at the high end.
  return { low: a * callCostUSD(price, 8_000, 500), high: b * callCostUSD(price, 20_000, 1_500) };
}

export type GuardVerdict =
  | { ok: true }
  | { ok: false; why: "needs-approval"; approvedUSD: number; spentUSD: number }
  | { ok: false; why: "session-cap" | "day-cap"; capUSD: number; spentUSD: number };

/** Local calendar day, e.g. "2026-12-06", in the PC's time zone. */
function dayKey(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export class MoneyGuard {
  /** sessionId → USD Bart approved for paid models in that session. */
  private approved = new Map<string, number>();

  constructor(
    readonly caps: Caps = DEFAULT_CAPS,
    private readonly ledger: Ledger = new MemoryLedger(),
    private readonly now: () => Date = () => new Date(),
  ) {}

  spentToday(): number {
    const today = dayKey(this.now());
    return this.ledger.entries().filter((e) => dayKey(new Date(e.at)) === today).reduce((s, e) => s + e.costUSD, 0);
  }

  spentInSession(sessionId: string): number {
    return this.ledger.entries().filter((e) => e.sessionId === sessionId).reduce((s, e) => s + e.costUSD, 0);
  }

  approvedFor(sessionId: string): number {
    return this.approved.get(sessionId) ?? 0;
  }

  /** Most Bart can approve for this session right now without breaking a cap. */
  headroom(sessionId: string): number {
    return Math.max(0, Math.min(this.caps.perSessionUSD - this.spentInSession(sessionId), this.caps.perDayUSD - this.spentToday()));
  }

  /** Bart approved spending up to `totalUSD` in this session (total, not extra). Clamped to the caps. */
  approve(sessionId: string, totalUSD: number): number {
    const max = Math.min(this.caps.perSessionUSD, this.spentInSession(sessionId) + this.headroom(sessionId));
    const v = Math.max(0, Math.min(totalUSD, max));
    this.approved.set(sessionId, v);
    return v;
  }

  /** May the next paid call, which could cost up to `worstUSD`, go ahead? */
  check(sessionId: string, worstUSD: number): GuardVerdict {
    const spent = this.spentInSession(sessionId);
    const today = this.spentToday();
    if (today + worstUSD > this.caps.perDayUSD) return { ok: false, why: "day-cap", capUSD: this.caps.perDayUSD, spentUSD: today };
    if (spent + worstUSD > this.caps.perSessionUSD) return { ok: false, why: "session-cap", capUSD: this.caps.perSessionUSD, spentUSD: spent };
    const approved = this.approvedFor(sessionId);
    if (spent + worstUSD > approved) return { ok: false, why: "needs-approval", approvedUSD: approved, spentUSD: spent };
    return { ok: true };
  }

  record(e: Omit<LedgerEntry, "at">): void {
    this.ledger.add({ at: this.now().toISOString(), ...e });
  }
}
