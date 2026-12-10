import { test } from "node:test";
import assert from "node:assert/strict";
import { loadSessions, type SessionRecord } from "../src/sessions.ts";

const mk = (id: string, status: SessionRecord["status"]): SessionRecord => ({
  id, project: "demo", status, messages: [{ role: "user", text: "hi" }],
});

test("running but not live → interrupted with one restart message", () => {
  const [s] = loadSessions([mk("a", "running")], new Set());
  assert.equal(s!.status, "interrupted");
  assert.equal(s!.messages.length, 2);
  assert.equal(s!.messages[1]!.role, "system");
  assert.match(s!.messages[1]!.text, /restart/i);
});

test("live running session stays running, untouched", () => {
  const [s] = loadSessions([mk("a", "running")], new Set(["a"]));
  assert.equal(s!.status, "running");
  assert.equal(s!.messages.length, 1);
});

test("idle and done are unchanged", () => {
  const out = loadSessions([mk("a", "idle"), mk("b", "done")], new Set());
  assert.deepEqual(out.map((s) => s.status), ["idle", "done"]);
  assert.equal(out[0]!.messages.length, 1);
});

test("saved input is not mutated", () => {
  const saved = [mk("a", "running")];
  loadSessions(saved, new Set());
  assert.equal(saved[0]!.status, "running");
  assert.equal(saved[0]!.messages.length, 1);
});
