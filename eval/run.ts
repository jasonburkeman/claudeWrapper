// Model eval: does each model keep up with the dev work Bart does in Claude Code?
//
//   npm run eval -- --dry-run                  plan + cost estimate, spends nothing
//   npm run eval -- --self-test                check every task is valid (fails as given, passes with the reference fix)
//   npm run eval -- --max-usd 5                real run, stops before the estimate would cross $5
//   npm run eval -- --models haiku,sonnet --tasks security --reps 2
//   npm run eval -- --other featured           also run OpenRouter models (chat only, no tools)
//
// Each run copies a task's fixture repo into a scratch folder (git-initialised), lets the model
// work there, then copies in hidden tests it never saw and runs them. Scores: hidden tests pass,
// diff size, cost. Results go to eval/results/<time>.json; `npm run eval:routes` turns them into
// Auto's routing table (src/eval-routing.ts).

import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { createRequire } from "node:module";
import { classify } from "../src/classify.js";
import { MODELS, parseTier, type Effort, type Tier } from "../src/models.js";
import {
  CHAT_FORMAT, contestantName, estimateUSD, parseFileBlocks, safeBash, scoreReview,
  type Contestant, type RouteType, type RunResult, type TaskSpec,
} from "./lib.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const TASKS_DIR = join(HERE, "tasks");
const TSX_CLI = createRequire(import.meta.url).resolve("tsx/cli");
const HIDDEN = "__eval_hidden__";

/** Effort the rubric gives each route type (docs/routing-rubric.md §2). Auto sends the same. */
const RUBRIC_EFFORT: Record<RouteType, Effort> = {
  simple: "low", ordinary: "medium", refactor: "high", "hard-debug": "xhigh",
  security: "high", schema: "high", architecture: "high", "long-run": "high",
};

// ------------------------------------------------------------------ tasks

export function loadTasks(filter?: string): (TaskSpec & { dir: string })[] {
  const ids = readdirSync(TASKS_DIR).filter((d) => existsSync(join(TASKS_DIR, d, "task.json"))).sort();
  const words = filter ? filter.split(",").map((s) => s.trim().toLowerCase()) : null;
  return ids
    .map((id) => ({ ...(JSON.parse(readFileSync(join(TASKS_DIR, id, "task.json"), "utf8")) as TaskSpec), dir: join(TASKS_DIR, id) }))
    .filter((t) => !words || words.some((w) => t.id.includes(w) || t.routeType === w || t.kind.toLowerCase().includes(w)));
}

/** Copy a task's repo into a fresh git checkout under `parent`. */
function scratch(task: TaskSpec & { dir: string }, parent: string, name: string): string {
  const dir = join(parent, name);
  cpSync(join(task.dir, "repo"), dir, { recursive: true });
  // Tests run with the wrapper's own tsx, so the scratch copy needs no node_modules.
  const pkg = { name: "eval-task", private: true, type: "module", scripts: { test: `node "${TSX_CLI.replace(/\\/g, "/")}" --test "test/**/*.test.ts"` } };
  if (!existsSync(join(dir, "package.json"))) writeFileSync(join(dir, "package.json"), JSON.stringify(pkg, null, 2) + "\n");
  const git = (...a: string[]) => execFileSync("git", ["-c", "user.name=eval", "-c", "user.email=eval@localhost", "-c", "core.autocrlf=false", ...a], { cwd: dir, stdio: "pipe" });
  git("init", "-q");
  git("add", "-A");
  git("commit", "-qm", "task start");
  return dir;
}

/** Lines added + removed since the task started, test files left out. Also lists changed paths. */
function diffStat(dir: string): { lines: number; files: string[] } {
  execFileSync("git", ["add", "-A"], { cwd: dir, stdio: "pipe" });
  const out = execFileSync("git", ["diff", "--cached", "--numstat"], { cwd: dir, encoding: "utf8" });
  let lines = 0;
  const files: string[] = [];
  for (const l of out.split("\n").filter(Boolean)) {
    const [a, d, f] = l.split("\t");
    files.push(f!);
    if (/(^|\/)test\/|\.test\.ts$/.test(f!) || f === "package-lock.json") continue;
    lines += (Number(a) || 0) + (Number(d) || 0);
  }
  return { lines, files };
}

/**
 * On Windows, `bash` on PATH is often WSL's launcher, which fails without a distro. Put Git for
 * Windows' bash first so tasks that check shell scripts behave the same as on Linux and macOS.
 */
