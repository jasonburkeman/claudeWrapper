import { test } from "node:test";
import assert from "node:assert/strict";
import { route } from "../src/router.ts";
import { decide } from "../src/main.ts";

test("routes by kind of work", () => {
  assert.equal(route("rename foo").tier, 0);
  assert.equal(route("add a button").tier, 1);
  assert.equal(route("rotate the auth token").tier, 2);
  assert.equal(route("refactor the store").tier, 3);
});

test("config and command line combine", () => {
  const r = decide('{"margin": 1}', ["--no-smart", "add", "a", "button"]);
  assert.deepEqual([r.config.margin, r.config.smart, r.decision.tier], [1, false, 1]);
});
