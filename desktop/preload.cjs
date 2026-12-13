// Runs in the page, isolated from it. Gives the UI exactly one desktop action: open the Claude Code sign-in.
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("cwDesktop", {
  signIn: () => ipcRenderer.send("cw:sign-in"),
});
