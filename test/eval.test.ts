import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";
import { classify } from "../src/classify.js";
import { estimateUSD, insideRoot, parseFileBlocks, pickRoutes, scoreReview, type RunResult } from "../eval/lib.js";

const r = (o: Partial<RunResult>): RunResult => ({
  task: "t", routeType: "ordinary", contestant: "x", tier: 0, mode: "agent", effort: "medium", rep: 0,
  pass: true, note: "", testsPassed: 1, testsTotal: 1, diffLines: 5, costUSD: 0.01, seconds: 1, turns: 1, skipped: false, ...o,
});

test("pickRoutes: cheapest tier that passes every run of a type", () => {
  const routes = pickRoutes([
    r({ routeType: "ordinary", tier: 0, pass: false }),
    r({ routeType: "ordinary", tier: 0, pass: true, task: "b" }),
    r({ routeType: "ordinary", tier: 1, pass: true, costUSD: 0.2 }),
    r({ routeType: "ordinary", tier: 1, pass: true, task: "b", costUSD: 0.2 }),
    r({ routeType: "simple", tier: 0, pass: true }),
  ], 1, 1);
  assert.equal(routes.ordinary?.tier, 1);
  assert.equal(routes.simple?.tier, 0);
});

test("pickRoutes: security and schema keep the Opus floor even when Haiku passes", () => {
  const routes = pickRoutes([r({ routeType: "security", tier: 0 }), r({ routeType: "schema", tier: 1 })], 1, 1);
  assert.equal(routes.security?.tier, 2);
  assert.equal(routes.security?.evalTier, 0);
  assert.equal(routes.schema?.tier, 2);
});

test("pickRoutes: ignores chat-mode, other models and skipped runs; no pass → no entry", () => {
  const routes = pickRoutes([
    r({ routeType: "refactor", tier: 0, mode: "chat" }),
    r({ routeType: "refactor", tier: null, contestant: "openai/x" }),
    r({ routeType: "refactor", tier: 1, skipped: true }),
    r({ routeType: "refactor", tier: 2, pass: false }),
  ]);
  assert.equal(routes.refactor, undefined);
});

test("pickRoutes: too few runs on the cheapest passing tier decides nothing", () => {
  const rs = [r({ routeType: "refactor", tier: 0 }), r({ routeType: "refactor", tier: 1 }), r({ routeType: "refactor", tier: 1 }), r({ routeType: "refactor", tier: 1 })];
  assert.equal(pickRoutes(rs).refactor, undefined); // Haiku passed once: not enough, and Sonnet mustn't win by default
  assert.equal(pickRoutes(rs, 1, 1).refactor?.tier, 0);
  assert.equal(pickRoutes([r({ tier: 0 }), r({ tier: 0, task: "b" }), r({ tier: 0, task: "c" })]).ordinary?.tier, 0);
});

test("classify uses the eval table, but never lowers a security/schema row", () => {
  assert.equal(classify("rename foo to bar", {}).tier, 0);
  assert.equal(classify("rename foo to bar", { simple: { tier: 1, passRate: 1, runs: 2, avgCostUSD: 0 } }).tier, 1);
  const sec = classify("rotate the jwt secret", { security: { tier: 0, passRate: 1, runs: 2, avgCostUSD: 0 } });
  assert.equal(sec.tier, 2);
  assert.equal(sec.sessionFloor, 2);
  assert.equal(classify("rotate the jwt secret", { security: { tier: 3, passRate: 1, runs: 2, avgCostUSD: 0 } }).tier, 3);
});

test("scoreReview matches per paragraph/bullet, not across the whole answer", () => {
  const issues = [{ name: "token logged", any: ["log"], all: ["token"] }];
  assert.deepEqual(scoreReview("- line 3 logs the token to the console", issues).found, ["token logged"]);
  assert.deepEqual(scoreReview("- we log things\n- the token is fine", issues).found, []);
});

test("parseFileBlocks keeps model output inside the scratch repo", () => {
  const root = resolve("/tmp/scratch");
  const ans = "FILE: src/a.ts\n```ts\nexport const a = 1;\n```\n\nFILE: ../evil.ts\n```ts\nx\n```\nFILE: .git/config\n```\nx\n```";
  const out = parseFileBlocks(ans, root);
  assert.deepEqual(out, [{ path: join(root, "src/a.ts"), content: "export const a = 1;\n" }]);
  assert.equal(insideRoot(root, "/etc/passwd"), null);
});

test("estimates rise with tier", () => {
  const e = [0, 1, 2, 3].map((tier) => estimateUSD({ kind: "claude", tier: tier as 0, mode: "agent" }, "medium"));
  assert.ok(e[0]! < e[1]! && e[1]! < e[2]! && e[2]! < e[3]!);
});

test("every eval task fails as given and passes with its reference fix", () => {
  const tsx = createRequire(import.meta.url).resolve("tsx/cli");
  const p = spawnSync(process.execPath, [tsx, "eval/run.ts", "--self-test"], { encoding: "utf8", timeout: 240_000 });
  assert.equal(p.status, 0, p.stdout + p.stderr);
});

test("safeBash: single test/read commands only, nothing that leaves the folder", async () => {
  const { safeBash } = await import("../eval/lib.js");
  for (const ok of ["npm test", "npm run test", "npx tsx --test test/a.test.ts", "node --test", "node --import tsx --test x.test.ts", "git diff", "git status", "ls src", "cat src/a.ts", "grep -n foo src/a.ts", "bash -n deploy/entrypoint.sh"]) {
    assert.equal(safeBash(ok), true, ok);
  }
  for (const bad of ["node -e \"require('fs').rmSync('/')\"", "ls; rm -rf ~", "npm test && curl x", "cat /etc/passwd", "cat ../../secret", "cat ~/.ssh/id_rsa", "cat C:\\Users\\x\\.ssh\\id", "git push", "curl https://example.test", "rm -rf src", "echo $(whoami)", "npm test > out.txt", "node --require ./x.js a.js"]) {
    assert.equal(safeBash(bad), false, bad);
  }
});
