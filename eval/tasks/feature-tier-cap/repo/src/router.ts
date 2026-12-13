import { LABELS, type Tier } from "./models.ts";

export interface Decision { tier: Tier; reason: string }

const SECURITY = /\b(auth|token|secret|password|permission)s?\b/i;
const HARD = /\b(refactor|race|design|architecture)\b/i;
const SIMPLE = /^(rename|typo|format)\b/i;

/** Picks a tier for a message. Security work never goes below Opus. */
export function route(message: string): Decision {
  if (SECURITY.test(message)) return { tier: 2, reason: "security floor" };
  if (HARD.test(message)) return { tier: 3, reason: "hard work" };
  if (SIMPLE.test(message)) return { tier: 0, reason: "simple" };
  return { tier: 1, reason: "ordinary" };
}

export const describe = (d: Decision) => `${LABELS[d.tier]}: ${d.reason}`;
