import { test } from "node:test";
import assert from "node:assert/strict";
import type { Options, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { compactWindow, summaryPrompt, withSummary, type Summarizer } from "../src/trim.ts";
import { SessionManager } from "../src/manager.ts";
import { mockQuery, mockSettings } from "../src/mock.ts";
import { DemoProvider, historyCut, type ChatOpts, type ChatTurn } from "../src/providers.ts";
import type { QueryFn } from "../src/session.ts";

mockSettings.delayMs = 0;

test("compact window: the project setting, never below 100K, off under a floor or when turned off", () => {
  assert.equal(compactWindow({}, false), 120_000);
  assert.equal(compactWindow({ trimAtTokens: 50_000 }, false), 100_000);
  assert.equal(compactWindow({ trimContext: true, trimAtTokens: 300_000 }, false), 300_000);
  assert.equal(compactWindow({ trimContext: false }, false), null);
  assert.equal(compactWindow({ trimContext: true }, true), null, "security/schema keep full context");
  assert.match(withSummary("sys", "the gist"), /sys\n\nSummary of the earlier part[\s\S]*the gist/);
  assert.equal(withSummary("sys", null), "sys");
  assert.match(summaryPrompt("old", [{ role: "user", content: "hi" }]), /Previous summary:\nold[\s\S]*Developer: hi/);
});

/** mockQuery, recording options and flag-setting calls; can inject a compaction before the first reply. */
function spy(log: { options: Options[]; flags: unknown[] }, compactFirst = false): QueryFn {
  const inner = mockQuery();
  return ({ prompt, options }: { prompt: AsyncIterable<SDKUserMessage>; options?: Options }) => {
    log.options.push(options ?? {});
    const q = inner({ prompt, ...(options ? { options } : {}) }) as any;
    let first = compactFirst;
    async function* gen() {
      for await (const m of q) {
        if (first && m.type === "assistant") { first = false; yield { type: "system", subtype: "compact_boundary", session_id: m.session_id, compact_metadata: { trigger: "auto", pre_tokens: 130_000, post_tokens: 9_000 } }; }
        yield m;
      }
    }
    const it = gen();
    return Object.assign(it, {
      interrupt: q.interrupt, setModel: q.setModel,
      applyFlagSettings: async (s: unknown) => { log.flags.push(s); return q.applyFlagSettings(s); },
    }) as never;
  };
}

test("Claude sessions start with the project's compact window; security work turns it off", async () => {
  const log = { options: [] as Options[], flags: [] as unknown[] };
  const m = new SessionManager(spy(log), null, { validatePaths: false, sideClassifier: null });
  const p = m.createProject("app", "/tmp/app");
  const s = m.createSession(p.id);
  await m.send(s.id, "rename the button");
  assert.equal((log.options[0]!.settings as { autoCompactWindow?: number }).autoCompactWindow, 120_000);
  await m.send(s.id, "rotate the JWT signing secret and fix the auth token check");
  assert.ok(log.flags.some((f) => (f as { autoCompactWindow?: unknown }).autoCompactWindow === null), "floor: back to Claude Code's default");

  const log2 = { options: [] as Options[], flags: [] as unknown[] };
  const m2 = new SessionManager(spy(log2), null, { validatePaths: false, sideClassifier: null });
  const p2 = m2.createProject("app", "/tmp/app", { trimContext: false });
  await m2.send(m2.createSession(p2.id).id, "rename the button");
  assert.equal(log2.options[0]!.settings, undefined, "turned off: nothing set");
});

test("a compaction shows up in the chat", async () => {
  const log = { options: [] as Options[], flags: [] as unknown[] };
  const m = new SessionManager(spy(log, true), null, { validatePaths: false, sideClassifier: null });
  const s = m.createSession(m.createProject("app", "/tmp/app").id);
  await m.send(s.id, "rename the button");
  const note = m.session(s.id).messages.find((x) => x.role === "system" && x.text.startsWith("Context trimmed"));
  assert.ok(note, "system note added");
  assert.match(note!.text, /130K → 9K/);
});

class RecordingProvider extends DemoProvider {
  systems: string[] = [];
  override async chat(model: string, messages: ChatTurn[], opts: ChatOpts) { this.systems.push(opts.system); return super.chat(model, messages, opts); }
}

test("other models: dropped turns become a summary in the system prompt, redone only when the cut moves", async () => {
  const ext = new RecordingProvider();
  let calls = 0;
  const summarizer: Summarizer = async (prev, turns) => { calls++; return { text: `summary #${calls} of ${turns.length} turns${prev ? " + previous" : ""}`, costUSD: 0.0001 }; };
  const m = new SessionManager(mockQuery(), null, { validatePaths: false, sideClassifier: null, external: ext, summarizer });
  const p = m.createProject("app", "");
  const s = m.createSession(p.id);
  await m.setExternal(s.id, "openai/gpt-demo");
  const big = (c: string) => c.repeat(18_000);
  await m.send(s.id, big("a"));
  await m.send(s.id, big("b"));
  assert.equal(calls, 0, "still fits");
  await m.send(s.id, big("c"));
  await m.send(s.id, big("d"));
  assert.ok(calls >= 1, "summarized once turns fell out");
  assert.match(ext.systems.at(-1)!, /Summary of the earlier part[\s\S]*summary #/);
  const before = calls;
  const dropped = historyCut(m.session(s.id).messages).dropped.length;
  await m.send(s.id, "short follow-up");
  if (historyCut(m.session(s.id).messages).dropped.length === dropped) assert.equal(calls, before, "same cut: summary reused");
});

test("other models: a failed summary falls back to the plain history", async () => {
  const ext = new RecordingProvider();
  const m = new SessionManager(mockQuery(), null, { validatePaths: false, sideClassifier: null, external: ext, summarizer: async () => null });
  const s = m.createSession(m.createProject("app", "").id);
  await m.setExternal(s.id, "openai/gpt-demo");
  for (const c of "abcd") await m.send(s.id, c.repeat(18_000));
  assert.doesNotMatch(ext.systems.at(-1)!, /Summary of the earlier part/);
  assert.equal(m.session(s.id).turns.at(-1)!.ok, true);
});
