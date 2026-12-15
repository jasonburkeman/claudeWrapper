// Runs in the page, isolated from it. Gives the UI a few desktop actions: open the Claude Code
// sign-in, follow the Light / Dark / System theme, show a Windows notification, and hear when the hotkey or a notification click wants
// the chat box or a chat opened. Nothing else of Electron or Node reaches the page.
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("cwDesktop", {
  signIn: () => ipcRenderer.send("cw:sign-in"),
  setTheme: (t) => ipcRenderer.send("cw:theme", ["light", "dark", "system"].includes(t) ? t : "system"),
  notify: (p) => ipcRenderer.send("cw:notify", { title: String(p?.title ?? ""), body: String(p?.body ?? ""), sessionId: p?.sessionId ? String(p.sessionId) : null, projectId: p?.projectId ? String(p.projectId) : null }),
  onFocusComposer: (cb) => ipcRenderer.on("cw:focus-composer", () => cb()),
  onOpenSession: (cb) => ipcRenderer.on("cw:open-session", (_e, d) => cb({ sessionId: String(d?.sessionId ?? ""), projectId: d?.projectId ? String(d.projectId) : null })),
});
