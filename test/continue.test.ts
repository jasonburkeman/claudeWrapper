import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Options } from "@anthropic-ai/claude-agent-sdk";
import { SessionManager, describeTool } from "../src/manager.ts";
import { mockQuery, mockSettings } from "../src/mock.ts";
import type { QueryFn } from "../src/session.ts";
import { startServer } from "../src/server.ts";
import { findSessionFile, messagesAfter, tierOf, timestamps, transcriptToChat, type ReadTranscript, type TranscriptMessage } from "../src/transcript.ts";

mockSettings.delayMs = 0;

const user = (uuid: string, content: unknown, at?: string): TranscriptMessage => ({ type: "user", uuid, message: { content }, ...(at ? { at } : {}) });
const asst = (uuid: string, content: unknown[], model = "claude-opus-5-5"): TranscriptMessage => ({ type: "assistant", uuid, message: { model, content } });

const sample: TranscriptMessage[] = [
  user("u1", "Why does the build fail?", "2026-12-06T10:00:00.000Z"),
  asst("a1", [{ type: "text", text: "Let me look." }]),
  asst("a2", [{ type: "tool_use", name: "Bash", input: { command: "npm run build" } }]),
  user("t1", [{ type: "tool_result", content: "error TS2304" }]),
  asst("a3", [{ type: "text", text: "A missing import in app.ts." }]),
  user("c1", "<command-name>/cost</command-name>"),
  { type: "assistant", uuid: "sub", parent_tool_use_id: "tool-1", message: { content: [{ type: "text", text: "sub-agent chatter" }] } },
  user("u2", [{ type: "text", text: "Fix it" }]),
];

const capturing = () => {
  const calls: Options[] = [];
  const inner = mockQuery();
  const fn: QueryFn = (p) => { calls.push(p.options ?? {}); return inner(p); };
  return { calls, fn };
};

/** A transcript that grows like Claude Code's file does. */
function fakeStore(initial: TranscriptMessage[]) {
  const st = { messages: [...initial], mtimeMs: 1, reads: 0 };
  const read: ReadTranscript = async () => { st.reads++; return { messages: [...st.messages], mtimeMs: st.mtimeMs }; };
  return { st, read };
}

test("a Claude Code transcript becomes chat messages: prompts, replies with their steps, no tool results or notices", () => {
  const chat = transcriptToChat(sample, (n, i) => describeTool(n, i), "2026-12-06T09:00:00.000Z");
  assert.deepEqual(chat.map((m) => [m.role, m.text]), [
    ["user", "Why does the build fail?"],
    ["assistant", "Let me look.\n\nA missing import in app.ts."],
    ["user", "Fix it"],
  ]);
  assert.deepEqual(chat[1]!.steps, ["Ran npm run build"]);
  assert.equal(chat[1]!.tier, 2, "Opus");
  assert.equal(chat[1]!.at, "2026-12-06T10:00:00.000Z", "times carry forward from the last known one");
  assert.equal(tierOf("claude-haiku-5-5-20261001"), 0);
  assert.equal(tierOf("gpt-x"), null);
  assert.deepEqual(messagesAfter(sample, "a3")!.map((m) => m.uuid), ["c1", "sub", "u2"]);
  assert.equal(messagesAfter(sample, "gone"), null);
});

test("session file: found by id under a config dir, times read per line", () => {
  const root = mkdtempSync(join(tmpdir(), "cw-cc-"));
  mkdirSync(join(root, "projects", "C--dev-app"), { recursive: true });
  const file = join(root, "projects", "C--dev-app", "abc-123.jsonl");
  writeFileSync(file, [
    JSON.stringify({ type: "user", uuid: "u1", timestamp: "2026-12-06T10:00:00.000Z", message: { content: "hi" } }),
    JSON.stringify({ type: "summary", summary: "x" }),
    JSON.stringify({ type: "assistant", uuid: "a1", timestamp: "2026-12-06T10:00:05.000Z" }),
  ].join("\n"));
  assert.equal(findSessionFile("abc-123", [root]), file);
  assert.equal(findSessionFile("../etc", [root]), null);
  assert.equal(findSessionFile("nope", [root]), null);
  assert.deepEqual([...timestamps(file)], [["u1", "2026-12-06T10:00:00.000Z"], ["a1", "2026-12-06T10:00:05.000Z"]]);
});

test("continuing shows the history and resumes the same conversation (not a copy)", async () => {
  const cap = capturing();
  const { read } = fakeStore(sample);
  const m = new SessionManager(cap.fn, null, { readTranscript: read });
  const p = m.createProject("app", "");
  const s = await m.continueClaudeCode(p.id, "cc-123", "build fails");
  assert.equal(s.linked, true);
  assert.equal(s.title, "build fails");
  assert.deepEqual(s.messages.filter((x) => x.role !== "system").map((x) => x.text), ["Why does the build fail?", "Let me look.\n\nA missing import in app.ts.", "Fix it"]);
  assert.match(s.messages.at(-1)!.text, /same conversation, not a copy/);
  assert.equal(s.seenUpTo, s.messages.length, "history isn't a new reply waiting");
  assert.equal(s.router.tier, 2, "starts on the model it was last on");
  await m.send(s.id, "carry on");
  assert.equal(cap.calls[0]!.resume, "cc-123");
  assert.equal(cap.calls[0]!.forkSession, false);
  assert.equal(m.session(s.id).claudeSessionId, "cc-123");
  assert.equal(m.session(s.id).linked, true);
  assert.equal((await m.continueClaudeCode(p.id, "cc-123")).id, s.id, "continuing again opens the same one");
  await m.closeAll();
});

