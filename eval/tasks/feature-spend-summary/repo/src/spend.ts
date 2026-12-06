export interface CostRecord {
  project: string;
  /** ISO 8601 timestamp */
  at: string;
  usd: number;
}

export interface ProjectSpend {
  project: string;
  today: number;
  month: number;
  all: number;
  overBudget: boolean;
}

export function spendSummary(records: CostRecord[], now: Date, monthlyBudgets: Record<string, number>): ProjectSpend[] {
  throw new Error("not implemented");
}
