// Is Auto paying off? Two honest measures over saved turns, instead of only "saved vs the top model":
//
// 1. Switch payback. After each automatic down switch, the turns that ran on the cheaper model
//    (until the next switch) are re-priced on the model it left, with that model's cache warm (the
//    rebuild write becomes a cache read). Net = what staying would have cost − what was paid,
//    rebuild included. A down switch that doesn't pay back is the router's hysteresis being wrong.
//    Up switches are about quality, so they show the extra spent and how often the work then passed.
//
// 2. $ per completed task. A task is the run of turns in a session up to and including a turn whose
//    outcome was "pass" (src/outcomes.ts: finished, last test run passed, the next message wasn't
//    "that's wrong"). Split by Auto vs a model you picked, with the pass rate of judged turns, and
//    what Auto's completed tasks would have cost on Opus with the same tokens (an estimate: a
//    different model uses different tokens).
//
// Pure functions. Turns with no token counts or from other models are left out of payback.

import { priceTokens, type CostTurn } from "./costs.js";
import type { Tier } from "./models.js";
import type { TurnTokens } from "./session.js";

export interface PaybackTurn extends CostTurn {
  switched?: boolean;
  direction?: "up" | "down" | "none";
  auto?: boolean;
  outcome?: "pass" | "fail";
}

export interface SwitchStats {
  count: number;
  /** Down: switches whose net is above zero. Up: segments whose judged turns all passed. */
  good: number;
  /** Down: USD saved net of the rebuild (negative = switching cost money). Up: extra USD spent. */
  netUSD: number;
}

export interface TaskStats {
  completed: number;
  spentUSD: number;
  perTaskUSD: number;
  /** Judged turns (outcome set) that passed, 0–1; null when none were judged. */
  passRate: number | null;
  judged: number;
}

export interface RoutingReport {
  down: SwitchStats;
  up: SwitchStats;
  auto: TaskStats & { onOpusUSD: number };
  picked: TaskStats;
}

const hasTokens = (t: TurnTokens) => t.input + t.cacheRead + t.cacheWrite + t.output > 0;
/** The same turn on a model whose cache was already warm: the rebuild write becomes a read. */
const warm = (t: TurnTokens): TurnTokens => ({ ...t, cacheRead: t.cacheRead + t.cacheWrite, cacheWrite: 0 });

export function routingReport(sessions: { turns: PaybackTurn[] }[]): RoutingReport {
  const down: SwitchStats = { count: 0, good: 0, netUSD: 0 };
  const up: SwitchStats = { count: 0, good: 0, netUSD: 0 };
  const task = () => ({ completed: 0, spentUSD: 0, perTaskUSD: 0, passRate: null as number | null, judged: 0, passed: 0 });
  const auto = { ...task(), onOpusUSD: 0 };
  const picked = task();

  for (const s of sessions) {
    // Switch segments.
    let seg: { dir: "up" | "down"; from: Tier; paid: number; stay: number; judged: number; passed: number } | null = null;
    const close = () => {
      if (!seg) return;
      if (seg.dir === "down") { down.count++; const net = seg.stay - seg.paid; down.netUSD += net; if (net > 0) down.good++; }
      else { up.count++; up.netUSD += seg.paid - seg.stay; if (seg.judged > 0 && seg.passed === seg.judged) up.good++; }
      seg = null;
    };
    let prev: PaybackTurn | null = null;
    for (const t of s.turns) {
      const claude = !t.externalModel && hasTokens(t.tokens);
      if (t.switched || (prev && t.tier !== prev.tier)) {
        close();
        if (claude && prev && !prev.externalModel && t.auto !== false && (t.direction === "up" || t.direction === "down")) {
          seg = { dir: t.direction, from: prev.tier, paid: 0, stay: 0, judged: 0, passed: 0 };
          seg.paid += priceTokens(t.tier, t.tokens);
          seg.stay += priceTokens(seg.from, warm(t.tokens));
          if (t.outcome) { seg.judged++; if (t.outcome === "pass") seg.passed++; }
          prev = t;
          continue;
        }
      } else if (seg && claude) {
        seg.paid += priceTokens(t.tier, t.tokens);
        seg.stay += priceTokens(seg.from, t.tokens);
        if (t.outcome) { seg.judged++; if (t.outcome === "pass") seg.passed++; }
      }
      prev = t;
    }
    close();

    // Tasks: turns up to and including a passing turn.
    let run: PaybackTurn[] = [];
    for (const t of s.turns) {
      run.push(t);
      const bucket = t.auto === false ? picked : auto;
      if (t.outcome) { bucket.judged++; if (t.outcome === "pass") bucket.passed++; }
      if (t.outcome !== "pass") continue;
      const isAuto = run.every((x) => x.auto !== false);
      const b = isAuto ? auto : picked;
      b.completed++;
      b.spentUSD += run.reduce((a, x) => a + x.costUSD, 0);
      if (isAuto) auto.onOpusUSD += run.reduce((a, x) => a + (x.externalModel || !hasTokens(x.tokens) ? x.costUSD : priceTokens(2, x.tokens)), 0);
      run = [];
    }
  }
  const finish = <T extends ReturnType<typeof task>>(b: T) => {
    b.perTaskUSD = b.completed ? b.spentUSD / b.completed : 0;
    b.passRate = b.judged ? b.passed / b.judged : null;
    const { passed: _p, ...rest } = b;
    return rest;
  };
  return { down, up, auto: finish(auto), picked: finish(picked) };
}
