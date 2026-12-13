import { test } from "node:test";
import assert from "node:assert/strict";
import { exportFileName, toMarkdown } from "../src/export.ts";
import { SessionManager } from "../src/manager.ts";
import { mockQuery, mockSettings } from "../src/mock.ts";
import { startServer } from "../src/server.ts";

mockSettings.delayMs = 0;

test("exportFileName is safe on Windows", () => {
  assert.equal(exportFileName('Fix: "login" <bug>/\\ now...', "2026-12-13T10:00:00Z", "md"), "Fix login bug now 2026-12-13.md");
  assert.equal(exportFileName("???", "2026-12-13T10:00:00Z", "json"), "chat 2026-12-13.json");
});

test("toMarkdown: header, messages with model/effort/cost, steps, switches, attachments, notes", () => {
  const at = "2026-12-13T10:00:00.000Z";
  const md = toMarkdown({
    id: "s", title: "Fix login", createdAt: at, costUSD: 0.0123,
    turns: [{ at, tier: 1, effort: "medium", costUSD: 0.0123 }],
    messages: [
      { role: "user", text: "why does login fail?", at, attachments: [{ name: "err.log", kind: "text", size: 2048 }] },
      { role: "system", text: "Switched", at, switch: { from: 0, to: 1, by: "auto", why: "harder than it looked" } },
      { role: "assistant", text: "The token expired.", at, tier: 1, effort: "medium", costUSD: 0.0123, steps: ["Read auth.ts"] },
      { role: "system", text: "Spend now", at, ask: { answer: "ok", options: [{ id: "ok", label: "Approve" }] } },
      { role: "system", text: "Force stopped\nby user", at },
    ],
  }, { name: "app" }, { transcriptsSaved: true, now: new Date(at) });
  assert.match(md, /^# Fix login\n\n- Project: app\n- Started: 2026-12-13 10:00 UTC\n/);
  assert.match(md, /Turns: 1 · Models: Sonnet 5\.5 · Cost: \$0\.0123/);
  assert.match(md, /## You · 2026-12-13 10:00 UTC\n\nwhy does login fail\?\n\nAttached: err\.log \(text, 2 KB\)/);
  assert.match(md, /> Model up: Haiku 5\.5 → Sonnet 5\.5 \(Auto: harder than it looked\)/);
  assert.match(md, /## Sonnet 5\.5 \(medium · \$0\.0123\)[^\n]*\n\n<details><summary>1 step<\/summary>\n\n- Read auth\.ts\n\n<\/details>\n\nThe token expired\./);
  assert.match(md, /> Question: Spend now · Answer: Approve/);
  assert.match(md, /> Force stopped\n> by user/);
});

test("toMarkdown: lost messages are explained and turns listed", () => {
  const at = "2026-12-13T10:00:00.000Z";
  const md = toMarkdown({ id: "s", title: "t", createdAt: at, costUSD: 1, messages: [], turns: [{ at, tier: 2, effort: "high", costUSD: 1 }] }, { name: "app" }, { transcriptsSaved: false });
  assert.match(md, /doesn't save transcripts/);
  assert.match(md, /\| 2026-12-13 10:00 UTC \| Opus 5\.5 \| high \| \$1\.00 \|/);
});

test("server: export downloads as a file, md and json, token required", async () => {
  const srv = await startServer({ port: 0, demo: true, storePath: null });
  try {
    const st = await (await fetch(new URL("/api/state", srv.url), { headers: { "x-cw-token": srv.token } })).json() as any;
    const s = st.sessions.find((x: any) => x.title === "Rotate JWT signing keys");
    const md = await fetch(new URL(`/api/sessions/${s.id}/export?format=md&token=${srv.token}`, srv.url));
    assert.equal(md.status, 200);
    assert.match(md.headers.get("content-type")!, /^text\/markdown/);
    assert.match(md.headers.get("content-disposition")!, /^attachment; filename\*=UTF-8''Rotate%20JWT%20signing%20keys%20\d{4}-\d\d-\d\d\.md$/);
    assert.match(await md.text(), /^# Rotate JWT signing keys/);
    const js = await fetch(new URL(`/api/sessions/${s.id}/export?format=json&token=${srv.token}`, srv.url));
    const body = await js.json() as any;
    assert.equal(body.format, "claudewrapper-chat");
    assert.equal(body.session.id, s.id);
    assert.ok(body.session.turns.length > 0);
    assert.equal((await fetch(new URL(`/api/sessions/${s.id}/export`, srv.url))).status, 401);
  } finally {
    await srv.close();
  }
});