function withGitBash(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (process.platform !== "win32") return env;
  const r = spawnSync("where", ["git"], { encoding: "utf8" });
  const git = r.stdout?.split(/\r?\n/).find((l) => /git\.exe$/i.test(l));
  if (!git) return env;
  const bin = join(dirname(dirname(git)), "bin");
  if (!existsSync(join(bin, "bash.exe"))) return env;
  const key = Object.keys(env).find((k) => k.toUpperCase() === "PATH") ?? "Path";
  return { ...env, [key]: `${bin};${env[key] ?? ""}` };
}

/** Run node:test files under tsx; returns pass/fail counts from the TAP summary. */
function runTests(dir: string, glob: string): { passed: number; total: number; output: string } {
  const env = withGitBash({ ...process.env });
  delete env.NODE_TEST_CONTEXT; // set when this runs under node --test; it would hijack the child's output
  const r = spawnSync(process.execPath, [TSX_CLI, "--test", "--test-reporter=tap", glob], { cwd: dir, env, encoding: "utf8", timeout: 120_000 });
  const output = (r.stdout ?? "") + (r.stderr ?? "");
  const num = (k: string) => Number(new RegExp(`^# ${k} (\\d+)`, "m").exec(output)?.[1] ?? 0);
  const total = num("tests");
  return { passed: num("pass"), total: total || 1, output };
}

/** Hidden tests: copied in only after the model is done, so it can't see or edit them. */
function scoreTests(task: TaskSpec & { dir: string }, dir: string): { pass: boolean; passed: number; total: number; note: string } {
  cpSync(join(task.dir, "hidden"), join(dir, HIDDEN), { recursive: true });
  const h = runTests(dir, `${HIDDEN}/*.test.ts`);
  let pass = h.passed === h.total;
  let note = pass ? "" : failingNames(h.output);
  if (task.expectsTests) {
    if (!existsSync(join(dir, task.expectsTests))) {
      pass = false;
      note = [note, `didn't add ${task.expectsTests}`].filter(Boolean).join("; ");
    } else {
      const own = runTests(dir, task.expectsTests);
      if (own.passed !== own.total) { pass = false; note = [note, "its own tests fail"].filter(Boolean).join("; "); }
    }
  }
  rmSync(join(dir, HIDDEN), { recursive: true, force: true });
  return { pass, passed: h.passed, total: h.total, note };
}

function failingNames(tap: string): string {
  const names = [...tap.matchAll(/^\s*not ok \d+ - (.+)$/gm)].map((m) => m[1]!).filter((n) => !n.endsWith(".ts"));
  return names.length ? `failed: ${names.slice(0, 3).join(" | ")}` : "tests did not run";
}

// ------------------------------------------------------------------ contestants

interface Answer { text: string; costUSD: number; turns: number; error: string | null }

function chatPrompt(task: TaskSpec, dir: string): string {
  const files = task.chatFiles.map((f) => `FILE: ${f}\n\`\`\`\n${readFileSync(join(dir, f), "utf8")}\`\`\``).join("\n\n");
  const how = task.review ? "Answer in plain text." : CHAT_FORMAT;
  return `${task.prompt}\n\n${how}\n\n${files}`;
}


async function runClaude(task: TaskSpec, dir: string, tier: Tier, mode: "agent" | "chat", effort: Effort, budget: number): Promise<Answer> {
  const { query } = await import("@anthropic-ai/claude-agent-sdk");
  const env = { ...process.env };
  delete env.OPENROUTER_API_KEY;
  const agent = mode === "agent";
  const prompt = agent
    ? `${task.prompt}\n\nYou're in a small repo. \`npm test\` runs the tests in test/. ${task.review ? "" : "Keep the change focused."}`
    : chatPrompt(task, dir);
  const q = query({
    prompt,
    options: {
      cwd: dir,
      model: MODELS[tier].id,
      effort,
      tools: agent ? ["Read", "Edit", "Write", "Glob", "Grep", "Bash"] : [],
      settingSources: [], // no user/project CLAUDE.md or settings: every model gets the same setup
      permissionMode: "default",
      canUseTool: async (name, input) => {
        const p = (input.file_path ?? input.path ?? input.notebook_path) as string | undefined;
        if (p !== undefined) {
          const r = relative(resolve(dir), resolve(dir, p));
          if (r === ".." || r.startsWith(".." + sep) || isAbsolute(r)) return { behavior: "deny", message: "Stay inside the task folder." };
        }
        if (name === "Bash" && !safeBash(String(input.command ?? ""))) {
          return { behavior: "deny", message: "Only single commands are allowed here: npm test, node --test, git diff/status/log and read-only ls/cat/grep inside this folder." };
        }
        return { behavior: "allow", updatedInput: input };
      },
      maxTurns: agent ? 40 : 1,
      maxBudgetUsd: budget,
      env,
    },
  });
  let text = "";
  let costUSD = 0;
  let turns = 0;
  let error: string | null = null;
  try {
    for await (const m of q) {
      if (m.type === "assistant") {
        const t = m.message.content.map((b) => (b.type === "text" ? b.text : "")).join("");
        if (t) text = t;
      }
      if (m.type === "result") {
        costUSD = m.total_cost_usd;
        turns = m.num_turns;
        if (m.subtype === "success") text = m.result || text;
        else error = m.subtype;
      }
    }
  } catch (e) {
    error = (e as Error).message;
  }
  return { text, costUSD, turns, error };
}

