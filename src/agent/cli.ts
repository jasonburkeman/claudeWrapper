// cw agent: run one task with a non-Claude model and the wrapper's own tools, on this PC.
//   cw agent "<task>" --model <openrouter id> [--cwd DIR] [--max-steps N] [--cap-session USD] [--cap-day USD]
// Works in a scratch git worktree; asks before commands that run code and before any spend;
// at the end shows the diff summary and asks whether to apply it to the project folder.

import { createInterface, type Interface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { classify } from "../classify.js";
import { MODELS } from "../models.js";
import { OpenRouter } from "../providers.js";
import { runAgent } from "./loop.js";
import { OpenRouterAgentModel } from "./model.js";
import { DEFAULT_CAPS, estimateTaskUSD, FileLedger, MoneyGuard } from "./money.js";
import type { PermissionAnswer } from "./permissions.js";
import { applyToProject, closeScratch, createScratch, scratchStat } from "./scratch.js";
import { ToolBox } from "./tools.js";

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

export async function cmdAgent(args: string[]): Promise<void> {
  const task = args.find((a, i) => !a.startsWith("--") && !args[i - 1]?.startsWith("--"));
  const modelId = flag(args, "--model");
  if (!task || !modelId) throw new Error('usage: cw agent "<task>" --model <openrouter model id> [--cwd DIR] [--max-steps N] [--cap-session USD] [--cap-day USD]');
  if (process.env.CW_WORKSPACE) throw new Error("agent mode runs on your PC only for now (docs/agent-harness.md, H5)");
  if (!process.env.OPENROUTER_API_KEY) throw new Error("OPENROUTER_API_KEY isn't set. PowerShell: $env:OPENROUTER_API_KEY = \"<your key>\" (this window only), then run again.");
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

  // Start checkpoint, rules only for now (PR B adds the Haiku check, eval ratings and auto-pick).
  const c = classify(task);
  const est = estimateTaskUSD(model.price, c.taskType);
  stdout.write(`Start check: looks like ${c.taskType} work. Auto would start Claude on ${MODELS[c.tier].label} · ${c.effort} (free on Max).\n`);
  if (c.sessionFloor !== null) stdout.write(`Note: ${c.taskType} work has a ${MODELS[c.sessionFloor].label} floor. ${info.name} isn't rated for it; review its changes carefully.\n`);
  stdout.write(`You picked ${info.name}: ${usd(info.inPerM)}/M in, ${usd(info.outPerM)}/M out. Estimate for this task: ${est ? `${usd(est.low)}–${usd(est.high)}` : "unknown"}.\n`);

  const id = `${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;
  const sc = createScratch(cwd, id);
  stdout.write(`Working in a scratch copy: ${sc.dir} (branch ${sc.branch}).${sc.uncommitted ? " Your uncommitted changes are NOT in it." : ""}\n\n`);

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
    const stat = scratchStat(sc);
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
    closeScratch(sc, `agent: ${task.slice(0, 60)}`);
  }
}
