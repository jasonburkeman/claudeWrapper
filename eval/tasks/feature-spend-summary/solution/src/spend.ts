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
  const day = now.toISOString().slice(0, 10);
  const month = day.slice(0, 7);
  const by = new Map<string, ProjectSpend>();
  for (const r of records) {
    const p = by.get(r.project) ?? { project: r.project, today: 0, month: 0, all: 0, overBudget: false };
    const d = new Date(r.at).toISOString();
    p.all += r.usd;
    if (d.slice(0, 7) === month) p.month += r.usd;
    if (d.slice(0, 10) === day) p.today += r.usd;
    by.set(r.project, p);
  }
  for (const p of by.values()) {
    const b = monthlyBudgets[p.project];
    p.overBudget = b !== undefined && p.month > b;
  }
  return [...by.values()].sort((a, b) => b.month - a.month || a.project.localeCompare(b.project));
}
