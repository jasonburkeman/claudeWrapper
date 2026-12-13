// Quick-launch hotkey and Windows notifications for the desktop app (roadmap item 5).
// Kept apart from main.cjs, with Electron passed in, so test/desktop-shell.test.ts can use fakes.
//
// Hotkey: a global shortcut (default Ctrl+Shift+Space) brings the window up with the cursor in the
// chat box, from any app; pressed again while the window is in front, it hides it to the tray.
// If another app already owns the key, registering fails: the tray says so and you can pick another.
//
// Notifications: the page decides what's worth telling (a reply finished, a stop, a question card
// waiting, a spend cap) and only while the window isn't in front; this side shows the Windows
// notification and, when clicked, opens the window on that chat.

const HOTKEYS = ["Ctrl+Shift+Space", "Ctrl+Alt+C", "Ctrl+Shift+K"];
const DEFAULT_HOTKEY = HOTKEYS[0];

function createShell(deps) {
  // deps: { globalShortcut, Notification, settings: {hotkey?, notify?, save()}, getWindow(), showWindow(), send(channel, payload), note(line), changed() }
  const state = { hotkey: null, hotkeyError: null };

  function toggle() {
    const w = deps.getWindow();
    if (w && w.isVisible() && w.isFocused()) { w.hide(); return; }
    deps.showWindow();
    deps.send("cw:focus-composer", {});
  }

  function applyHotkey() {
    if (state.hotkey) { try { deps.globalShortcut.unregister(state.hotkey); } catch { /* already gone */ } }
    state.hotkey = null;
    state.hotkeyError = null;
    const want = deps.settings.hotkey === undefined ? DEFAULT_HOTKEY : deps.settings.hotkey;
    if (!want) { deps.changed(); return; }
    let ok = false;
    // Electron accepts "Ctrl" as short for Control in accelerators.
    try { ok = deps.globalShortcut.register(want, toggle); } catch (e) { deps.note(`hotkey ${want}: ${e.message}`); }
    if (ok) { state.hotkey = want; deps.note(`hotkey ${want} ready`); }
    else { state.hotkeyError = `${want} is taken by another app`; deps.note(`hotkey ${want} could not be registered (another app has it)`); }
    deps.changed();
  }

  function setHotkey(key) {
    deps.settings.hotkey = key || "";
    deps.settings.save();
    applyHotkey();
  }

  const notifyOn = () => deps.settings.notify !== false;

  /** From the page: { title, body, sessionId?, projectId? }. Returns true when shown. */
  function notify(p) {
    if (!notifyOn() || !p || typeof p.title !== "string") return false;
    const w = deps.getWindow();
    if (w && w.isVisible() && w.isFocused()) return false; // you're looking at it already
    if (!deps.Notification.isSupported()) return false;
    const n = new deps.Notification({ title: p.title.slice(0, 120), body: String(p.body ?? "").slice(0, 300), silent: false });
    n.on("click", () => {
      deps.showWindow();
      if (typeof p.sessionId === "string") deps.send("cw:open-session", { sessionId: p.sessionId, projectId: typeof p.projectId === "string" ? p.projectId : null });
    });
    n.show();
    return true;
  }

  function setNotify(on) {
    deps.settings.notify = Boolean(on);
    deps.settings.save();
    deps.changed();
  }

  function menu() {
    const current = deps.settings.hotkey === undefined ? DEFAULT_HOTKEY : deps.settings.hotkey;
    const label = state.hotkeyError ? `Quick-open hotkey (${state.hotkeyError})` : current ? `Quick-open hotkey: ${current}` : "Quick-open hotkey: off";
    return [
      { label, submenu: [...HOTKEYS.map((k) => ({ label: k, type: "radio", checked: current === k, click: () => setHotkey(k) })), { label: "Off", type: "radio", checked: !current, click: () => setHotkey("") }] },
      { label: "Notifications when Claude finishes or asks", type: "checkbox", checked: notifyOn(), click: (i) => setNotify(i.checked) },
    ];
  }

  function dispose() {
    if (state.hotkey) { try { deps.globalShortcut.unregister(state.hotkey); } catch { /* quitting */ } }
    state.hotkey = null;
  }

  return { state, applyHotkey, setHotkey, notify, setNotify, toggle, menu, dispose };
}

module.exports = { createShell, HOTKEYS, DEFAULT_HOTKEY };
