export type Tier = 0 | 1 | 2 | 3;
export const LABELS: Record<Tier, string> = { 0: "Haiku", 1: "Sonnet", 2: "Opus", 3: "Fable" };
export const isTier = (n: unknown): n is Tier => Number.isInteger(n) && (n as number) >= 0 && (n as number) <= 3;
