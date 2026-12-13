// Model tiers and list prices.
// Prices: Anthropic first-party list prices, checked against platform.claude.com/docs/en/about-claude/pricing
// on 2026-12-12. Re-check when the Costs tab says the table is old (PRICE_TABLE_MAX_AGE_DAYS).

export type Tier = 0 | 1 | 2 | 3;
export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

export const EFFORTS: readonly Effort[] = ["low", "medium", "high", "xhigh", "max"];

export interface ModelSpec {
  tier: Tier;
  id: string;
  label: string;
  /** USD per 1M tokens */
  input: number;
  output: number;
  cacheRead: number;
  /** Multiplier on `input` for writing the 5-minute cache. */
  cacheWriteMultiplier: number;
}

export const PRICE_TABLE_VERSION = "2026-12-12";

/** After this many days the Costs tab warns that the prices may be out of date. */
export const PRICE_TABLE_MAX_AGE_DAYS = 45;

/** Days since the price table was last checked against Anthropic's pricing page. */
export function priceTableAgeDays(now = Date.now()): number {
  return Math.floor((now - Date.parse(`${PRICE_TABLE_VERSION}T00:00:00Z`)) / 86_400_000);
}

export const MODELS: Record<Tier, ModelSpec> = {
  // Haiku cache hits are 10% of input ($0.01 up to 100K, $0.05 above); Sonnet and Opus 5%, Fable 2.5%.
  0: { tier: 0, id: "claude-haiku-5-5", label: "Haiku 5.5", input: 0.1, output: 0.5, cacheRead: 0.01, cacheWriteMultiplier: 1.25 },
  1: { tier: 1, id: "claude-sonnet-5-5", label: "Sonnet 5.5", input: 2, output: 10, cacheRead: 0.1, cacheWriteMultiplier: 1.25 },
  2: { tier: 2, id: "claude-opus-5-5", label: "Opus 5.5", input: 4, output: 20, cacheRead: 0.2, cacheWriteMultiplier: 1.25 },
  3: { tier: 3, id: "claude-fable-5-2", label: "Fable 5.2", input: 8, output: 40, cacheRead: 0.2, cacheWriteMultiplier: 1.25 },
};

/** Haiku 5.5 charges a higher rate once the prompt exceeds 100K tokens. */
const HAIKU_LONG_CONTEXT = { threshold: 100_000, input: 0.5, output: 2.5, cacheRead: 0.05 };

export function inputPrice(tier: Tier, contextTokens: number): number {
  if (tier === 0 && contextTokens > HAIKU_LONG_CONTEXT.threshold) return HAIKU_LONG_CONTEXT.input;
  return MODELS[tier].input;
}

export function outputPrice(tier: Tier, contextTokens: number): number {
  if (tier === 0 && contextTokens > HAIKU_LONG_CONTEXT.threshold) return HAIKU_LONG_CONTEXT.output;
  return MODELS[tier].output;
}

/** USD per 1M tokens for a prompt-cache hit. Haiku's rises above 100K tokens like its other prices. */
export function cacheReadPrice(tier: Tier, contextTokens: number): number {
  if (tier === 0 && contextTokens > HAIKU_LONG_CONTEXT.threshold) return HAIKU_LONG_CONTEXT.cacheRead;
  return MODELS[tier].cacheRead;
}

export function tierOfModel(modelId: string): Tier | undefined {
  for (const t of [0, 1, 2, 3] as const) if (MODELS[t].id === modelId) return t;
  return undefined;
}

export function parseTier(s: string): Tier | undefined {
  const k = s.toLowerCase();
  if (["0", "t0", "haiku"].includes(k)) return 0;
  if (["1", "t1", "sonnet"].includes(k)) return 1;
  if (["2", "t2", "opus"].includes(k)) return 2;
  if (["3", "t3", "fable"].includes(k)) return 3;
  return tierOfModel(s);
}

/** USD per 1M tokens for writing the 5-minute prompt cache. */
export function cacheWriteRate(tier: Tier, contextTokens: number): number {
  return inputPrice(tier, contextTokens) * MODELS[tier].cacheWriteMultiplier;
}