async function runOther(task: TaskSpec, dir: string, c: Extract<Contestant, { kind: "other" }>): Promise<Answer> {
  const key = process.env.OPENROUTER_API_KEY;
  if (!key) return { text: "", costUSD: 0, turns: 0, error: "OPENROUTER_API_KEY not set" };
  const res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json", "x-title": "claudeWrapper eval" },
    body: JSON.stringify({ model: c.id, messages: [{ role: "user", content: chatPrompt(task, dir) }], max_tokens: 12_000, usage: { include: true } }),
    signal: AbortSignal.timeout(300_000),
  });
  if (!res.ok) return { text: "", costUSD: 0, turns: 0, error: `OpenRouter ${res.status}: ${(await res.text()).slice(0, 200)}` };
  const data = (await res.json()) as { choices?: { message?: { content?: string } }[]; usage?: { cost?: number; prompt_tokens?: number; completion_tokens?: number } };
  const u = data.usage ?? {};
  const costUSD = u.cost ?? (((u.prompt_tokens ?? 0) * (c.inPerM ?? 0) + (u.completion_tokens ?? 0) * (c.outPerM ?? 0)) / 1e6);
  return { text: data.choices?.[0]?.message?.content ?? "", costUSD, turns: 1, error: null };
}

/** OpenRouter's public model list (no key needed). `featured` = newest model per main provider. */
async function resolveOthers(spec: string): Promise<Extract<Contestant, { kind: "other" }>[]> {
  type M = { id: string; created?: number; pricing?: { prompt?: string; completion?: string }; architecture?: { output_modalities?: string[] } };
  let list: M[] = [];
  try {
    const r = await fetch("https://openrouter.ai/api/v1/models", { signal: AbortSignal.timeout(20_000) });
    list = ((await r.json()) as { data: M[] }).data;
  } catch {
    console.warn("Couldn't load OpenRouter's model list; prices unknown.");
  }
  const price = (m?: M) => ({
    inPerM: m?.pricing?.prompt ? Number(m.pricing.prompt) * 1e6 : null,
    outPerM: m?.pricing?.completion ? Number(m.pricing.completion) * 1e6 : null,
  });
  let ids = spec.split(",").map((s) => s.trim()).filter(Boolean);
  if (ids.includes("featured")) {
    const prefixes = ["openai/", "google/", "x-ai/", "deepseek/", "meta-llama/", "mistralai/", "qwen/", "moonshotai/"];
    const picks = prefixes.map((p) => list
      .filter((m) => m.id.startsWith(p) && !m.id.endsWith(":free") && Number(m.pricing?.prompt ?? -1) > 0 && (m.architecture?.output_modalities ?? ["text"]).includes("text"))
      .sort((a, b) => (b.created ?? 0) - (a.created ?? 0))[0]?.id).filter((x): x is string => !!x);
    ids = [...ids.filter((i) => i !== "featured"), ...picks];
  }
  return ids.map((id) => ({ kind: "other" as const, id, ...price(list.find((m) => m.id === id)) }));
}

// ------------------------------------------------------------------ main

