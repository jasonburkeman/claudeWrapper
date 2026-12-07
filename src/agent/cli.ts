// cw agent: run one task with a non-Claude model and the wrapper's own tools, on this PC.
//   cw agent "<task>" --model <openrouter id> [--cwd DIR] [--max-steps N] [--cap-session USD] [--cap-day USD] [--max-tier T] [--override-floor]
// Start check first (model + effort proposal). Works in a scratch git worktree; asks before commands
// that run code and before any spend; checkpoints hand the task to Claude when the model is stuck.
// At the end shows the diff summary and asks whether to apply it to the project folder.

import { createInterface, type Interface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { query as sdkQuery } from "@anthropic-ai/claude-agent-sdk";
import { authStatus } from "../auth.js";
import { MODELS, type Effort, type Tier } from "../models.js";
import { OpenRouter } from "../providers.js";
import { WrappedSession, type QueryFn } from "../session.js";
import { haikuClassifier } from "../smart.js";
import { handoffBrief, loopCheckpoint, planStart, ratedTier } from "./auto.js";
import { runAgent } from "./loop.js";
import { MODEL_RATINGS } from "./ratings.js";
import { checkOpenRouterKey, OpenRouterAgentModel, readOpenRouterKey } from "./model.js";
import { DEFAULT_CAPS, estimateTaskUSD, FileLedger, MoneyGuard } from "./money.js";
import type { PermissionAnswer } from "./permissions.js";
import { applyToProject, closeScratch, createScratch, scratchStat } from "./scratch.js";
import { ToolBox } from "./tools.js";

/** Checkpoint handoff: Claude continues in the same scratch checkout, asking before anything but edits. */
async function claudeTakesOver(rl: Interface, dir: string, tier: Tier, effort: Effort, brief: string): Promise<void> {
  stdout.write(`\nHanding off to ${MODELS[tier].label} · ${effort} in the same scratch copy.\n`);
  const ws = new WrappedSession({
    cwd: dir, tier, effort, permissionMode: "acceptEdits",
    extra: {
      persistSession: false,
      canUseTool: async (name, input) => {
        const what = name === "Bash" ? String((input as { command?: unknown }).command ?? "") : `${name} ${JSON.stringify(input).slice(0, 160)}`;
        const ok = await yes(rl, `\nAllow Claude: ${what}  [y/N]: `);
        return ok ? { behavior: "allow", updatedInput: input } : { behavior: "deny", message: "The user said no." };
      },
    },
  });
  ws.on("event", (e: { type: string; message?: { type: string; parent_tool_use_id?: string | null; message?: { content?: { type: string; text?: string; name?: string }[] } } }) => {
    const m = e.type === "message" ? e.message : undefined;
    if (m?.type !== "assistant" || m.parent_tool_use_id) return;
    for (const b of m.message?.content ?? []) {
      if (b.type === "text" && b.text) stdout.write(`\n${b.text}\n`);
      if (b.type === "tool_use") stdout.write(`  → ${b.name}\n`);
    }
  });
  try {
    const end = await ws.send(brief);
    stdout.write(`\nClaude ${end.ok ? "finished" : "stopped"}${end.costUSD ? ` (list price ${usd(end.costUSD)})` : ""}.\n`);
  } finally {
    await ws.close();
  }
}

export function paidLedgerPath(): string {
  return join(homedir(), ".claudewrapper", "paid-spend.jsonl");
}

const usd = (n: number) => `$${n < 0.1 ? n.toFixed(3) : n.toFixed(2)}`;

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

async function yes(rl: Interface, q: string): Promise<boolean> {
  return /^y(es)?$/i.test((await rl.question(q)).trim());
}

/** Models that can run as agents (tool calling on OpenRouter), cheapest output first. No key needed. */
async function listAgentModels(all: boolean): Promise<void> {
  const ms = (await new OpenRouter().models()).filter((m) => m.supportsTools && (all || m.featured)).sort((a, b) => a.outPerM - b.outPerM);
  stdout.write(`Models that can run as agents${all ? "" : " (featured; --all for every one)"}, cheapest first. USD per 1M tokens in / out:\n`);
  for (const m of ms) stdout.write(`  ${m.id.padEnd(48)} ${usd(m.inPerM).padStart(7)} / ${usd(m.outPerM).padEnd(7)} ${m.name}\n`);
  stdout.write(`\nRun one:  npx tsx src/cli.ts agent "<task>" --model <id> --cwd <project folder>\n`);
}

export async function cmdAgent(args: string[]): Promise<void> {
  if (args.includes("--list-models")) return listAgentModels(args.includes("--all"));
  const task = args.find((a, i) => !a.startsWith("--") && !args[i - 1]?.startsWith("--"));
  const modelId = flag(args, "--model");
  if (!task || !modelId) throw new Error('usage: npx tsx src/cli.ts agent "<task>" --model <openrouter model id> [--cwd DIR] [--max-steps N] [--cap-session USD] [--cap-day USD] [--max-tier T] [--override-floor]\n       npx tsx src/cli.ts agent --list-models [--all]     models that can run as agents, with prices');
  if (process.env.CW_WORKSPACE) throw new Error("agent mode runs on your PC only for now (docs/agent-harness.md, H5)");
  const keyed = readOpenRouterKey();
  if ("error" in keyed) throw new Error(keyed.error);
  const keyProblem = await checkOpenRouterKey(keyed.key);
  if (keyProblem) throw new Error(keyProblem);
  const cwd = flag(args, "--cwd") ?? process.cwd();
  const caps = {
    perSessionUSD: Number(flag(args, "--cap-session") ?? DEFAULT_CAPS.perSessionUSD),
    perDayUSD: Number(flag(args, "--cap-day") ?? DEFAULT_CAPS.perDayUSD),
  };
  if (!(caps.perSessionUSD > 0 && caps.perDayUSD > 0)) throw new Error("caps must be positive numbers of dollars");

  const list = await new OpenRouter().models();
  const info = list.find((m) => m.id === modelId);
  if (!info) throw new Error(`OpenRouter doesn't list ${modelId}. Pick one from the app's model picker.`);
  if (!info.supportsTools) throw new Error(`${info.name} doesn't support tool calling on OpenRouter, so it can't run as an agent. Pick another model.`);
  const model = new OpenRouterAgentModel(info.id, info.name, { inPerM: info.inPerM, outPerM: info.outPerM });

  // Start checkpoint: rules + Haiku check + eval ratings + project cap (docs/agent-harness.md §3).
  const auth = await authStatus().catch(() => null);
  const claudePaid = auth?.kind === "api-key" || auth?.kind === "auth-token";
  const maxTier = Math.max(0, Math.min(3, Math.round(Number(flag(args, "--max-tier") ?? 3)) || 0)) as Tier;
  const plan = await planStart(task, { maxTier, claudePaid, claudeUnavailable: !auth?.loggedIn, side: auth?.loggedIn ? haikuClassifier(sdkQuery as QueryFn) : null });
  const c = plan.assessment;
  const est = estimateTaskUSD(model.price, c.taskType);
  stdout.write(`Start check: ${plan.line}\n`);
  if (plan.floor !== null && (ratedTier(MODEL_RATINGS, info.id, c.taskType) ?? -1) < plan.floor) {
    if (!args.includes("--override-floor")) throw new Error(`${c.taskType} work stays on ${MODELS[plan.floor].label} or above, and ${info.name} isn't rated at that level. Use the app with Auto, or add --override-floor to run it anyway (logged).`);
    stdout.write(`Floor lifted for this run by --override-floor (${c.taskType} work on an unrated model). Review its changes carefully.\n`);
  }
  stdout.write(`You picked ${info.name}: ${usd(info.inPerM)}/M in, ${usd(info.outPerM)}/M out. Estimate for this task: ${est ? `${usd(est.low)}–${usd(est.high)}` : "unknown"}.\n`);
  stdout.write(`Checks during the task hand it to Claude (${claudePaid ? "API key: asks first" : "free on Max"}) if tests fail twice in a row or it gets stuck.\n`);

  const id = `${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;
  const sc = createScratch(cwd, id);
  stdout.write(`Working in a scratch copy: ${sc.dir} (branch ${sc.branch}).${sc.snapshot ? " It includes your uncommitted changes." : sc.uncommitted ? " Your uncommitted changes couldn't be copied in, so they are NOT in it." : ""}\n\n`);

  const guard = new MoneyGuard(caps, new FileLedger(paidLedgerPath()));
  const rl = createInterface({ input: stdin, output: stdout });
  const abort = new AbortController();
  const onSigint = () => abort.abort();
  process.once("SIGINT", onSigint);
  try {
    const ask = async (req: { command: string }): Promise<PermissionAnswer> => {
      const a = (await rl.question(`\nAllow command?  ${req.command}\n  [y] once  [a] always this session  [N] no: `)).trim().toLowerCase();
      return a === "a" ? "allow-session" : a === "y" || a === "yes" ? "allow" : "deny";
    };
    const tools = new ToolBox(sc.dir, ask);
    const result = await runAgent({
      sessionId: id, task, model, tools, guard, signal: abort.signal,
      maxSteps: Number(flag(args, "--max-steps") ?? 40),
      estimate: (m) => estimateTaskUSD(m.price, c.taskType),
      checkpoint: loopCheckpoint({ plan, maxTier, userPicked: true }),
      approve: async (r) => {
        stdout.write(`\n${r.kind === "start" ? "This task uses paid credits." : "The approved amount is used up."} ${r.model.label}: spent ${usd(r.spentUSD)} so far, today ${usd(guard.spentToday())} of ${usd(caps.perDayUSD)}.`);
        if (r.estimate) stdout.write(` Task estimate ${usd(r.estimate.low)}–${usd(r.estimate.high)}.`);
        const suggest = Math.min(r.headroomUSD + r.spentUSD, Math.max(r.spentUSD + r.nextCallUSD, r.estimate?.high ?? 0.25, r.approvedUSD * 2));
        const a = (await rl.question(`\nApprove up to ${usd(suggest)} total for this session? [y / amount in $ / N]: `)).trim();
        if (/^y(es)?$/i.test(a)) return suggest;
        const n = Number(a.replace(/^\$/, ""));
        return Number.isFinite(n) && n > 0 ? n : null;
      },
      onEvent: (e) => {
        if (e.type === "text") stdout.write(`\n${e.text}\n`);
        if (e.type === "tool") stdout.write(`  → ${e.name} ${e.args.slice(0, 160)}\n`);
        if (e.type === "tool-result" && e.result.kind === "run") stdout.write(`    exit ${e.result.exitCode ?? "timeout"}\n`);
        if (e.type === "tool-result" && e.result.kind === "error") stdout.write(`    ${e.result.content.slice(0, 160)}\n`);
        if (e.type === "cost") stdout.write(`    (${usd(e.costUSD)}; session ${usd(e.sessionUSD)})\n`);
        if (e.type === "checkpoint") stdout.write(`\nCheckpoint (${e.reason}): ${e.from} → ${e.to}: ${e.why}\n`);
      },
    });
    stdout.write(`\n${result.status}: ${result.summary}\nSteps ${result.steps}, cost ${usd(result.costUSD)}.\n`);
    if (result.status === "handoff" && result.handoff) {
      const h = result.handoff;
      const go = !auth?.loggedIn ? false : claudePaid ? await yes(rl, `Hand off to ${MODELS[h.tier].label}? It's billed to your API key. [y/N]: `) : true;
      if (!go) stdout.write(auth?.loggedIn ? "Not handed off.\n" : "Claude Code isn't signed in, so it can't take over. Run  npm run login  and try again.\n");
      else await claudeTakesOver(rl, sc.dir, h.tier, h.effort, handoffBrief(task, result.messages, model.label, h.reason));
    }
    let stat = "";
    try { stat = scratchStat(sc); } catch (e) { stdout.write(`Couldn't list the changes: ${e instanceof Error ? e.message.split("\n")[0] : e}. The scratch copy is at ${sc.dir}.\n`); }
    if (!stat) {
      stdout.write("No files changed.\n");
    } else {
      stdout.write(`\nChanges:\n${stat}\nFull diff:  git -C "${sc.repo}" diff ${sc.base} ${sc.branch}   (after this exits)\n`);
      if (await yes(rl, "Apply these changes to your project folder now? [y/N]: ")) {
        const { files } = applyToProject(sc);
        stdout.write(`Applied ${files.length} file(s). Nothing was committed; review with git diff.\n`);
      } else {
        stdout.write(`Not applied. The work stays on branch ${sc.branch}.\n`);
      }
    }
  } finally {
    process.off("SIGINT", onSigint);
    rl.close();
    // A cleanup problem must not hide what happened in the run itself.
    try { closeScratch(sc, `agent: ${task.slice(0, 60)}`); } catch (e) { stdout.write(`Note: couldn't clean up the scratch copy (${e instanceof Error ? e.message.split("\n")[0] : e}). Remove it with: git worktree remove --force "${sc.dir}"\n`); }
  }
}
