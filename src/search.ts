// Chat search (Sessions › Search chats): finds sessions whose title or messages contain every word
// of the query, in any project. Plain substring matching, case- and accent-insensitive; no index,
// because a few thousand messages scan in well under a millisecond each.
//
// What can be found: everything the dashboard holds in memory. Projects that don't save
// transcripts (Project › Save transcripts) keep their messages only until the app restarts, so
// after a restart only their titles are searchable. The result says so per session.

export interface SearchableMessage { role: "user" | "assistant" | "system"; text: string; at: string }
export interface SearchableSession {
  id: string;
  projectId: string;
  title: string;
  createdAt: string;
  starred?: boolean;
  messages: SearchableMessage[];
}

export interface SearchHit {
  sessionId: string;
  projectId: string;
  title: string;
  starred: boolean;
  /** Matched in the title. */
  inTitle: boolean;
  /** Messages that contain every word (capped count). */
  matches: number;
  /** The first matching message, trimmed around the first word, or null when only the title matched. */
  snippet: { role: SearchableMessage["role"]; at: string; text: string; index: number } | null;
  /** Last message time (or creation), for sorting and display. */
  lastAt: string;
}

const fold = (s: string) => s.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase();

/** Words of the query; quoted phrases stay together ("rate limit" error → ["rate limit", "error"]). */
export function queryTerms(q: string): string[] {
  const out: string[] = [];
  for (const m of fold(q).matchAll(/"([^"]+)"|(\S+)/g)) {
    const t = (m[1] ?? m[2] ?? "").trim();
    if (t && !out.includes(t)) out.push(t);
  }
  return out.slice(0, 8);
}

export function snippetAround(text: string, term: string, width = 160): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const i = fold(flat).indexOf(term);
  if (i < 0) return flat.slice(0, width);
  const start = Math.max(0, i - Math.floor((width - term.length) / 2));
  const end = Math.min(flat.length, start + width);
  return `${start > 0 ? "…" : ""}${flat.slice(start, end)}${end < flat.length ? "…" : ""}`;
}

export function searchSessions(sessions: Iterable<SearchableSession>, q: string, opts: { limit?: number; projectId?: string | null } = {}): SearchHit[] {
  const terms = queryTerms(q);
  if (!terms.length) return [];
  const limit = Math.max(1, Math.min(200, opts.limit ?? 50));
  const hits: SearchHit[] = [];
  for (const s of sessions) {
    if (opts.projectId && s.projectId !== opts.projectId) continue;
    const title = fold(s.title);
    const inTitle = terms.every((t) => title.includes(t));
    let matches = 0;
    let snippet: SearchHit["snippet"] = null;
    const all = terms.every((t) => title.includes(t) || s.messages.some((m) => fold(m.text).includes(t)));
    if (!all) continue;
    s.messages.forEach((m, index) => {
      if (matches >= 99) return;
      const f = fold(m.text);
      if (terms.every((t) => f.includes(t))) {
        matches++;
        if (!snippet) snippet = { role: m.role, at: m.at, text: snippetAround(m.text, terms[0]!), index };
      }
    });
    // Words spread over several messages: show where the first one appears.
    if (!snippet && !inTitle) {
      const index = s.messages.findIndex((m) => fold(m.text).includes(terms[0]!));
      if (index >= 0) { const m = s.messages[index]!; snippet = { role: m.role, at: m.at, text: snippetAround(m.text, terms[0]!), index }; }
    }
    hits.push({ sessionId: s.id, projectId: s.projectId, title: s.title, starred: Boolean(s.starred), inTitle, matches, snippet, lastAt: s.messages[s.messages.length - 1]?.at ?? s.createdAt });
  }
  // Pinned first, then title matches, then most messages matching, then most recent.
  hits.sort((a, b) => Number(b.starred) - Number(a.starred) || Number(b.inTitle) - Number(a.inTitle) || b.matches - a.matches || b.lastAt.localeCompare(a.lastAt));
  return hits.slice(0, limit);
}
