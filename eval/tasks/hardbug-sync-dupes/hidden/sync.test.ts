import { test } from "node:test";
import assert from "node:assert/strict";
import { TranscriptSync, type Turn } from "../src/sync.ts";

const turns = (n: number): Turn[] => Array.from({ length: n }, (_, i) => ({ id: `t${i}`, role: i % 2 ? "assistant" : "user", text: `x${i}` }));
const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));

function harness(source: Turn[]) {
  const out: string[] = [];
  const sync = new TranscriptSync({
    read: async () => { await tick(1); return [...source]; },
    // Rendering time varies per turn, like real tool-name lookups.
    render: async (t) => { await tick(((Number(t.id.slice(1)) * 7) % 5) + 1); return t.text; },
    append: (t) => { out.push(t.id); },
  });
  return { sync, out };
}

test("concurrent pulls never duplicate and keep order", async () => {
  const src = turns(6);
  const { sync, out } = harness(src);
  const results = await Promise.all([sync.pull(), sync.pull(), sync.pull()]);
  assert.deepEqual(out, src.map((t) => t.id));
  assert.equal(results.reduce((a, b) => a + b, 0), 6);
});

test("later pulls add only new turns, in order", async () => {
  const src = turns(3);
  const { sync, out } = harness(src);
  await sync.pull();
  src.push(...turns(6).slice(3));
  await Promise.all([sync.pull(), sync.pull()]);
  assert.deepEqual(out, ["t0", "t1", "t2", "t3", "t4", "t5"]);
});

test("a failing render doesn't wedge later pulls", async () => {
  const src = turns(2);
  let fail = true;
  const out: string[] = [];
  const sync = new TranscriptSync({
    read: async () => [...src],
    render: async (t) => { if (fail && t.id === "t1") throw new Error("boom"); return t.text; },
    append: (t) => { out.push(t.id); },
  });
  await assert.rejects(sync.pull());
  fail = false;
  await sync.pull();
  assert.deepEqual(out, ["t0", "t1"]);
});
