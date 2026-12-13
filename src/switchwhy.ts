// Short, plain-words reasons for a model switch, for the chat's switch marker and the session's
// model timeline. The router's own reason strings stay as they are (hover text, Why this model).

import type { TaskType } from "./classify.js";
import type { Effort, Tier } from "./models.js";

/** A model (or effort) change, attached to the chat's system note so the UI can draw it compactly. */
export interface SwitchMark {
  from: Tier;
  to: Tier;
  fromEffort?: Effort;
  toEffort?: Effort;
  /** Who moved it: Auto between messages, you, or a check during the turn (failing tests). */
  by: "auto" | "you" | "check";
  /** A few words, e.g. "security work", "you said it was wrong", "tests kept failing". */
  why: string;
}

const WORK: Record<TaskType, string> = {
  security: "security work",
  schema: "database schema work",
  architecture: "design work",
  "hard-debug": "hard debugging",
  refactor: "a refactor",
  "long-run": "a long task",
  ordinary: "everyday coding",
  simple: "simple work",
  chitchat: "a quick question",
};

export function workWords(t: TaskType | undefined): string {
  return (t && WORK[t]) || "this kind of work";
}

/**
 * reason: the router's reason for the decision (src/router.ts), possibly with notes appended.
 * pushback: your message said the last answer was wrong ("that's wrong", "still failing", ...).
 */
export function shortWhy(o: { reason: string; taskType?: TaskType; pushback?: boolean }): string {
  const r = o.reason;
  if (/capped at .* by project policy/.test(r)) return "the project's highest model";
  if (/^pin|pinned to /.test(r)) return "you picked it";
  if (/^manual switch/.test(r)) return "you switched it";
  if (/^checkpoint: (.*)/.test(r)) return r.replace(/^checkpoint: /, "").replace(/tests failed \d+ times in a row/, "tests kept failing");
  if (/^up: /.test(r)) {
    if (o.pushback) return "you said it was wrong";
    if (/^up: escalation signal/.test(r)) return "the last answer struggled";
    const floor = r.match(/^up: (security|schema) floor/);
    if (floor) return `${workWords(floor[1] as TaskType)} (always Opus or better)`;
    if (/learned:/.test(r)) return `${workWords(o.taskType)}, as you corrected before`;
    return workWords(o.taskType);
  }
  if (/^down: /.test(r)) {
    const saves = r.match(/saves ~\$(\d+(?:\.\d+)?)/);
    const cheaperPasses = /keeps passing|cheaper model/.test(r);
    const base = cheaperPasses ? `${workWords(o.taskType)}; the cheaper model keeps passing it here` : workWords(o.taskType);
    return saves ? `${base}, saves ~$${Number(saves[1]).toFixed(Number(saves[1]) < 0.01 ? 4 : 2)}` : base;
  }
  return workWords(o.taskType);
}
