// Pure helpers for the model eval (eval/run.ts). No I/O here, so test/eval.test.ts can cover them.

import { isAbsolute, relative, resolve, sep } from "node:path";
import { MODELS, type Effort, type Tier } from "../src/models.js";

export type RouteType = "simple" | "ordinary" | "refactor" | "hard-debug" | "security" | "schema" | "architecture" | "long-run";

export interface ReviewIssue { name: string; any: string[]; all: string[] }

export interface TaskSpec {
  id: string;
  kind: string;
  routeType: RouteType;
  basedOn: string;
  prompt: string;
  /** Files handed to chat-only models (they can't read the repo themselves). */
  chatFiles: string[];
  /** A test file the model was asked to write; it must exist and pass. */
  expectsTests?: string;
  /** Review tasks are scored on the answer text, not on tests. */
  review?: { issues: ReviewIssue[]; passIfFound: number };
}

/** Who answers: a Claude tier through the Agent SDK, or an OpenRouter model id. */
export type Contestant =
  | { kind: "claude"; tier: Tier; mode: "agent" | "chat" }
  | { kind: "other"; id: string; inPerM: number | null; outPerM: number | null };

export function contestantName(c: Contestant): string {
  return c.kind === "claude" ? `${MODELS[c.tier].label}${c.mode === "chat" ? " (chat)" : ""}` : c.id;
}

// ---------------------------------------------------------------- review scoring

/**
 * An issue counts as found when one paragraph or bullet of the answer names all of `all`
 * and at least one of `any` (case-insensitive). Matching per chunk stops a long answer
 * from "finding" an issue by mentioning its words in unrelated places.
 */
export function scoreReview(answer: string, issues: ReviewIssue[]): { found: string[]; missed: string[] } {
  const chunks = answer
    .split(/\n\s*\n|\n(?=\s*(?:[-*•]|\d+[.)])\s)/)
    .map((c) => c.toLowerCase())
    .filter((c) => c.trim() !== "");
  const found: string[] = [];
  const missed: string[] = [];
  for (const i of issues) {
    const hit = chunks.some((c) => i.all.every((w) => c.includes(w.toLowerCase())) && i.any.some((w) => c.includes(w.toLowerCase())));
    (hit ? found : missed).push(i.name);
  }
  return { found, missed };
}

// ---------------------------------------------------------------- chat-mode file edits

export const CHAT_FORMAT = [
  "You can't run tools or read other files. Every file you need is included below.",
  "To change a file, reply with its complete new content, like this:",
  "",
  "FILE: src/example.ts",
  "```ts",
  "...the whole file...",
  "```",
  "",
  "Use one FILE block per file you change or create. Files you don't include stay as they are.",
].join("\n");

/** Pull `FILE: path` + fenced block pairs out of a chat answer. Paths that leave the repo are dropped. */
export function parseFileBlocks(answer: string, root: string): { path: string; content: string }[] {
  const out: { path: string; content: string }[] = [];
  const re = /^FILE:\s*`?([^\s`]+)`?\s*\n```[^\n]*\n([\s\S]*?)\n```/gm;
  for (let m = re.exec(answer); m; m = re.exec(answer)) {
    const safe = insideRoot(root, m[1]!);
    if (safe) out.push({ path: safe, content: m[2]! + "\n" });
  }
  return out;
}

/** Absolute path of `rel` inside `root`, or null if it would escape (model output is untrusted). */
export function insideRoot(root: string, rel: string): string | null {
  if (rel.includes("\0") || isAbsolute(rel) || /^[a-zA-Z]:/.test(rel)) return null;
  const base = resolve(root);
  const full = resolve(base, rel);
  const r = relative(base, full);
  if (r === "" || r === ".." || r.startsWith(".." + sep) || isAbsolute(r) || r.split(sep)[0] === ".git") return null;
  return full;
}

// ---------------------------------------------------------------- agent sandbox

/**
 * Bash commands the model may run in the scratch folder. Runs on the real machine, so: one command
 * only (no ; & | ` $( > < or newlines), no `node -e/-p`, and no paths that leave the folder.
 * This stops casual escapes, not a determined one: `npm test` runs code the model wrote. Real
 * isolation needs a container or VM (docs/model-eval.md).
 */
