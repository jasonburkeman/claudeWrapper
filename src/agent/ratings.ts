// GENERATED from agent-mode eval runs (docs/agent-harness.md §3, PR D). Don't edit by hand.
// For each OpenRouter model: the Claude tier it matches per kind of work (it passed every eval task
// of that type that the tier passes). Auto only proposes paid models listed here, and always asks first.
// Empty until the first agent-mode eval run.

import type { Tier } from "../models.js";

export type ModelRatings = Record<string, Partial<Record<string, Tier>>>;

export const MODEL_RATINGS_GENERATED_AT: string | null = null;

export const MODEL_RATINGS: ModelRatings = {};
