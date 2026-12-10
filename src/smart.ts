// Smarter Auto, stage 2 of design §6: a cheap Haiku side-call judges how hard a message is
// when the free rules aren't sure. The rules still own the security/schema floors: Haiku can
// add a floor, never remove one.

import { tmpdir } from "node:os";
import type { SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { classify, type Classification, type TaskType } from "./classify.js";
import { EFFORTS, MODELS, type Effort, type Tier } from "./models.js";
import { userMessage, type QueryFn } from "./session.js";

/** What the side-call returns. `costUSD` is what the Haiku call itself cost. */
export interface SideVerdict {
  taskType: TaskType;
  tier: Tier;
  effort: Effort;
  confidence: number;
  why: string;
  costUSD: number;
}

/** Judges one message, given a few recent turns for context. null = couldn't tell (use the rules). */
export type SideClassifier = (text: string, recent: string[]) => Promise<SideVerdict | null>;

export interface SmartResult extends Classification {
  /** Who decided: the free rules, or the Haiku check. */
  by: "rules" | "haiku";
  /** Haiku's one-line reason, when it decided. */
  why?: string;
  /** USD spent on the Haiku check (0 for rules). */
  costUSD: number;
}

const TASK_TYPES: TaskType[] = ["security", "schema", "architecture", "hard-debug", "refactor", "long-run", "ordinary", "simple", "chitchat"];

export const CLASSIFIER_SYSTEM = `You route coding-assistant messages to a model tier. Reply with ONE line of JSON and nothing else:
{"taskType": one of ${TASK_TYPES.map((t) => `"${t}"`).join("|")}, "tier": 0-3, "effort": "low"|"medium"|"high"|"xhigh", "confidence": 0-1, "why": "<= 12 words"}
Tiers: 0 = Haiku (trivial: renames, formatting, lookups, short factual answers, chit-chat), 1 = Sonnet (ordinary single-file coding, explanations), 2 = Opus (multi-file changes, debugging that already failed once, design and trade-offs, anything touching auth, secrets, permissions, schemas, migrations or production data), 3 = Fable (long autonomous builds, very hard reasoning across a whole system).
Effort is how hard the chosen model should think. Prefer a lower tier with higher effort over a higher tier with low effort.
Use the recent turns only to judge what the new message refers to. If unsure, say tier 1 with confidence under 0.6.`;

/** Rules are trusted without a Haiku check when they are this sure (chit-chat, security, schema). */
export const RULES_TRUSTED_AT = 0.9;

/** Parse Haiku's JSON line; null if it isn't usable. */
export function parseVerdict(text: string): Omit<SideVerdict, "costUSD"> | null {
  const m = text.match(/\{[\s\S]*\}/);
  if (!m) return null;
  let o: Record<string, unknown>;
  try { o = JSON.parse(m[0]) as Record<string, unknown>; } catch { return null; }
  const taskType = TASK_TYPES.includes(o.taskType as TaskType) ? (o.taskType as TaskType) : null;
  const tier = Number(o.tier);
  const effort = EFFORTS.includes(o.effort as Effort) && o.effort !== "max" ? (o.effort as Effort) : null;
  const confidence = Number(o.confidence);
  if (!taskType || !Number.isInteger(tier) || tier < 0 || tier > 3 || !effort || !Number.isFinite(confidence)) return null;
  return { taskType, tier: tier as Tier, effort, confidence: Math.max(0, Math.min(1, confidence)), why: typeof o.why === "string" ? o.why.slice(0, 120) : "" };
}

/** The real side-call: one Haiku turn through the Agent SDK, no tools, nothing saved. */
export function haikuClassifier(queryFn: QueryFn, timeoutMs = 10_000): SideClassifier {
  return async (text, recent) => {
    const context = recent.length ? `Recent turns (oldest first):\n${recent.map((r) => `- ${r}`).join("\n")}\n\n` : "";
    const prompt = `${context}New message:\n${text.slice(0, 4_000)}`;
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), timeoutMs);
    async function* one(): AsyncIterable<SDKUserMessage> { yield userMessage(prompt); }
    try {
      const q = queryFn({
        prompt: one(),
        options: {
          model: MODELS[0].id, effort: "low", maxTurns: 1, tools: [], persistSession: false, settingSources: [],
          systemPrompt: CLASSIFIER_SYSTEM, cwd: tmpdir(), abortController: abort,
        },
      });
      for await (const m of q as AsyncIterable<{ type: string; subtype?: string; result?: string; total_cost_usd?: number }>) {
        if (m.type !== "result") continue;
        if (m.subtype !== "success" || typeof m.result !== "string") return null;
        const v = parseVerdict(m.result);
        return v ? { ...v, costUSD: m.total_cost_usd ?? 0 } : null;
      }
      return null;
    } catch {
      return null; // timeout, auth trouble, offline: the rules still route the turn
    } finally {
      clearTimeout(timer);
    }
  };
}

/**
 * Rules first (free). If they aren't sure, ask Haiku. Security/schema hits from the rules keep their
 * floor whatever Haiku says; a security/schema verdict from Haiku adds the same floor.
 */
export async function smartClassify(text: string, recent: string[], side: SideClassifier | null, opts: { force?: boolean } = {}): Promise<SmartResult> {
  const rules = classify(text);
  // force: the start-of-task check always asks Haiku. Chit-chat stays with the rules.
  if (!side || rules.taskType === "chitchat" || (rules.confidence >= RULES_TRUSTED_AT && !opts.force)) return { ...rules, by: "rules", costUSD: 0 };
  const v = await side(text, recent);
  if (!v) return { ...rules, by: "rules", costUSD: 0 };
  const risky = v.taskType === "security" || v.taskType === "schema";
  const floor = rules.sessionFloor ?? (risky ? (Math.max(2, v.tier) as Tier) : null);
  return {
    taskType: v.taskType,
    tier: floor !== null && v.tier < floor ? floor : v.tier,
    effort: v.effort,
    sessionFloor: floor,
    confidence: v.confidence,
    matched: rules.matched,
    by: "haiku",
    why: v.why,
    costUSD: v.costUSD,
  };
}
