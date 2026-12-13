// Spend alerts: a heads-up once spending reaches 80% of a cap, and again when it reaches the cap.
// Caps watched:
//   chat    agent mode's per-session cap on paid models (MoneyGuard)
//   day     agent mode's per-day cap on paid models (MoneyGuard)
//   project the project's monthly budget (Settings › Budget), all models
//   hosted  the hosted dashboard's monthly cap, all projects
//   daily   the spend cap per day, every chat and model (src/caps.ts)
//   session the spend cap per chat, every model (src/caps.ts)
// Each alert fires once per cap, level and period (day, month or chat), so it never nags.

export const ALERT_AT = 0.8;

export type AlertScope = "chat" | "day" | "project" | "hosted" | "daily" | "session";

export interface CapUse {
  scope: AlertScope;
  /** What the cap belongs to: session id, project id, "all". */
  id: string;
  /** Period the cap resets with: local day "2026-12-07", month "2026-12", or "chat". */
  period: string;
  spentUSD: number;
  capUSD: number;
  /** For the message: "this chat", "today's paid-model spend", "payments-api this month". */
  label: string;
  /** What happens at 100%, added to the "cap reached" text. */
  after?: string;
}

export interface Alert extends CapUse {
  key: string;
  level: "warn" | "over";
  fraction: number;
  text: string;
}

const usd = (n: number) => `$${n.toFixed(n >= 1 ? 2 : 4)}`;

export function alertText(u: CapUse, level: Alert["level"]): string {
  const pct = Math.round((u.spentUSD / u.capUSD) * 100);
  const what = { chat: "per-chat cap for paid models", day: "daily cap for paid models", project: "monthly budget", hosted: "dashboard's monthly cap", daily: "daily spend cap", session: "per-chat spend cap" }[u.scope];
  return level === "over"
    ? `Spending cap reached: ${u.label} has used ${usd(u.spentUSD)} of the ${usd(u.capUSD)} ${what} (${pct}%).${u.scope === "chat" || u.scope === "day" ? " Paid models stop here until it resets or you raise the cap." : ""}${u.after ? ` ${u.after}` : ""}`
    : `Heads-up: ${u.label} has used ${usd(u.spentUSD)} of the ${usd(u.capUSD)} ${what} (${pct}%).`;
}

/** The alerts these cap uses call for right now (at most one per cap: the higher level). */
export function currentAlerts(uses: CapUse[], at = ALERT_AT): Alert[] {
  const out: Alert[] = [];
  for (const u of uses) {
    if (!(u.capUSD > 0)) continue;
    const fraction = u.spentUSD / u.capUSD;
    if (fraction < at) continue;
    const level: Alert["level"] = fraction >= 1 ? "over" : "warn";
    out.push({ ...u, level, fraction, key: `${u.scope}:${u.id}:${u.period}:${level}`, text: alertText(u, level) });
  }
  return out;
}

/** Alerts not sent yet, and the updated list of sent keys (newest kept). */
export function newAlerts(uses: CapUse[], fired: string[], at = ALERT_AT): { fresh: Alert[]; fired: string[] } {
  const seen = new Set(fired);
  const fresh = currentAlerts(uses, at).filter((a) => !seen.has(a.key));
  return { fresh, fired: [...fired, ...fresh.map((a) => a.key)].slice(-300) };
}
