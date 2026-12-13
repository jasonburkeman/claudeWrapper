import { test } from "node:test";
import assert from "node:assert/strict";
import { queryTerms, searchSessions, snippetAround, type SearchableSession } from "../src/search.ts";
import { SessionManager } from "../src/manager.ts";
import { mockQuery, mockSettings } from "../src/mock.ts";

mockSettings.delayMs = 0;
const at = (d: number) => new Date(Date.UTC(2026, 11, d)).toISOString();
const S = (id: string, title: string, msgs: string[], extra: Partial<SearchableSession> = {}): SearchableSession => ({
  id, projectId: "p1", title, createdAt: at(1), messages: msgs.map((text, i) => ({ role: i % 2 ? "assistant" : "user", text, at: at(2 + i) })), ...extra,
});

test("queryTerms: lowercased, accents folded, quoted phrases kept, duplicates dropped", () => {
  assert.deepEqual(queryTerms('Rate "Retry Logic"  café rate'), ["rate", "retry logic", "cafe"]);
  assert.deepEqual(queryTerms("   "), []);
});

test("snippetAround trims around the word and marks cuts", () => {
  const long = `${"a ".repeat(200)}needle${" b".repeat(200)}`;
  const s = snippetAround(long, "needle", 40);
  assert.match(s, /^….*needle.*…$/);
  assert.ok(s.length <= 42);
});

test("searchSessions: every word must appear; pinned, then title, then match count, then recency", () => {
  const list = [
    S("a", "Fix webhook retries", ["add retry with backoff", "done"]),
    S("b", "Billing page", ["the webhook retry is flaky", "retry the webhook twice", "webhook retry again"]),
    S("c", "Unrelated", ["nothing here"]),
    S("d", "Old notes", ["webhook retry mention"], { starred: true }),
    S("e", "Split words", ["the webhook fails", "add a retry"]),
  ];
  const hits = searchSessions(list, "webhook retr");
  assert.deepEqual(hits.map((h) => h.sessionId), ["d", "a", "b", "e"]);
  assert.equal(hits.find((h) => h.sessionId === "b")!.matches, 3);
  assert.equal(hits.find((h) => h.sessionId === "e")!.snippet!.index, 0, "words in different messages: snippet from the first word");
  assert.equal(hits.find((h) => h.sessionId === "a")!.snippet, null, "only the title has both words");
  assert.deepEqual(searchSessions(list, "webhook", { projectId: "other" }), []);
  assert.equal(searchSessions(list, "webhook", { limit: 2 }).length, 2);
  assert.deepEqual(searchSessions(list, ""), []);
});

test("manager: search finds chat text across projects; star pins a session and survives restart", async () => {
  const { mkdtempSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const store = join(mkdtempSync(join(tmpdir(), "cw-search-")), "state.json");
  const m = new SessionManager(mockQuery(), store, { validatePaths: false, sideClassifier: null });
  const a = m.createProject("app", "/tmp/app", {}, true);
  const b = m.createProject("api", "/tmp/api", {}, false);
  const s1 = m.createSession(a.id);
  await m.send(s1.id, "rename the checkout button to Pay now");
  const s2 = m.createSession(b.id);
  await m.send(s2.id, "why is the checkout endpoint slow");
  const all = m.search("checkout");
  assert.deepEqual(new Set(all.map((h) => h.sessionId)), new Set([s1.id, s2.id]));
  assert.equal(all.find((h) => h.sessionId === s2.id)!.transcriptsSaved, false);
  assert.deepEqual(m.search("checkout", a.id).map((h) => h.sessionId), [s1.id]);
  m.setStarred(s2.id, true);
  assert.equal(m.search("checkout")[0]!.sessionId, s2.id, "pinned first");
  m.flush();
  const again = new SessionManager(mockQuery(), store, { validatePaths: false, sideClassifier: null });
  assert.equal(again.session(s2.id).starred, true);
  // The api project doesn't save transcripts: after a restart only its title is searchable.
  const slow = again.search("slow");
  assert.deepEqual(slow.map((h) => h.sessionId), [s2.id]);
  assert.equal(slow[0]!.inTitle, true);
  assert.equal(slow[0]!.snippet, null, "its messages weren't saved");
  assert.deepEqual(again.search("simulated").map((h) => h.projectId), [a.id], "reply text is searchable where transcripts are saved");
  assert.deepEqual(again.search("pay now").map((h) => h.sessionId), [s1.id]);
  again.setStarred(s2.id, false);
  assert.equal(again.session(s2.id).starred, undefined);
});
