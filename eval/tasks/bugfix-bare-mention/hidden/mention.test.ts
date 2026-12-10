import { test } from "node:test";
import assert from "node:assert/strict";
import { parseMention } from "../src/mention.ts";

const P = ["remediatr", "claudeWrapper"];

test("bare @project switches only", () => {
  assert.deepEqual(parseMention("@remediatr", P), { project: "remediatr", message: "", switchOnly: true });
  assert.deepEqual(parseMention("  @remediatr  ", P), { project: "remediatr", message: "", switchOnly: true });
});

test("@project with message", () => {
  assert.deepEqual(parseMention("@remediatr fix the build", P), { project: "remediatr", message: "fix the build", switchOnly: false });
});

test("case-insensitive, canonical name", () => {
  assert.equal(parseMention("@CLAUDEWRAPPER hi", P).project, "claudeWrapper");
  assert.equal(parseMention("@claudewrapper", P).project, "claudeWrapper");
});

test("unknown @name and plain text untouched", () => {
  assert.deepEqual(parseMention("@nobody hello", P), { project: null, message: "@nobody hello", switchOnly: false });
  assert.deepEqual(parseMention("@nobody", P), { project: null, message: "@nobody", switchOnly: false });
  assert.deepEqual(parseMention("hello", P), { project: null, message: "hello", switchOnly: false });
});
