import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";

const require = createRequire(import.meta.url);
const { createShell, DEFAULT_HOTKEY } = require("../desktop/shell.cjs") as { createShell: (d: unknown) => any; DEFAULT_HOTKEY: string };

function setup(over: { taken?: string[]; supported?: boolean; settings?: Record<string, unknown> } = {}) {
  const registered = new Map<string, () => void>();
  const shown: any[] = [];
  const sent: [string, unknown][] = [];
  const win = { visible: true, focused: false, hidden: 0, isVisible() { return this.visible; }, isFocused() { return this.focused; }, hide() { this.hidden++; this.visible = false; } };
  class FakeNote extends EventEmitter { constructor(public o: any) { super(); } show() { shown.push(this); } static isSupported() { return over.supported !== false; } }
  const settings: any = { saved: 0, save() { this.saved++; }, ...over.settings };
  const shell = createShell({
    globalShortcut: { register: (k: string, fn: () => void) => { if (over.taken?.includes(k)) return false; registered.set(k, fn); return true; }, unregister: (k: string) => registered.delete(k) },
    Notification: FakeNote, settings, getWindow: () => win, showWindow: () => { win.visible = true; win.focused = true; },
    send: (c: string, p: unknown) => sent.push([c, p]), note: () => {}, changed: () => {},
  });
  return { shell, registered, shown, sent, win, settings };
}

test("hotkey: Ctrl+Shift+Space by default; opens the window with the chat box focused, hides it when in front", () => {
  const { shell, registered, sent, win } = setup();
  shell.applyHotkey();
  assert.equal(DEFAULT_HOTKEY, "Ctrl+Shift+Space");
  assert.deepEqual([...registered.keys()], ["Ctrl+Shift+Space"]);
  win.visible = false;
  registered.get("Ctrl+Shift+Space")!();
  assert.equal(win.visible, true);
  assert.deepEqual(sent, [["cw:focus-composer", {}]]);
  registered.get("Ctrl+Shift+Space")!();
  assert.equal(win.hidden, 1, "pressed again while in front: back to the tray");
});

test("hotkey: taken by another app is reported; picking another or Off re-registers and saves", () => {
  const { shell, registered, settings } = setup({ taken: ["Ctrl+Shift+Space"] });
  shell.applyHotkey();
  assert.equal(registered.size, 0);
  assert.match(shell.menu()[0].label, /taken by another app/);
  const pick = shell.menu()[0].submenu.find((x: any) => x.label === "Ctrl+Alt+C");
  pick.click();
  assert.deepEqual([...registered.keys()], ["Ctrl+Alt+C"]);
  assert.equal(settings.hotkey, "Ctrl+Alt+C");
  assert.equal(settings.saved, 1);
  shell.menu()[0].submenu.find((x: any) => x.label === "Off").click();
  assert.equal(registered.size, 0);
  assert.equal(shell.menu()[0].label, "Quick-open hotkey: off");
  shell.applyHotkey();
  assert.equal(registered.size, 0, "Off stays off after a restart");
});

test("notifications: shown only when the window isn't in front; click opens that chat; can be turned off", () => {
  const { shell, shown, sent, win } = setup();
  win.focused = true;
  assert.equal(shell.notify({ title: "Claude finished", body: "x", sessionId: "s1", projectId: "p1" }), false);
  win.focused = false;
  assert.equal(shell.notify({ title: "Claude finished in app", body: "Fix login: done", sessionId: "s1", projectId: "p1" }), true);
  assert.equal(shown[0].o.title, "Claude finished in app");
  shown[0].emit("click");
  assert.deepEqual(sent.at(-1), ["cw:open-session", { sessionId: "s1", projectId: "p1" }]);
  assert.equal(shell.notify({ title: 42 }), false, "bad payloads are ignored");
  shell.menu()[1].click({ checked: false });
  assert.equal(shell.notify({ title: "again" }), false);
});

test("preload exposes only the five desktop actions", () => {
  const src = readFileSync(new URL("../desktop/preload.cjs", import.meta.url), "utf8");
  const keys = [...src.matchAll(/^\s{2}(\w+):/gm)].map((m) => m[1]);
  assert.deepEqual(keys, ["signIn", "setTheme", "notify", "onFocusComposer", "onOpenSession"]);
  // setTheme only ever sends one of the three known values.
  assert.match(src, /\["light", "dark", "system"\]\.includes\(t\) \? t : "system"/);
  assert.doesNotMatch(src, /require\("(fs|child_process|node:)/);
});

test("theme IPC only accepts our page and the three known themes", () => {
  const src = readFileSync(new URL("../desktop/main.cjs", import.meta.url), "utf8");
  assert.match(src, /ipcMain\.on\("cw:theme", \(e, t\) => \{\r?\n\s+if \(!fromOurPage\(e\) \|\| !THEMES\.includes\(t\)\) return;/);
  assert.match(src, /const THEMES = \["light", "dark", "system"\];/);
});