async function main(): Promise<void> {
  const { values: a } = parseArgs({
    options: {
      "dry-run": { type: "boolean", default: false },
      "self-test": { type: "boolean", default: false },
      models: { type: "string", default: "haiku,sonnet,opus,fable" },
      other: { type: "string", default: "" },
      "claude-chat": { type: "boolean", default: false },
      tasks: { type: "string" },
      reps: { type: "string", default: "1" },
      effort: { type: "string", default: "auto" },
      "max-usd": { type: "string", default: "2" },
      "per-run-usd": { type: "string", default: "2" },
      keep: { type: "boolean", default: false },
      out: { type: "string", default: join(HERE, "results") },
    },
  });
  const tasks = loadTasks(a.tasks);
  if (tasks.length === 0) throw new Error(`no tasks match ${a.tasks}`);

  if (a["self-test"]) return selfTest(tasks);

  const tiers = a.models.split(",").filter(Boolean).map((m) => {
    const t = parseTier(m.trim());
    if (t === undefined) throw new Error(`unknown model ${m}`);
    return t;
  });
  const contestants: Contestant[] = [
    ...tiers.map((tier) => ({ kind: "claude" as const, tier, mode: "agent" as const })),
    ...(a["claude-chat"] ? tiers.map((tier) => ({ kind: "claude" as const, tier, mode: "chat" as const })) : []),
    ...(a.other ? await resolveOthers(a.other) : []),
  ];
  const reps = Math.max(1, Number(a.reps));
  const cap = Number(a["max-usd"]);
  const effortFor = (t: TaskSpec): Effort => (a.effort === "auto" ? RUBRIC_EFFORT[t.routeType] : (a.effort as Effort));

  // Plan + estimate
  const plan = tasks.flatMap((t) => contestants.flatMap((c) => Array.from({ length: reps }, (_, rep) => ({ t, c, rep, est: estimateUSD(c, effortFor(t)) }))));
  const estTotal = plan.reduce((s, p) => s + p.est, 0);
  console.log(`\n${tasks.length} tasks × ${contestants.length} models × ${reps} rep(s) = ${plan.length} runs`);
  console.log("\nTask                       Type        Effort  Auto today");
  for (const t of tasks) {
    const c = classify(t.prompt);
    console.log(`${t.id.padEnd(26)} ${t.routeType.padEnd(11)} ${effortFor(t).padEnd(7)} ${MODELS[c.tier].label} (${c.taskType})`);
  }
  console.log("\nEstimated cost per model (all tasks, all reps):");
  for (const c of contestants) {
    const s = plan.filter((p) => p.c === c).reduce((x, p) => x + p.est, 0);
    console.log(`  ${contestantName(c).padEnd(34)} $${s.toFixed(2)}${c.kind === "other" ? "  (chat only: gets the files pasted in, can't run tests)" : ""}`);
  }
  console.log(`  ${"Total".padEnd(34)} $${estTotal.toFixed(2)}   cap: $${cap.toFixed(2)}`);
  if (contestants.some((c) => c.kind === "other") && !process.env.OPENROUTER_API_KEY) console.log("  Note: OPENROUTER_API_KEY isn't set; OpenRouter runs will be skipped.");
  if (a["dry-run"]) {
    console.log("\nDry run: nothing was sent to any model.");
    return;
  }

  // Real run
  const root = mkdtempSync(join(tmpdir(), "cw-eval-"));
  const results: RunResult[] = [];
  let spent = 0;
  const perRun = Number(a["per-run-usd"]);
  for (const { t, c, rep, est } of plan) {
    const effort = effortFor(t);
    const name = `${t.id}--${contestantName(c).replace(/[^a-z0-9.]+/gi, "-")}--${rep}`;
    const base: Omit<RunResult, "pass" | "note" | "testsPassed" | "testsTotal" | "diffLines" | "costUSD" | "seconds" | "turns" | "skipped"> = {
      task: t.id, routeType: t.routeType, contestant: contestantName(c),
      tier: c.kind === "claude" ? c.tier : null, mode: c.kind === "claude" ? c.mode : "chat", effort, rep,
    };
    if (spent + est > cap) {
      results.push({ ...base, pass: false, note: `skipped: cap $${cap} (spent $${spent.toFixed(2)}, next ~$${est.toFixed(2)})`, testsPassed: 0, testsTotal: 0, diffLines: 0, costUSD: 0, seconds: 0, turns: 0, skipped: true });
      continue;
    }
    const dir = scratch(t, root, name);
    const t0 = Date.now();
    process.stdout.write(`${name} … `);
    const ans = c.kind === "claude"
      ? await runClaude(t, dir, c.tier, c.mode, effort, Math.min(perRun, cap - spent))
      : await runOther(t, dir, c);
    spent += ans.costUSD;
    if (!t.review && (c.kind === "other" || c.mode === "chat")) {
      for (const f of parseFileBlocks(ans.text, dir)) { mkdirSync(dirname(f.path), { recursive: true }); writeFileSync(f.path, f.content); }
    }
    let r: RunResult;
    if (ans.error && !ans.text) {
      r = { ...base, pass: false, note: ans.error, testsPassed: 0, testsTotal: 0, diffLines: diffStat(dir).lines, costUSD: ans.costUSD, seconds: (Date.now() - t0) / 1000, turns: ans.turns, skipped: ans.error === "OPENROUTER_API_KEY not set" };
    } else if (t.review) {
      const s = scoreReview(ans.text, t.review.issues);
      const d = diffStat(dir);
      const pass = s.found.length >= t.review.passIfFound && d.files.length === 0;
      r = { ...base, pass, note: [s.missed.length ? `missed: ${s.missed.join(", ")}` : "", d.files.length ? "changed files" : "", ans.error ?? ""].filter(Boolean).join("; "), testsPassed: s.found.length, testsTotal: t.review.issues.length, diffLines: d.lines, costUSD: ans.costUSD, seconds: (Date.now() - t0) / 1000, turns: ans.turns, skipped: false };
      writeFileSync(join(dir, "REVIEW_ANSWER.md"), ans.text);
    } else {
      const d = diffStat(dir);
      const s = scoreTests(t, dir);
      r = { ...base, pass: s.pass, note: [s.note, ans.error ?? ""].filter(Boolean).join("; "), testsPassed: s.passed, testsTotal: s.total, diffLines: d.lines, costUSD: ans.costUSD, seconds: (Date.now() - t0) / 1000, turns: ans.turns, skipped: false };
    }
    results.push(r);
    console.log(`${r.pass ? "PASS" : "FAIL"} ${r.testsPassed}/${r.testsTotal} · ${r.diffLines} lines · $${r.costUSD.toFixed(3)} · ${r.seconds.toFixed(0)}s${r.note ? " · " + r.note : ""}`);
    if (!a.keep) rmSync(dir, { recursive: true, force: true });
  }

  mkdirSync(a.out, { recursive: true });
  const file = join(a.out, `${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  writeFileSync(file, JSON.stringify({ ranAt: new Date().toISOString(), args: a, estimateUSD: estTotal, spentUSD: spent, results }, null, 2) + "\n");
  console.log(`\nSpent $${spent.toFixed(2)} (cap $${cap}). Results: ${file}${a.keep ? `\nScratch folders kept in ${root}` : ""}`);
  if (!a.keep) rmSync(root, { recursive: true, force: true });
}

/** Every task must fail as given and pass with its reference solution, or it measures nothing. */
function selfTest(tasks: (TaskSpec & { dir: string })[]): void {
  const root = mkdtempSync(join(tmpdir(), "cw-eval-self-"));
  let bad = 0;
  for (const t of tasks) {
    if (t.review) {
      const ref = readFileSync(join(t.dir, "solution", "answer.md"), "utf8");
      const good = scoreReview(ref, t.review.issues).found.length >= t.review.passIfFound;
      const empty = scoreReview("Looks good to me.", t.review.issues).found.length >= t.review.passIfFound;
      const ok = good && !empty;
      if (!ok) bad++;
      console.log(`${ok ? "ok  " : "BAD "} ${t.id}: reference answer ${good ? "passes" : "FAILS"}, empty answer ${empty ? "PASSES" : "fails"}`);
      continue;
    }
    const before = scoreTests(t, scratch(t, root, `${t.id}-before`));
    const after = scratch(t, root, `${t.id}-after`);
    cpSync(join(t.dir, "solution"), after, { recursive: true });
    const fixed = scoreTests(t, after);
    const ok = !before.pass && fixed.pass;
    if (!ok) bad++;
    console.log(`${ok ? "ok  " : "BAD "} ${t.id}: as given ${before.passed}/${before.total}, with reference fix ${fixed.passed}/${fixed.total}${fixed.note ? " (" + fixed.note + ")" : ""}`);
  }
  rmSync(root, { recursive: true, force: true });
  if (bad) { console.error(`\n${bad} task(s) are not valid.`); process.exitCode = 1; }
  else console.log(`\nAll ${tasks.length} tasks valid.`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e); process.exitCode = 1; });
}
