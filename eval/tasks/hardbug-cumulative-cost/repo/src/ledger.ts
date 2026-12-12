/** Spend per chat, as the Costs tab shows it. */
export class Ledger {
  private rows: { sessionId: string; usd: number }[] = [];

  record(sessionId: string, usd: number): void {
    this.rows.push({ sessionId, usd });
  }

  /** Each recorded turn's cost for a chat, oldest first. */
  turns(sessionId: string): number[] {
    return this.rows.filter((r) => r.sessionId === sessionId).map((r) => r.usd);
  }

  total(sessionId?: string): number {
    return this.rows.filter((r) => !sessionId || r.sessionId === sessionId).reduce((a, r) => a + r.usd, 0);
  }
}
