import { test } from "node:test";
import assert from "node:assert/strict";
import { decide } from "../src/main.ts";
import { parseConfig, ConfigError } from "../src/config.ts";
import { parseArgs } from "../src/cli.ts";

test("existing behaviour: routing and overrides unchanged", () => {
  assert.equal(decide("{}", ["rename", "foo"]).decision.tier, 0);
  assert.equal(decide("{}", ["refactor", "the", "store"]).decision.tier, 3);
  const r = decide('{"margin": 1}', ["--no-smart", "add", "a", "button"]);
  assert.deepEqual([r.config.margin, r.config.smart, r.decision.tier], [1, false, 1]);
  assert.throws(() => parseConfig('{"margin": -1}'), ConfigError);
});

test("maxTier defaults to 3", () => {
  assert.equal(parseConfig("{}").maxTier, 3);
  assert.equal(decide("{}", ["hi"]).config.maxTier, 3);
});

test("config maxTier caps the pick and says so", () => {
  const r = decide('{"maxTier": 1}', ["refactor", "the", "store"]);
  assert.equal(r.decision.tier, 1);
  assert.match(r.decision.reason, /; capped at Sonnet$/);
});

test("a pick at or under the cap is untouched", () => {
  const r = decide('{"maxTier": 1}', ["rename", "foo"]);
  assert.equal(r.decision.tier, 0);
  assert.doesNotMatch(r.decision.reason, /capped/);
});

test("--max-tier overrides the config", () => {
  assert.equal(decide('{"maxTier": 3}', ["--max-tier", "0", "add", "a", "button"]).decision.tier, 0);
  const up = decide('{"maxTier": 0}', ["--max-tier", "3", "refactor", "it"]);
  assert.equal(up.decision.tier, 3);
  assert.equal(up.config.maxTier, 3);
  assert.equal(parseArgs(["--max-tier", "2", "x"]).message, "x");
});

test("security floor beats the cap", () => {
  const r = decide('{"maxTier": 0}', ["rotate", "the", "auth", "token"]);
  assert.equal(r.decision.tier, 2);
});

test("bad values are errors from both places", () => {
  for (const bad of ['{"maxTier": 4}', '{"maxTier": -1}', '{"maxTier": 1.5}', '{"maxTier": "2"}']) assert.throws(() => parseConfig(bad), ConfigError, bad);
  for (const bad of [["--max-tier", "4"], ["--max-tier", "x"], ["--max-tier"], ["--max-tier", "1.5"]]) assert.throws(() => parseArgs(bad), ConfigError, bad.join(" "));
});
