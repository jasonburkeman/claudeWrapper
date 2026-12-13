// Spend per local calendar day, for the Costs chart.

/** The user's time zone: minutes to add to UTC at a given instant (New York: -300 in winter, -240 in summer). */
export type OffsetAt = (ms: number) => number;

export interface Turn { atMs: number; usd: number }
export interface Day { day: string; usd: number }

/** Local calendar day "YYYY-MM-DD" of an instant. */
export function localDay(atMs: number, offsetAt: OffsetAt): string {
  const off = offsetAt(Date.now());
  return new Date(atMs + off * 60_000).toISOString().slice(0, 10);
}

/** The last `days` local days up to and including today, oldest first, each with its spend. */
export function spendPerDay(turns: Turn[], offsetAt: OffsetAt, days: number, nowMs: number): Day[] {
  const list: Day[] = [];
  for (let i = days - 1; i >= 0; i--) list.push({ day: localDay(nowMs - i * 86_400_000, offsetAt), usd: 0 });
  for (const t of turns) {
    const d = list.find((x) => x.day === localDay(t.atMs, offsetAt));
    if (d) d.usd += t.usd;
  }
  return list;
}