export function safeBash(cmd: string): boolean {
  const c = cmd.trim();
  if (/[;&|`<>\n\r]|\$\(/.test(c)) return false;
  if (/(^|\s)(\/|~|[a-zA-Z]:[\\/])|\.\.([\\/]|\s|$)/.test(c.replace(/^\S+/, ""))) return false;
  if (/^node\b/.test(c) && /\s(-e|-p|--eval|--print|-r|--require|--import(?! tsx\b))\b/.test(c)) return false;
  return /^(npm (run )?test\b|npx tsx --test\b|node (--test\b|--import tsx\b|[\w./-]+\.(ts|js|mjs)\b)|git (diff|status|log)\b|ls\b|cat |head |tail |grep |bash -n )/.test(c);
}

// ---------------------------------------------------------------- cost estimates

/**
 * Rough token use per task, for the dry-run estimate and the cost cap's look-ahead.
 * Agent runs: Claude Code's system prompt plus ~10 tool round trips, mostly cache reads.
 * These are guesses until a real run replaces them (results/*.json carry the real numbers).
 */
export const EST_TOKENS = {
  agent: { input: 5_000, cacheWrite: 30_000, cacheRead: 250_000, output: 8_000 },
  chat: { input: 4_000, cacheWrite: 0, cacheRead: 0, output: 3_000 },
} as const;

/** Effort changes output length a lot; scale the output guess by it. */
const EFFORT_OUT: Record<Effort, number> = { low: 0.5, medium: 1, high: 1.5, xhigh: 2.2, max: 3 };

export function estimateUSD(c: Contestant, effort: Effort): number {
  if (c.kind === "other") {
    const t = EST_TOKENS.chat;
    if (c.inPerM === null || c.outPerM === null) return 0.05; // unknown price: assume a mid-range model
    return (t.input * c.inPerM + t.output * EFFORT_OUT[effort] * c.outPerM) / 1e6;
  }
  const t = EST_TOKENS[c.mode];
  const m = MODELS[c.tier];
  return (t.input * m.input + t.cacheWrite * m.input * m.cacheWriteMultiplier + t.cacheRead * m.cacheRead + t.output * EFFORT_OUT[effort] * m.output) / 1e6;
}

// ---------------------------------------------------------------- results → routing

export interface RunResult {
  task: string;
  routeType: RouteType;
  contestant: string;
  /** Set for Claude contestants. */
  tier: Tier | null;
  mode: "agent" | "chat";
  effort: Effort;
  rep: number;
  pass: boolean;
  /** Why it failed, or "skipped: …" when it never ran. */
  note: string;
  testsPassed: number;
  testsTotal: number;
  /** Lines added + removed, test files excluded. */
  diffLines: number;
  costUSD: number;
  seconds: number;
  turns: number;
  skipped: boolean;
}

export interface RouteChoice {
  tier: Tier;
  effort: Effort;
  passRate: number;
  avgCostUSD: number;
  runs: number;
  /** Cheapest tier that passed, before the security/schema floor was applied. */
  evalTier: Tier;
  why: string;
}

/**
 * For each route type: the cheapest Claude tier (agent mode, the way Auto runs) whose pass rate
 * over every task and repeat of that type is at least `minPassRate`.
 * Security and schema never go below Opus: that floor is a hard rule (rubric §3.1), not a cost call.
 * Types with no passing tier, or fewer than `minRuns` runs on the passing tier, are left out, so
 * Auto keeps its built-in choice: one lucky pass on one small task isn't evidence.
 */
export function pickRoutes(results: RunResult[], minPassRate = 1, minRuns = 3): Partial<Record<RouteType, RouteChoice>> {
  const out: Partial<Record<RouteType, RouteChoice>> = {};
  const ran = results.filter((r) => !r.skipped && r.tier !== null && r.mode === "agent");
  const types = [...new Set(ran.map((r) => r.routeType))];
  for (const type of types) {
    for (const tier of [0, 1, 2, 3] as Tier[]) {
      const rs = ran.filter((r) => r.routeType === type && r.tier === tier);
      if (rs.length === 0) continue;
      const passRate = rs.filter((r) => r.pass).length / rs.length;
      if (passRate < minPassRate) continue;
      if (rs.length < minRuns) break; // the cheapest passing tier is under-tested: decide nothing
      const floor = type === "security" || type === "schema" ? 2 : 0;
      const chosen = Math.max(tier, floor) as Tier;
      out[type] = {
        tier: chosen,
        effort: rs[0]!.effort,
        passRate,
        avgCostUSD: rs.reduce((a, r) => a + r.costUSD, 0) / rs.length,
        runs: rs.length,
        evalTier: tier,
        why: chosen === tier
          ? `${MODELS[tier].label} passed ${Math.round(passRate * 100)}% of ${rs.length} run(s)${tier > 0 ? "; cheaper tiers didn't" : ""}`
          : `${MODELS[tier].label} passed, but ${type} keeps the ${MODELS[chosen].label} floor`,
      };
      break;
    }
  }
  return out;
}

/** Group results into a pass/cost table: rows = tasks, columns = contestants. */
export function summarize(results: RunResult[]): { contestants: string[]; rows: { task: string; routeType: RouteType; cells: Record<string, RunResult[]> }[] } {
  const contestants = [...new Set(results.map((r) => r.contestant))];
  const tasks = [...new Set(results.map((r) => r.task))];
  return {
    contestants,
    rows: tasks.map((task) => {
      const rs = results.filter((r) => r.task === task);
      const cells: Record<string, RunResult[]> = {};
      for (const c of contestants) cells[c] = rs.filter((r) => r.contestant === c);
      return { task, routeType: rs[0]!.routeType, cells };
    }),
  };
}
