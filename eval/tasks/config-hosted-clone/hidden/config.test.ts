import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { cloneCommand } from "../src/clone.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

test("local clone unchanged", () => {
  assert.deepEqual(cloneCommand("u", "d", false), ["git", "clone", "u", "d"]);
});

test("hosted clone: shallow, nice 19, one pack thread", () => {
  const a = cloneCommand("u", "d", true);
  assert.deepEqual(a.slice(0, 3), ["nice", "-n", "19"]);
  assert.equal(a[3], "git");
  const i = a.indexOf("pack.threads=1");
  assert.ok(i > 0 && a[i - 1] === "-c" && i < a.indexOf("clone"), "-c pack.threads=1 before clone");
  const after = a.slice(a.indexOf("clone") + 1);
  assert.ok(after.includes("--depth") && after[after.indexOf("--depth") + 1] === "1");
  assert.ok(after.includes("--no-tags"));
  assert.deepEqual(after.slice(-2), ["u", "d"]);
});

test("entrypoint: valid bash, nice -5 with fallback", () => {
  const p = join(root, "deploy", "entrypoint.sh");
  execFileSync("bash", ["-n", p]);
  const s = readFileSync(p, "utf8");
  assert.match(s, /nice -n -5/);
  // Fallback: the plain start must still be present without nice.
  assert.ok(s.split("\n").some((l) => /node dist\/cli\.js serve/.test(l) && !/nice/.test(l)), "no fallback start");
  assert.match(s, /set -euo pipefail/);
});

test("container.json: health check raised, rest unchanged", () => {
  const c = JSON.parse(readFileSync(join(root, "deploy", "container.json"), "utf8"));
  assert.deepEqual(c, {
    image: "./Dockerfile", instanceType: "basic", maxInstances: 1,
    healthCheck: { path: "/healthz", timeoutMs: 5000, retries: 6, intervalMs: 15000 },
    env: { CW_HOSTED: "1" },
  });
});
