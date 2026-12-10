// "@project" routing for the unified chat: find which project a message is for.
//
// Rules (kept simple so they are predictable):
// - A mention is "@word" at the start of the message or after a space/bracket, so emails and
//   package names like foo@bar or @types/node mid-word don't count.
// - It matches a project by name or by its GitHub repo name, case-insensitive: an exact match
//   first, then a unique prefix ("@orch" -> orchaestra).
// - A mention that matches nothing is left alone as plain text, except at the very start of the
//   message, where it clearly meant a project: that is an error, so the message isn't sent to the
//   wrong place.
// - Two different projects in one message is an error (one project per message for now).

export interface MentionProject {
  id: string;
  name: string;
  repo?: string | null;
}

export type MentionResult =
  | { ok: true; projectId: string | null; text: string; mentioned: boolean }
  | { ok: false; error: string; candidates: string[] };

const MENTION = /(^|[\s(\[{,;])@([A-Za-z0-9][\w.-]*)/g;

function keys(p: MentionProject): string[] {
  const k = [p.name.toLowerCase()];
  const repo = p.repo?.split("/").pop()?.toLowerCase();
  if (repo && !k.includes(repo)) k.push(repo);
  return k;
}

/** The projects a mention word could mean: exact matches if any, else unique-prefix matches. */
export function matchProject(word: string, projects: MentionProject[]): MentionProject[] {
  const w = word.toLowerCase().replace(/[.:,;!?]+$/, "");
  if (!w) return [];
  const exact = projects.filter((p) => keys(p).includes(w));
  if (exact.length) return exact;
  return projects.filter((p) => keys(p).some((k) => k.startsWith(w)));
}

export function resolveMention(text: string, projects: MentionProject[], fallbackProjectId: string | null): MentionResult {
  const found = new Map<string, MentionProject>();
  const spans: { start: number; end: number; lead: string; project: MentionProject }[] = [];
  for (const m of text.matchAll(MENTION)) {
    const lead = m[1] ?? "";
    const word = (m[2] ?? "").replace(/[.:,;!?]+$/, "");
    const hits = matchProject(word, projects);
    const atStart = text.slice(0, m.index! + lead.length).trim() === "";
    if (hits.length > 1) return { ok: false, error: `"@${word}" matches more than one project. Type more of the name.`, candidates: hits.map((p) => p.name) };
    if (hits.length === 0) {
      if (atStart) return { ok: false, error: `No project called "${word}".`, candidates: projects.map((p) => p.name) };
      continue;
    }
    const p = hits[0]!;
    found.set(p.id, p);
    spans.push({ start: m.index! + lead.length, end: m.index! + lead.length + 1 + word.length, lead, project: p });
  }
  if (found.size > 1) return { ok: false, error: `This message names ${[...found.values()].map((p) => p.name).join(" and ")}. Send one message per project for now.`, candidates: [...found.values()].map((p) => p.name) };

  if (!spans.length) return { ok: true, projectId: fallbackProjectId, text: text.trim(), mentioned: false };

  // Clean the text Claude sees: drop a leading "@proj:" entirely, and turn "@proj" mid-sentence into "proj".
  let out = "";
  let pos = 0;
  for (const s of spans) {
    out += text.slice(pos, s.start);
    const leading = out.trim() === "";
    let end = s.end;
    if (leading) {
      const rest = text.slice(end).match(/^\s*[:,-]?\s*/);
      end += rest ? rest[0].length : 0;
    } else {
      out += s.project.name;
    }
    pos = end;
  }
  out += text.slice(pos);
  return { ok: true, projectId: spans[0]!.project.id, text: out.trim(), mentioned: true };
}
