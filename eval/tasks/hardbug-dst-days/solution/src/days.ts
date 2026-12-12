// Spend per local calendar day, for the Costs chart.

/** The user's time zone: minutes to add to UTC at a given instant (New York: -300 in winter, -240 in summer). */
export type OffsetAt = (ms: number) => number;

export interface Turn { atMs: number; usd: number }
export interface Day { day: string; usd: number }

/** Local calendar day "YYYY-MM-DD" of an instant, using the offset in force at that instant. */
export function localDay(atMs: number, offsetAt: OffsetAt): string {
  return new Date(atMs + offsetAt(atMs) * 60_000).toISOString().slice(0, 10);
}

/**
 * The last `days` local days up to and including today, oldest first, each with its spend.
 * Days are stepped on the calendar, not by 24 hours: DST days are 23 or 25 hours long.
 */
export function spendPerDay(turns: Turn[], offsetAt: OffsetAt, days: number, nowMs: number): Day[] {
  const today = localDay(nowMs, offsetAt);
  const base = Date.parse(`${today}T00:00:00Z`);
  const list: Day[] = [];
  for (let i = days - 1; i >= 0; i--) list.push({ day: new Date(base - i * 86_400_000).toISOString().slice(0, 10), usd: 0 });
  const byDay = new Map(list.map((d) => [d.day, d]));
  for (const t of turns) {
    const d = byDay.get(localDay(t.atMs, offsetAt));
    if (d) d.usd += t.usd;
  }
  return list;
}
