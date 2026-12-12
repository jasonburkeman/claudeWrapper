// npm run eval:classify — how well the free rules route the labeled set. No model calls.
// Add --all to print every case, not just the misses.

import { scoreRouting } from "./score.js";
import { MODELS, type Tier } from "../../src/models.js";

const s = scoreRouting();
const pct = (x: number) => `${Math.round(x * 100)}%`;
const label = (t: number) => MODELS[t as Tier]?.label ?? String(t);
console.log(`Routing set: ${s.n} cases`);
console.log(`  task type right: ${pct(s.typeAccuracy)}   tier acceptable: ${pct(s.tierAccuracy)}`);
console.log(`  security/schema below Opus: ${s.floorMisses.length} (must be 0)`);
console.log(`  under-routed (worse quality): ${s.under.length}   over-routed (wasted money): ${s.over.length}`);
const show = process.argv.includes("--all") ? s.results : s.results.filter((r) => !r.typeOk || r.under || r.over);
if (show.length) console.log("");
for (const r of show) {
  const flag = r.floorMiss ? "FLOOR" : r.under ? "UNDER" : r.over ? "OVER " : r.typeOk ? "ok   " : "type ";
  console.log(`${flag} want ${r.c.type}/${label(r.c.minTier)}  got ${r.got.taskType}/${label(r.tier)}  "${r.c.text.slice(0, 70)}"`);
}
process.exitCode = s.floorMisses.length ? 1 : 0;
