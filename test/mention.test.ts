import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveMention } from "../src/mention.ts";

const P = [
  { id: "a", name: "orchaestra" },
  { id: "b", name: "remediatr" },
  { id: "c", name: "finance-tracker", repo: "jasonburkeman/finance-tracker" },
  { id: "d", name: "claudeWrapper", repo: "jasonburkeman/claudewrapper" },
  { id: "e", name: "blisscorelabs" },
  { id: "f", name: "burkemanholdings" },
];

test("leading @project picks the project and is removed from the text", () => {
  assert.deepEqual(resolveMention("@orchaestra: fix the printer timeout", P, null), { ok: true, projectId: "a", text: "fix the printer timeout", mentioned: true });
  assert.deepEqual(resolveMention("@remediatr fix it", P, "a"), { ok: true, projectId: "b", text: "fix it", mentioned: true });
});

test("@project mid-sentence routes and reads naturally", () => {
  const r = resolveMention("in @orchaestra, why is login slow?", P, null);
  assert.deepEqual(r, { ok: true, projectId: "a", text: "in orchaestra, why is login slow?", mentioned: true });
});

test("no mention falls back to the last project", () => {
  assert.deepEqual(resolveMention("  and add a test  ", P, "b"), { ok: true, projectId: "b", text: "and add a test", mentioned: false });
  assert.deepEqual(resolveMention("hello", P, null), { ok: true, projectId: null, text: "hello", mentioned: false });
});

test("case-insensitive, unique prefix and repo name all match", () => {
  assert.equal((resolveMention("@ORCH hi", P, null) as any).projectId, "a");
  assert.equal((resolveMention("@claudewrapper hi", P, null) as any).projectId, "d");
  assert.equal((resolveMention("@fin hi", P, null) as any).projectId, "c");
});

test("ambiguous prefix and unknown leading mention are errors, not guesses", () => {
  const amb = resolveMention("@b hi", P, "a");
  assert.equal(amb.ok, false);
  assert.deepEqual((amb as any).candidates.sort(), ["blisscorelabs", "burkemanholdings"]);
  assert.equal(resolveMention("@nope do it", P, "a").ok, false);
});

test("emails, package names and unknown mid-text mentions are left alone", () => {
  assert.deepEqual(resolveMention("bump @types/node and mail bart@orchaestra.com", P, "b"), { ok: true, projectId: "b", text: "bump @types/node and mail bart@orchaestra.com", mentioned: false });
});

test("two projects in one message is an error", () => {
  const r = resolveMention("@orchaestra compare with @remediatr", P, null);
  assert.equal(r.ok, false);
});

test("same project twice is fine", () => {
  const r = resolveMention("@orchaestra look at @orchaestra docs", P, null);
  assert.deepEqual(r, { ok: true, projectId: "a", text: "look at orchaestra docs", mentioned: true });
});
