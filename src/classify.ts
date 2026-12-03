// Rule-based classifier (stage 1 of design §6). Free and deterministic.
// Stage 2 (Haiku side-call) comes in a later slice.

import type { Effort, Tier } from "./models.js";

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
    patterns: w("auth", "oauth", "jwt", "secrets?", "credentials?", "passwords?", "iam", "rbac", "certs?", "certificates?", "tls", "ssl", "firewall", "dns", "cve", "injection", "xss", "csrf", "encrypt(ion)?", "pii", "api[ -]?keys?", "permissions?"),
  },
  {
    type: "schema", tier: 2, effort: "high", sticky: true,
    patterns: w("schema", "migrations?", "migrate", "alter table", "drop (table|column|database)", "truncate", "replication", "backfill", "prod", "production", "customer data", "retention", "backups?", "delete from"),
  },
  {
    type: "architecture", tier: 2, effort: "high", sticky: false,
    patterns: w("architecture", "design", "trade-?offs?", "which approach", "should we", "compare", "rfc", "spec"),
  },
  {
    type: "hard-debug", tier: 2, effort: "xhigh", sticky: false,
    patterns: w("still (failing|broken)", "same error", "doesn'?t work again", "race condition", "deadlock", "memory leak", "flaky", "heisenbug"),
  },
  {
    type: "refactor", tier: 2, effort: "high", sticky: false,
    patterns: w("refactor", "restructure", "across (all|the) (files|modules)", "multi-?file"),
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

const CHITCHAT = /^\s*(thanks?( you)?|thx|ok(ay)?|cool|great|nice|got it|👍)[.!\s]*$/i;

export function classify(message: string): Classification {
  if (CHITCHAT.test(message)) {
    return { taskType: "chitchat", tier: 0, effort: "low", sessionFloor: null, confidence: 0.95, matched: [] };
  }
  for (const row of ROWS) {
    const matched = row.patterns.filter((p) => p.test(message)).map((p) => p.source);
    if (matched.length > 0) {
      // More hits → more confident; risky rows are trusted on one hit.
      const confidence = row.sticky ? 0.9 : Math.min(0.6 + 0.15 * matched.length, 0.9);
      return {
        taskType: row.type,
        tier: row.tier,
        effort: row.effort,
        sessionFloor: row.sticky ? row.tier : null,
        confidence,
        matched,
      };
    }
  }
  // Unknown → Sonnet, medium (rubric rule 7). Never Haiku on low confidence.
  return { taskType: "ordinary", tier: 1, effort: "medium", sessionFloor: null, confidence: 0.5, matched: [] };
}
