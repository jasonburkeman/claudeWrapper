import { test } from "node:test";
import assert from "node:assert/strict";
import { scoreRouting } from "../eval/routing/score.ts";

// The labeled routing set (eval/routing/cases.ts). Add a case whenever Auto misroutes something real.
const s = scoreRouting();
const show = (rs: typeof s.results) => rs.map((r) => `${r.c.type} → ${r.got.taskType}: "${r.c.text}"`).join("\n");

test("routing set: security and schema never land below Opus", () => {
  assert.equal(s.floorMisses.length, 0, show(s.floorMisses));
});

test("routing set: nothing that needs Sonnet or better is sent lower", () => {
  assert.equal(s.under.length, 0, show(s.under));
});

test("routing set: task type accuracy stays at or above 95%", () => {
  assert.ok(s.typeAccuracy >= 0.95, `type accuracy ${(s.typeAccuracy * 100).toFixed(0)}%\n${show(s.results.filter((r) => !r.typeOk))}`);
});

test("routing set: a long message with an incidental 'list' or 'sort' is not Haiku work", () => {
  const long = s.results.filter((r) => r.c.text.split(/\s+/).length > 14 && r.c.type === "ordinary");
  assert.ok(long.length >= 4);
  for (const r of long) assert.ok(r.tier >= 1, r.c.text);
});