test("turns added in Claude Code afterwards are pulled in, and the next turn reopens the conversation", async () => {
  const cap = capturing();
  const store = fakeStore(sample);
  const m = new SessionManager(cap.fn, null, { readTranscript: store.read });
  const p = m.createProject("app", "");
  const s = await m.continueClaudeCode(p.id, "cc-7");
  await m.send(s.id, "first here");
  // The mock doesn't write a file: pretend our turn was appended, then Bart went on in the terminal.
  store.st.messages.push(user("w1", "first here"), asst("w2", [{ type: "text", text: "ok" }]));
  store.st.mtimeMs = 2;
  await (m as unknown as { markLinkedSynced(x: unknown): Promise<void> }).markLinkedSynced(m.session(s.id));
  assert.equal(await m.syncLinked(s.id), 0, "our own turn isn't pulled in again");
  const before = m.session(s.id).messages.length;
  store.st.messages.push(user("t2", "Also add a test"), asst("t3", [{ type: "tool_use", name: "Write", input: { file_path: "test/x.test.ts" } }, { type: "text", text: "Added." }]));
  store.st.mtimeMs = 3;
  assert.equal(await m.syncLinked(s.id), 2);
  const after = m.session(s.id).messages.slice(before);
  assert.match(after[0]!.text, /Continued in Claude Code since you were last here: 2 messages/);
  assert.deepEqual(after.slice(1).map((x) => x.text), ["Also add a test", "Added."]);
  const reads = store.st.reads;
  assert.equal(await m.syncLinked(s.id), 0);
  assert.equal(store.st.reads, reads + 1, "an unchanged file is read but nothing is added");
  await m.send(s.id, "thanks");
  assert.equal(cap.calls.length, 2, "the idle process was dropped, so the conversation is reopened with the new turns");
  assert.equal(cap.calls[1]!.resume, "cc-7");
  assert.equal(cap.calls[1]!.forkSession, false);
  await m.closeAll();
});

test("a rewound conversation says so instead of guessing", async () => {
  const store = fakeStore(sample);
  const m = new SessionManager(mockQuery(), null, { readTranscript: store.read });
  const p = m.createProject("app", "");
  const s = await m.continueClaudeCode(p.id, "cc-8");
  store.st.messages = [user("x1", "different")];
  store.st.mtimeMs = 9;
  await m.syncLinked(s.id);
  assert.match(m.session(s.id).messages.at(-1)!.text, /rewound or compacted/);
  await m.closeAll();
});

test("the hosted dashboard can't continue a PC session", async () => {
  const ws = mkdtempSync(join(tmpdir(), "cw-ws-"));
  const m = new SessionManager(mockQuery(), null, { hosted: { workspace: ws, monthlyBudgetUSD: 50 }, readTranscript: fakeStore(sample).read });
  const p = m.createProject("app", join(ws, "app"));
  await assert.rejects(m.continueClaudeCode(p.id, "cc-1"), /needs the PC version/);
  await m.closeAll();
});

test("server: a continued session stays in the Claude Code list, pointing at the dashboard session", async () => {
  const srv = await startServer({
    port: 0, demo: true, storePath: null,
    discover: async () => [{ path: "C:\\dev\\inv", name: "inv", sessionCount: 1, lastModified: 1, sessions: [{ sessionId: "cc-9", title: "orders query", lastModified: Date.now(), createdAt: null, gitBranch: "main" }] }],
    readTranscript: fakeStore(sample).read,
    cowork: () => [],
  });
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(new URL(path, srv.url), { method, headers: { "content-type": "application/json", "x-cw-token": srv.token }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, data: (await res.json()) as any };
  };
  try {
    const imp = await call("POST", "/api/import", { path: "C:\\dev\\inv", name: "inv" });
    const s = await call("POST", "/api/sessions", { projectId: imp.data.project.id, resumeFrom: "cc-9", title: "orders query" });
    assert.equal(s.status, 201);
    assert.equal(s.data.linked, true);
    assert.ok(s.data.messages.some((x: { text: string }) => x.text === "Why does the build fail?"));
    const d = (await call("GET", "/api/discover")).data;
    assert.equal(d.projects[0].sessions[0].continuedIn, s.data.id);
    const o = (await call("GET", "/api/outside")).data;
    const item = o.items.find((x: { sessionId: string }) => x.sessionId === "cc-9");
    assert.ok(item, "not hidden as the wrapper's own session");
    assert.equal(item.continuedIn, s.data.id);
  } finally {
    await srv.close();
  }
});
