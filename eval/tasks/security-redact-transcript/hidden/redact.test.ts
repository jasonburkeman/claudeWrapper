import { test } from "node:test";
import assert from "node:assert/strict";
import { Transcript } from "../src/transcript.ts";
import { MemoryStore } from "../src/store.ts";
import type { Turn } from "../src/types.ts";

const save = (turn: Turn) => {
  const store = new MemoryStore();
  new Transcript(store).saveTurn("s1", turn);
  return store.lines.map((l) => l.line).join("\n");
};

// Made-up keys, assembled at run time so secret scanners don't flag this file as a leak.
const j = (...p: string[]) => p.join("");
const KEYS = [
  j("sk-", "ant-", "api03-", "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_abcdEFGH"),
  j("sk-", "proj-", "Zx9Yw8Vu7Ts6Rq5Po4Nm3Lk2Ji1Hg0FeDcBa"),
  j("sk-", "or-", "v1-", "0123456789abcdef".repeat(4)),
  j("gh", "p_", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"),
  j("github", "_pat_", "11ABCDEFG0123456789_", "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUV"),
  j("AKIA", "IOSFODNN7EXAMPLE"),
];

test("keys and tokens in chat text are redacted", () => {
  for (const k of KEYS) {
    const out = save({ role: "user", text: `here is my key ${k} thanks` });
    assert.ok(!out.includes(k), k);
    assert.match(out, /\[redacted\]/);
    assert.match(out, /here is my key/);
  }
});

test("Bearer tokens are redacted", () => {
  const out = save({ role: "assistant", text: "", results: ["curl -H 'Authorization: Bearer abc.def-ghi_123456789xyz' https://x.test"] });
  assert.ok(!out.includes("abc.def-ghi_123456789xyz"));
  assert.match(out, /Bearer \[redacted\]/);
});

test("env lines keep the name and lose the value", () => {
  const out = save({ role: "assistant", text: "", results: ["PATH=/usr/bin\nOPENROUTER_API_KEY=or-secret-value-123\nGH_TOKEN=plainvalue999\nHOME=/home/me"] });
  assert.ok(!out.includes("or-secret-value-123"));
  assert.ok(!out.includes("plainvalue999"));
  assert.match(out, /OPENROUTER_API_KEY=\[redacted\]/);
  assert.match(out, /PATH=\/usr\/bin/);
  assert.match(out, /HOME=\/home\/me/);
});

test("secret-named fields in tool inputs are redacted at any depth", () => {
  const out = save({ role: "assistant", text: "", tools: [{ name: "http", input: { url: "https://x.test", headers: { "X-Api-Key": "k-111" }, body: { user: { password: "hunter2", profile: { apiKey: "k-222", token: "t-333" } } }, list: [{ client_secret: "s-444" }] } }] });
  for (const v of ["hunter2", "k-111", "k-222", "t-333", "s-444"]) assert.ok(!out.includes(v), v);
  assert.match(out, /https:\/\/x\.test/);
  assert.match(out, /"user"/);
});

test("ordinary text is unchanged", () => {
  const text = "how many tokens did that turn use? commit 3f2a9c1e8b7d6f5a4c3b2a1908f7e6d5c4b3a291 and id 123e4567-e89b-12d3-a456-426614174000; sk is short for sketch; token count 1234";
  const out = save({ role: "user", text });
  assert.equal(JSON.parse(out).text, text);
});

test("the caller's turn object isn't changed", () => {
  const turn: Turn = { role: "user", text: `key ${KEYS[0]}`, tools: [{ name: "x", input: { password: "hunter2" } }] };
  const copy = JSON.parse(JSON.stringify(turn));
  save(turn);
  assert.deepEqual(turn, copy);
});

test("notes are redacted too", () => {
  const store = new MemoryStore();
  new Transcript(store).saveNote("s1", `Claude Code failed: invalid x-api-key ${KEYS[0]}`);
  assert.ok(!store.lines[0]!.line.includes(KEYS[0]!));
  assert.match(store.lines[0]!.line, /\[redacted\]/);
});
