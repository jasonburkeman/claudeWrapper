// Plan usage (docs/budget-routing.md, Phase 1): how much of the Claude plan's usage windows are
// used up, from the Agent SDK's `rate_limit_event` messages. Read-only: nothing here changes routing.
//
// SDKRateLimitInfo (@anthropic-ai/claude-agent-sdk 0.3.335, sdk.d.ts):
//   status: "allowed" | "allowed_warning" | "rejected"
//   rateLimitType?: "five_hour" | "seven_day" | "seven_day_opus" | "seven_day_sonnet" | "seven_day_overage_included" | "overage"
//   utilization?: number      scale isn't documented: read as a fraction when ≤ 1, else a percent [inferred]
//   resetsAt?: number         unix time; seconds or milliseconds, judged by size [inferred]
// The event only comes on a Claude plan sign-in (Max, Pro). API keys get none, so there's nothing to show.

export type PlanStatus = "allowed" | "allowed_warning" | "rejected";

export interface PlanWindow {
  /** five_hour, seven_day, seven_day_opus, ... ("plan" when the event didn't say). */
  kind: string;
  status: PlanStatus;
  /** Percent of the window used, 0–100; null when the event didn't say. */
  pct: number | null;
  /** When the window resets, ISO; null when unknown. */
  resetsAt: string | null;
  /** When this was last heard, ISO. */
  at: string;
}

export interface PlanUsage { windows: Record<string, PlanWindow> }

/** What one turn saw: the tightest window when it ended. Saved on the turn record. */
export interface TurnPlan { kind: string; status: PlanStatus; pct: number | null }

const STATUSES: PlanStatus[] = ["allowed", "allowed_warning", "rejected"];

/** Labels for the chip's tooltip. */
export const WINDOW_LABELS: Record<string, string> = {
  five_hour: "5-hour window",
  seven_day: "Weekly",
  seven_day_opus: "Weekly, Opus",
  seven_day_sonnet: "Weekly, Sonnet",
  seven_day_overage_included: "Weekly, with extra usage",
  overage: "Extra usage",
  plan: "Plan",
};

/** One window from an SDK message, or null when it isn't a usable rate_limit_event. */
export function parseRateLimitEvent(m: unknown, now = Date.now()): PlanWindow | null {
  const ev = m as { type?: unknown; rate_limit_info?: Record<string, unknown> } | null;
  if (!ev || ev.type !== "rate_limit_event" || !ev.rate_limit_info || typeof ev.rate_limit_info !== "object") return null;
  const info = ev.rate_limit_info;
  const status = STATUSES.includes(info.status as PlanStatus) ? (info.status as PlanStatus) : null;
  if (!status) return null;
  const kind = typeof info.rateLimitType === "string" && /^[a-z_]{1,40}$/.test(info.rateLimitType) ? info.rateLimitType : "plan";
  return { kind, status, pct: toPct(info.utilization), resetsAt: toIso(info.resetsAt), at: new Date(now).toISOString() };
}

function toPct(v: unknown): number | null {
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0) return null;
  const pct = v <= 1 ? v * 100 : v;
  return Math.min(100, Math.round(pct * 10) / 10);
}

function toIso(v: unknown): string | null {
  if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) return null;
  const ms = v < 1e12 ? v * 1000 : v;
  const d = new Date(ms);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/** Record a window, replacing what was known about the same kind. */
export function applyWindow(u: PlanUsage, w: PlanWindow): PlanUsage {
  return { windows: { ...u.windows, [w.kind]: w } };
}

/** Windows still current: a window whose reset time has passed no longer says anything. */
export function currentWindows(u: PlanUsage, now = Date.now()): PlanWindow[] {
  return Object.values(u.windows).filter((w) => !w.resetsAt || Date.parse(w.resetsAt) > now);
}

const STATUS_RANK: Record<PlanStatus, number> = { allowed: 0, allowed_warning: 1, rejected: 2 };

/** The window closest to running out: worst status first, then highest percent. null when nothing is known. */
export function tightest(u: PlanUsage, now = Date.now()): PlanWindow | null {
  let best: PlanWindow | null = null;
  for (const w of currentWindows(u, now)) {
    if (!best) { best = w; continue; }
    const byStatus = STATUS_RANK[w.status] - STATUS_RANK[best.status];
    if (byStatus > 0 || (byStatus === 0 && (w.pct ?? -1) > (best.pct ?? -1))) best = w;
  }
  return best;
}

/** What a turn saved: the tightest window, or undefined when nothing is known (API key, demo). */
export function turnPlan(u: PlanUsage, now = Date.now()): TurnPlan | undefined {
  const t = tightest(u, now);
  return t ? { kind: t.kind, status: t.status, pct: t.pct } : undefined;
}

/** For the UI: the tightest window and every current one. null when there's nothing to show. */
export function planStatus(u: PlanUsage, now = Date.now()): { tightest: PlanWindow; windows: PlanWindow[] } | null {
  const t = tightest(u, now);
  if (!t) return null;
  return { tightest: t, windows: currentWindows(u, now).sort((a, b) => a.kind.localeCompare(b.kind)) };
}
