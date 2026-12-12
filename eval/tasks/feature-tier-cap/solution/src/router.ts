import { LABELS, type Tier } from "./models.ts";

export interface Decision { tier: Tier; reason: string }

const SECURITY = /\b(auth|token|secret|password|permission)s?\b/i;
const HARD = /\b(refactor|race|design|architecture)\b/i;
const SIMPLE = /^(rename|typo|format)\b/i;

/** Picks a tier for a message, never above maxTier. Security work never goes below Opus, cap or not. */
export function route(message: string, maxTier: Tier = 3): Decision {
  if (SECURITY.test(message)) return { tier: 2, reason: "security floor" };
  const d: Decision = HARD.test(message) ? { tier: 3, reason: "hard work" } : SIMPLE.test(message) ? { tier: 0, reason: "simple" } : { tier: 1, reason: "ordinary" };
  return d.tier > maxTier ? { tier: maxTier, reason: `${d.reason}; capped at ${LABELS[maxTier]}` } : d;
}

export const describe = (d: Decision) => `${LABELS[d.tier]}: ${d.reason}`;
