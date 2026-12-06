import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { cloneArgs } from "../src/clone.ts";
import { fetchArgs } from "../src/fetch.ts";
import { pushArgs } from "../src/push.ts";

const src = join(dirname(fileURLToPath(import.meta.url)), "..", "src");
const helper = "credential.helper=!f() { echo username=x-access-token; echo password=$GH_TOKEN; }; f";
const H = { hosted: true, tokenEnv: "GH_TOKEN" };
const L = { hosted: false, tokenEnv: "GH_TOKEN" };
const hostedPrefix = ["nice", "-n", "19", "git", "-c", "credential.helper=", "-c", helper, "-c", "pack.threads=1"];
const localPrefix = ["git", "-c", "credential.helper=", "-c", helper];

test("commands unchanged", () => {
  assert.deepEqual(cloneArgs("u", "d", H), [...hostedPrefix, "clone", "--depth", "1", "--no-tags", "u", "d"]);
  assert.deepEqual(cloneArgs("u", "d", L), [...localPrefix, "clone", "u", "d"]);
  assert.deepEqual(fetchArgs("main", H), [...hostedPrefix, "fetch", "origin", "main", "--depth", "1"]);
  assert.deepEqual(fetchArgs("main", L), [...localPrefix, "fetch", "origin", "main"]);
  assert.deepEqual(pushArgs("cw/x", H), [...hostedPrefix, "push", "-u", "origin", "cw/x"]);
  assert.deepEqual(pushArgs("cw/x", L), [...localPrefix, "push", "-u", "origin", "cw/x"]);
});

test("credential helper lives in one place: src/git-common.ts", () => {
  assert.ok(existsSync(join(src, "git-common.ts")), "src/git-common.ts missing");
  const hits = readdirSync(src).filter((f) => f.endsWith(".ts") && readFileSync(join(src, f), "utf8").includes("x-access-token"));
  assert.deepEqual(hits, ["git-common.ts"]);
  for (const f of ["clone.ts", "fetch.ts", "push.ts"]) {
    assert.match(readFileSync(join(src, f), "utf8"), /git-common/, `${f} does not use git-common`);
  }
});
