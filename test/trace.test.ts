import { test } from "node:test";
import assert from "node:assert/strict";
import { decidingStage, describeTrace, type TraceStep } from "../src/trace.ts";

test("trace: marks the steps that moved the pick and names the deciding stage", () => {
  const steps: TraceStep[] = [
    { stage: "rules", tier: 1, note: "ordinary" },
    { stage: "haiku", tier: 2, note: "multi-file change" },
    { stage: "outcomes", tier: 1, note: "Sonnet keeps passing" },
    { stage: "router", tier: 1, note: "stays" },
  ];
  const lines = describeTrace(steps);
  assert.match(lines[1]!, /Haiku check → Opus 5\.5 ↑/);
  assert.match(lines[2]!, /Past results → Sonnet 5\.5 ↓/);
  assert.doesNotMatch(lines[3]!, /[↑↓]/);
  assert.equal(decidingStage(steps), "outcomes");
  assert.equal(decidingStage([]), null);
});

test("manager: each Claude turn records why it got its model", async () => {
  const { SessionManager } = await import("../src/manager.ts");
  const { mockQuery } = await import("../src/mock.ts");
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const m = new SessionManager(mockQuery(), join(mkdtempSync(join(tmpdir(), "cw-trace-")), "state.json"), { validatePaths: false, sideClassifier: null });
  const p = m.createProject("app", "/tmp/app", { maxTier: 1 }, true);
  const s = m.createSession(p.id);
  await m.send(s.id, "refactor and restructure the store across all the files");
  const t = m.session(s.id).turns[0]!;
  const stages = (t.trace ?? []).map((x) => x.stage);
  assert.deepEqual(stages.slice(0, 1), ["rules"]);
  assert.ok(stages.includes("router"));
  assert.ok(stages.includes("cap"), stages.join(","));
  assert.equal(t.trace!.at(-1)!.tier, 1);
});
