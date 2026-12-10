// Reading a Claude Code session's conversation so the dashboard can continue it with its history
// on screen, and pick up turns added in Claude Code afterwards (PC only: this reads files in
// ~/.claude/projects, which the hosted dashboard can't see, and nothing here leaves the computer).
//
// The conversation chain comes from the Agent SDK's getSessionMessages (it follows parentUuid
// links, so rewinds and compactions come out right). Times come from the session file itself,
// because getSessionMessages doesn't return them.

import { closeSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { getSessionMessages } from "@anthropic-ai/claude-agent-sdk";
import { MODELS, type Tier } from "./models.js";

/** The parts of a transcript message this file reads (the SDK's SessionMessage, plus a time). */
export interface TranscriptMessage {
  type: "user" | "assistant" | "system";
  uuid: string;
  message: unknown;
  parent_tool_use_id?: string | null;
  /** ISO time from the session file, when known. */
  at?: string;
}

export interface Transcript {
  messages: TranscriptMessage[];
  /** Session file modification time (ms), or null when the file wasn't found. */
  mtimeMs: number | null;
}

export type ReadTranscript = (sessionId: string, dir: string) => Promise<Transcript>;

/** What the dashboard shows for a transcript: chat messages the same shape as its own. */
export interface ChatLike {
  role: "user" | "assistant";
  text: string;
  at: string;
  tier?: Tier;
  steps?: string[];
}

type Block = { type?: string; text?: string; name?: string; input?: Record<string, unknown> };

/**
 * Turn transcript messages into chat messages: what you typed, and Claude's replies with the tools
 * it used as steps. Tool results, sub-agent traffic and Claude Code's own notices (slash commands,
 * hook output, "<local-command…>") are left out, as in Claude Code's own view.
 */
export function transcriptToChat(msgs: TranscriptMessage[], describe: (name: string, input: Record<string, unknown>) => string, fallbackAt = new Date().toISOString()): ChatLike[] {
  const out: ChatLike[] = [];
  let reply: ChatLike | null = null;
  let lastAt = fallbackAt;
  for (const m of msgs) {
    if (m.parent_tool_use_id) continue; // inside a sub-agent
    const at = m.at ?? lastAt;
    lastAt = at;
    const msg = (m.message ?? {}) as { content?: unknown; model?: string };
    const blocks: Block[] = typeof msg.content === "string" ? [{ type: "text", text: msg.content }] : Array.isArray(msg.content) ? (msg.content as Block[]) : [];
    if (m.type === "user") {
      const text = blocks.filter((b) => b.type === "text" && b.text).map((b) => b.text!).join("\n").trim();
      if (!text || text.startsWith("<")) continue; // tool results, command output, reminders
      reply = null;
      out.push({ role: "user", text, at });
    } else if (m.type === "assistant") {
      if (!reply) {
        reply = { role: "assistant", text: "", at };
        const tier = tierOf(msg.model);
        if (tier !== null) reply.tier = tier;
        out.push(reply);
      }
      for (const b of blocks) {
        if (b.type === "text" && b.text?.trim()) reply.text += (reply.text ? "\n\n" : "") + b.text.trim();
        if (b.type === "tool_use") (reply.steps ??= []).push(describe(b.name ?? "tool", b.input ?? {}));
      }
    }
  }
  // A reply that was only tool calls (cut off, or still running) still shows its steps.
  return out.filter((x) => x.text || x.steps?.length);
}

/** Which tier a model id belongs to ("claude-opus-5-5-20261101" → Opus), or null. */
export function tierOf(model: string | undefined): Tier | null {
  if (!model) return null;
  const fam = (id: string) => id.split("-")[1];
  for (const spec of Object.values(MODELS)) if (fam(model.replace(/^.*?claude-/, "claude-")) === fam(spec.id)) return spec.tier;
  return null;
}

/** Messages after the one with this uuid; null when it isn't in the chain any more (rewound, compacted). */
export function messagesAfter(msgs: TranscriptMessage[], uuid: string | null | undefined): TranscriptMessage[] | null {
  if (!uuid) return msgs;
  const i = msgs.findIndex((m) => m.uuid === uuid);
  return i < 0 ? null : msgs.slice(i + 1);
}

/** Claude Code's session file for this id, in CLAUDE_CONFIG_DIR or ~/.claude. */
export function findSessionFile(sessionId: string, configDirs?: string[]): string | null {
  if (!/^[\w-]{1,100}$/.test(sessionId)) return null;
  const envDir = process.env.CLAUDE_CONFIG_DIR?.trim();
  const roots = configDirs ?? [envDir, join(homedir(), ".claude")].filter((x): x is string => Boolean(x));
  let best: { file: string; mtime: number } | null = null;
  for (const root of roots) {
    const projects = join(root, "projects");
    let dirs: string[];
    try { dirs = readdirSync(projects); } catch { continue; }
    for (const d of dirs) {
      const file = join(projects, d, `${sessionId}.jsonl`);
      try {
        const mtime = statSync(file).mtimeMs;
        if (!best || mtime > best.mtime) best = { file, mtime };
      } catch { /* not here */ }
    }
  }
  return best?.file ?? null;
}

/** uuid → timestamp for every line of a session file (read in chunks; files can be large). */
export function timestamps(file: string): Map<string, string> {
  const out = new Map<string, string>();
  let fd: number;
  try { fd = openSync(file, "r"); } catch { return out; }
  try {
    const buf = Buffer.alloc(1 << 20);
    let pos = 0;
    let rest = "";
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, pos);
      if (n <= 0) break;
      pos += n;
      const lines = (rest + buf.subarray(0, n).toString("utf8")).split("\n");
      rest = lines.pop() ?? "";
      for (const l of lines) pick(l);
    }
    pick(rest);
  } finally { closeSync(fd); }
  return out;
  function pick(line: string) {
    // Cheap: pull the two fields with a regex instead of parsing every (possibly huge) line.
    const u = /"uuid":"([^"]+)"/.exec(line);
    const t = /"timestamp":"([^"]+)"/.exec(line);
    if (u && t) out.set(u[1]!, t[1]!);
  }
}

