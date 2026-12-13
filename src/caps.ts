// Spend caps for every chat, on every model (Settings › Model & effort › Spend caps):
//   daily    most all chats together may spend per local calendar day
//   session  most one chat (session) may spend in its lifetime
// When a cap is reached, onHit decides what happens to the next message:
//   pause    nothing more is sent until the cap resets or is raised; a running turn is stopped
//            when it would pass what is left (the same in-turn guard as the project budget)
//   cheaper  Auto keeps going on Haiku; work that must stay higher (a security/schema floor, a
//            model you pinned, a non-Claude chat) pauses instead, so the cap never silently
//            downgrades something you asked for.
// Caps are off (0) until set, so nothing changes for anyone who never opens the setting.
// On a Max/Pro sign-in, Claude's dollar figures are list-price value, not charges; the caps then
// act as a usage governor. On an API key or OpenRouter they are real money.

import type { Tier } from "./models.js";

export type OnHit = "pause" | "cheaper";

export interface SpendCaps {
  /** USD per local day, all chats; 0 = no cap. */
  dailyUSD: number;
  /** USD per chat (session); 0 = no cap. */
  sessionUSD: number;
  onHit: OnHit;
}

export const NO_CAPS: SpendCaps = { dailyUSD: 0, sessionUSD: 0, onHit: "pause" };

/** Heads-up level, the same 80% as src/alerts.ts. */
export const WARN_AT = 0.8;

export interface Meter { spentUSD: number; capUSD: number; fraction: number }

export interface CapStatus {
  caps: SpendCaps;
  daily: Meter | null;
  session: Meter | null;
  /** The cap that is reached, daily first; null when neither is. */
  hit: "daily" | "session" | null;
  /** Worst of the two meters. */
  level: "ok" | "warn" | "over";
}

const money = (n: unknown, fallback: number): number => {
  const x = typeof n === "number" ? n : typeof n === "string" && n.trim() !== "" ? Number(n) : NaN;
  return Number.isFinite(x) && x >= 0 ? Math.min(Math.round(x * 1e6) / 1e6, 1e6) : fallback;
};

/** Accepts anything (saved state, a request body) and returns valid caps. Unknown onHit → pause. */
export function sanitizeCaps(x: unknown, base: SpendCaps = NO_CAPS): SpendCaps {
  const o = x && typeof x === "object" ? (x as Record<string, unknown>) : {};
  return {
    dailyUSD: "dailyUSD" in o ? money(o.dailyUSD, base.dailyUSD) : base.dailyUSD,
    sessionUSD: "sessionUSD" in o ? money(o.sessionUSD, base.sessionUSD) : base.sessionUSD,
    onHit: o.onHit === "cheaper" || o.onHit === "pause" ? o.onHit : base.onHit,
  };
}

function meter(spentUSD: number, capUSD: number): Meter | null {
  return capUSD > 0 ? { spentUSD, capUSD, fraction: spentUSD / capUSD } : null;
}

export function capStatus(caps: SpendCaps, daySpentUSD: number, sessionSpentUSD: number | null): CapStatus {
  const daily = meter(daySpentUSD, caps.dailyUSD);
  const session = sessionSpentUSD === null ? null : meter(sessionSpentUSD, caps.sessionUSD);
  const hit = daily && daily.fraction >= 1 ? "daily" : session && session.fraction >= 1 ? "session" : null;
  const worst = Math.max(daily?.fraction ?? 0, session?.fraction ?? 0);
  return { caps, daily, session, hit, level: worst >= 1 ? "over" : worst >= WARN_AT ? "warn" : "ok" };
}

const usd = (n: number) => `$${n.toFixed(2)}`;

function hitText(st: CapStatus): string {
  return st.hit === "daily"
    ? `Today's spend (${usd(st.daily!.spentUSD)}) has reached the daily cap of ${usd(st.daily!.capUSD)}`
    : `This chat has spent ${usd(st.session!.spentUSD)}, which reaches the per-chat cap of ${usd(st.session!.capUSD)}`;
}
const RAISE = "raise or clear it under Settings › Model & effort › Spend caps";
const RESET = (st: CapStatus) => (st.hit === "daily" ? "Wait for midnight, or " : "Start a New chat, or ");

export type CapAction =
  | { action: "allow" }
  | { action: "cheaper"; note: string }
  | { action: "pause"; message: string };

/**
 * What a cap means for the next message in a chat.
 * external: a non-Claude (OpenRouter) chat; pinned: the model the user pinned, if any;
 * floor: the session's security/schema floor, if any.
 */
export function capAction(st: CapStatus, ctx: { external: boolean; pinned: Tier | null; floor: Tier | null }): CapAction {
  if (!st.hit) return { action: "allow" };
  const base = hitText(st);
  if (st.caps.onHit === "pause") return { action: "pause", message: `${base}, so new messages are paused. ${RESET(st)}${RAISE}.` };
  if (ctx.external) return { action: "pause", message: `${base}. Cheaper mode moves Auto to Haiku, but this chat is on another model, so it is paused. Switch the chat to Auto to continue on Haiku, or ${RAISE}.` };
  if (ctx.pinned !== null && ctx.pinned > 0) return { action: "pause", message: `${base}. Cheaper mode moves Auto to Haiku, but you pinned this chat to a model, so it is paused rather than switched behind your back. Set the model to Auto to continue on Haiku, or ${RAISE}.` };
  if (ctx.floor !== null && ctx.floor > 0) return { action: "pause", message: `${base}. Cheaper mode moves Auto to Haiku, but this chat is security or schema work that needs a stronger model, so it is paused. ${RESET(st)}${RAISE}.` };
  return { action: "cheaper", note: `${base}; cheaper mode: Auto stays on Haiku until it resets` };
}

/** For the in-turn guard (src/turncap.ts): what is left under each cap, pause mode only. */
export function capRemaining(st: CapStatus): { usd: number; why: string }[] {
  if (st.caps.onHit !== "pause") return [];
  const out: { usd: number; why: string }[] = [];
  if (st.daily) out.push({ usd: Math.max(0, st.daily.capUSD - st.daily.spentUSD), why: `what was left of the ${usd(st.daily.capUSD)} daily cap` });
  if (st.session) out.push({ usd: Math.max(0, st.session.capUSD - st.session.spentUSD), why: `what was left of the ${usd(st.session.capUSD)} per-chat cap` });
  return out;
}

/** Local calendar day "YYYY-MM-DD" of the machine running the server. */
export function serverDay(at: string | number | Date = Date.now()): string {
  const d = new Date(at);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
