// Transcript export (roadmap 7): one chat as Markdown (to read, paste into a PR or a doc) or as
// JSON (everything the dashboard keeps about it: turns, tokens, routing, costs). Read-only.
//
// What's in it is what the dashboard holds: projects that don't save transcripts keep messages only
// until the app restarts, so an export after a restart can be just the turn list. The Markdown says so.

import { MODELS, type Tier } from "./models.js";

export interface ExportMessage {
  role: "user" | "assistant" | "system";
  text: string;
  at: string;
  tier?: Tier;
  effort?: string;
  costUSD?: number;
  steps?: string[];
  model?: string;
  attachments?: { name: string; kind: string; size: number }[];
  switch?: { from: Tier; to: Tier; by: string; why: string };
  ask?: { answer?: string; options?: { id: string; label: string }[] };
}
export interface ExportTurn { at: string; tier: Tier; effort: string; costUSD: number; externalModel?: string; reason?: string; tokens?: { input: number; cacheRead: number; cacheWrite: number; output: number } }
export interface ExportSession { id: string; title: string; createdAt: string; costUSD: number; messages: ExportMessage[]; turns: ExportTurn[] }

const usd = (n: number) => `$${n.toFixed(n >= 1 ? 2 : 4)}`;
const when = (iso: string) => iso.replace("T", " ").slice(0, 16) + " UTC";
const label = (t: Tier | undefined) => (t === undefined ? "Claude" : MODELS[t]?.label ?? `tier ${t}`);

/** A file name that works on Windows: title, date, .md/.json. */
export function exportFileName(title: string, at: string, ext: "md" | "json"): string {
  const base = title.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 60).replace(/[. ]+$/, "") || "chat";
  return `${base} ${at.slice(0, 10)}.${ext}`;
}

export function toMarkdown(s: ExportSession, project: { name: string; path?: string }, opts: { transcriptsSaved: boolean; now?: Date } = { transcriptsSaved: true }): string {
  const out: string[] = [];
  const models = [...new Set(s.turns.map((t) => t.externalModel ?? label(t.tier)))];
  out.push(`# ${s.title}`, "");
  out.push(`- Project: ${project.name}`);
  out.push(`- Started: ${when(s.createdAt)}`);
  out.push(`- Exported: ${when((opts.now ?? new Date()).toISOString())}`);
  out.push(`- Turns: ${s.turns.length}${models.length ? ` · Models: ${models.join(", ")}` : ""} · Cost: ${usd(s.costUSD)}`);
  out.push("");
  if (!s.messages.length) {
    out.push(opts.transcriptsSaved
      ? "_No messages in this chat yet._"
      : "_This project doesn't save transcripts, so the messages were lost when the app restarted. Turn on Project › Save transcripts to keep them. The turns are listed below._", "");
  }
  for (const m of s.messages) {
    if (m.role === "user") {
      out.push(`## You · ${when(m.at)}`, "", m.text.trim() || "_(empty)_");
      if (m.attachments?.length) out.push("", `Attached: ${m.attachments.map((a) => `${a.name} (${a.kind}, ${Math.max(1, Math.round(a.size / 1024))} KB)`).join(", ")}`);
      out.push("");
    } else if (m.role === "assistant") {
      const who = m.model ?? label(m.tier);
      const meta = [m.effort, typeof m.costUSD === "number" ? usd(m.costUSD) : null].filter(Boolean).join(" · ");
      out.push(`## ${who}${meta ? ` (${meta})` : ""} · ${when(m.at)}`, "");
      if (m.steps?.length) out.push("<details><summary>" + `${m.steps.length} step${m.steps.length === 1 ? "" : "s"}` + "</summary>", "", ...m.steps.map((x) => `- ${x}`), "", "</details>", "");
      out.push(m.text.trim() || "_(no reply)_", "");
    } else if (m.switch) {
      out.push(`> Model ${m.switch.to > m.switch.from ? "up" : "down"}: ${label(m.switch.from)} → ${label(m.switch.to)} (${m.switch.by === "you" ? "by you" : "Auto"}: ${m.switch.why})`, "");
    } else if (m.ask) {
      const a = m.ask.answer === "expired" ? "no answer (expired)" : m.ask.options?.find((o) => o.id === m.ask!.answer)?.label ?? m.ask.answer;
      out.push(`> Question: ${m.text.replace(/\n/g, " ")}${a ? ` · Answer: ${a}` : ""}`, "");
    } else {
      out.push(`> ${m.text.replace(/\n/g, "\n> ")}`, "");
    }
  }
  if (!s.messages.length && s.turns.length) {
    out.push("| When | Model | Effort | Cost |", "|---|---|---|---|");
    for (const t of s.turns) out.push(`| ${when(t.at)} | ${t.externalModel ?? label(t.tier)} | ${t.effort} | ${usd(t.costUSD)} |`);
    out.push("");
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd() + "\n";
}

export function toJson(s: ExportSession & Record<string, unknown>, project: { id: string; name: string }): string {
  return JSON.stringify({ format: "claudewrapper-chat", version: 1, exportedAt: new Date().toISOString(), project: { id: project.id, name: project.name }, session: s }, null, 2) + "\n";
}