/** The real reader: the SDK for the chain, the file for times. */
export const readTranscript: ReadTranscript = async (sessionId, dir) => {
  const file = findSessionFile(sessionId);
  let mtimeMs: number | null = null;
  if (file) { try { mtimeMs = statSync(file).mtimeMs; } catch { /* gone */ } }
  let raw = await getSessionMessages(sessionId, { dir }).catch(() => []);
  if (!raw.length && dir) raw = await getSessionMessages(sessionId).catch(() => []); // started in another folder
  const times = file ? timestamps(file) : new Map<string, string>();
  return {
    mtimeMs,
    messages: raw.map((m) => ({ type: m.type, uuid: m.uuid, message: m.message, parent_tool_use_id: m.parent_tool_use_id, at: times.get(m.uuid) })),
  };
};

/** Demo mode: a short made-up conversation for the sample sessions. */
export const demoTranscript: ReadTranscript = async (sessionId) => {
  if (!sessionId.startsWith("demo-")) return { messages: [], mtimeMs: null };
  const at = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
  return {
    mtimeMs: 1,
    messages: [
      { type: "user", uuid: "d1", at: at(90), message: { content: "The settlement test fails about one run in five. Can you find out why?" } },
      { type: "assistant", uuid: "d2", at: at(89), message: { model: "claude-sonnet-5-5", content: [{ type: "tool_use", name: "Bash", input: { command: "npm test -- settlement" } }] } },
      { type: "user", uuid: "d3", at: at(88), message: { content: [{ type: "tool_result", content: "1 failing" }] } },
      { type: "assistant", uuid: "d4", at: at(88), message: { model: "claude-sonnet-5-5", content: [{ type: "text", text: "It depends on the wall clock: the cut-off is computed with `new Date()` inside the test, so runs near midnight UTC land on the next day. I'd inject the clock." }] } },
    ],
  };
};
