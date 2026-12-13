// Rule-based classifier (stage 1 of design §6). Free and deterministic.
// Stage 2 (Haiku side-call) comes in a later slice.

import type { Effort, Tier } from "./models.js";
import { EVAL_ROUTING, type EvalRoute } from "./eval-routing.js";

export type TaskType =
  | "security"
  | "schema"
  | "architecture"
  | "hard-debug"
  | "refactor"
  | "long-run"
  | "ordinary"
  | "simple"
  | "chitchat";

export interface Classification {
  taskType: TaskType;
  tier: Tier;
  effort: Effort;
  /** Floor this message sets for the rest of the session (security/schema only). */
  sessionFloor: Tier | null;
  confidence: number;
  matched: string[];
}

interface Row {
  type: TaskType;
  tier: Tier;
  effort: Effort;
  sticky: boolean;
  patterns: RegExp[];
}

const w = (...words: string[]) => words.map((x) => new RegExp(`\\b${x}\\b`, "i"));

// Order matters: first match wins (rubric §2).
const ROWS: Row[] = [
  {
    type: "security", tier: 2, effort: "high", sticky: true,
    patterns: w("auth", "oauth", "jwt", "secrets?", "credentials?", "passwords?", "iam", "rbac", "certs?", "certificates?", "tls", "ssl", "firewall", "dns", "cve", "injection", "xss", "csrf", "encrypt(ion)?", "pii", "api[ -]?keys?", "permissions?",
      // Found by the model eval (docs/model-eval.md): security work phrased without the words above.
      "(service|access|auth|bearer|api|session|refresh|github|gh) tokens?", "authori[sz]\\w*", "authenticat\\w*", "unauthori[sz]ed",
      "access control", "cloudflare access", "privilege\\w*", "path traversal", "traversal", "sandbox(ed|ing)?",
      "(read|reach|access|write|open)\\w* (any )?(files? )?outside", "outside (the|a|its|this|their) (project'?s? )?(folder|directory|root|repo)",
      "signed urls?", "cors", "ssrf", "rce",
      // Found by the labeled routing set (eval/routing/cases.ts).
      "other users'?", "idor", "(verify|check|validate)\\w* (the )?(\\w+ )?signatures?", "signature header", "inject\\w*", "script tags?",
      "escape (the )?(scratch|sandbox|checkout|project folder)", "\\w+_(api_)?(key|token|secret)", "never (be |gets? |ends? up )?logged"),
  },
  {
    type: "schema", tier: 2, effort: "high", sticky: true,
    patterns: w("schema", "migrations?", "migrate", "alter table", "drop (the )?(\\w+ ){0,2}(table|column|database)", "truncate", "replication", "backfill", "prod", "production", "customer data", "retention", "backups?", "delete from",
      // Found by the labeled routing set: changes to how saved data is stored or kept.
      "saved state", "state\\.json", "old (files|data|state) (still )?load\\w*", "(clean up|delete|purge|remove) (all )?old \\w+", "older than \\d+ days", "purge"),
  },
  {
    type: "architecture", tier: 2, effort: "high", sticky: false,
    patterns: w("architecture", "design(ing)? (how|a|an|the (system|architecture|api|protocol|flow|data model))", "system design", "redesign the (architecture|flow|system)", "trade-?offs?", "which approach", "should we", "compare", "rfc", "spec"),
  },
  {
    type: "hard-debug", tier: 2, effort: "xhigh", sticky: false,
    patterns: w("still (failing|broken)", "same error", "doesn'?t work again", "race condition", "deadlock", "memory leak", "flaky", "heisenbug",
      "can'?t reproduce", "intermittent\\w*", "randomly (fails|breaks|hangs)"),
  },
  {
    type: "refactor", tier: 2, effort: "high", sticky: false,
    patterns: w("refactor", "restructure", "across (all|the) (files|modules)", "multi-?file",
      "split \\S+ into", "into smaller (modules|files)"),
  },
  {
    type: "long-run", tier: 3, effort: "high", sticky: false,
    patterns: w("autonomous(ly)?", "overnight", "end[- ]to[- ]end build", "build the whole", "until (all )?tests pass"),
  },
  {
    type: "simple", tier: 0, effort: "low", sticky: false,
    patterns: w("rename", "reformat", "format", "convert", "list", "what is", "typo", "lint", "sort", "regex for", "summari[sz]e", "spell", "capitali[sz]e"),
  },
];

const CHITCHAT = /^\s*(thanks?( you)?|thx|ok(ay)?|cool|great|nice|got it|👍)([.!\s]|👍|🙏)*$/iu;

/**
 * A "simple" keyword only wins in a short message. In a long one it's usually incidental
 * ("List each project ... sort by spend ... write tests"), and the model eval found those going
 * to Haiku. Longer messages with only simple hits fall through to ordinary (Sonnet).
 */
export const SIMPLE_MAX_WORDS = 14;

/**
 * Tier for a task type: the rubric's, unless the model eval (eval/, `npm run eval:routes`) found a
 * cheaper or stronger tier that passes. Security/schema rows never go below their rubric tier.
 */
function tierFor(type: TaskType, rubric: Tier, sticky: boolean, table: Partial<Record<string, EvalRoute>>): Tier {
  const e = table[type];
  if (!e) return rubric;
  return sticky ? (Math.max(rubric, e.tier) as Tier) : e.tier;
}

export function classify(message: string, evalTable: Partial<Record<string, EvalRoute>> = EVAL_ROUTING): Classification {
  if (CHITCHAT.test(message)) {
    return { taskType: "chitchat", tier: 0, effort: "low", sessionFloor: null, confidence: 0.95, matched: [] };
  }
  const words = message.trim().split(/\s+/).length;
  for (const row of ROWS) {
    if (row.type === "simple" && words > SIMPLE_MAX_WORDS) continue;
    const matched = row.patterns.filter((p) => p.test(message)).map((p) => p.source);
    if (matched.length > 0) {
      // More hits → more confident; risky rows are trusted on one hit.
      const confidence = row.sticky ? 0.9 : Math.min(0.6 + 0.15 * matched.length, 0.9);
      return {
        taskType: row.type,
        tier: tierFor(row.type, row.tier, row.sticky, evalTable),
        effort: row.effort,
        sessionFloor: row.sticky ? row.tier : null,
        confidence,
        matched,
      };
    }
  }
  // Unknown → Sonnet, medium (rubric rule 7). Never Haiku on low confidence.
  // The eval can set the ordinary tier, but at this confidence the router still lifts it to Sonnet.
  return { taskType: "ordinary", tier: tierFor("ordinary", 1, false, evalTable), effort: "medium", sessionFloor: null, confidence: 0.5, matched: [] };
}
