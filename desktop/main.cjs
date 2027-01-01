// claudeWrapper desktop app (Electron). It runs the same local server as `npm start` (dist/cli.js serve)
// as a child process, shows the same web UI in its own window, and lives in the tray.
// Nothing here talks to the internet itself; the server keeps all its own checks (127.0.0.1 only,
// Host header, per-run page token).
const { app, BrowserWindow, Tray, Menu, nativeImage, shell, dialog, ipcMain, globalShortcut, Notification, nativeTheme } = require("electron");
const { fork, spawn } = require("node:child_process");
const { createRequire } = require("node:module");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { createUpdates } = require("./updater.cjs");
const { createShell } = require("./shell.cjs");

const PORT = Number(process.env.CW_PORT || 4317);
const ROOT = app.getAppPath();
const CLI = path.join(ROOT, "dist", "cli.js");
const ICON = path.join(__dirname, "icon.png");
const TRAY_ICON = path.join(__dirname, "tray.png");
const DATA = app.getPath("userData");
const LOG_DIR = path.join(DATA, "logs");
const LOG = path.join(LOG_DIR, "server.log");
const SETTINGS = path.join(DATA, "settings.json");
const startHidden = process.argv.includes("--hidden");

let win = null;
let tray = null;
let server = null;          // the child process, when this app started the server
let serverUrl = null;
let serverMode = null;      // "live" | "demo" | "attached"
let quitting = false;
let restarting = false;
let toldAboutTray = false;

// ---------- small helpers ----------
function readJson(file, fallback) {
  // Strip a UTF-8 BOM: Notepad and PowerShell 5's Set-Content -Encoding utf8 add one, and
  // JSON.parse rejects it, which used to reset every setting to its default.
  try { return { ...fallback, ...JSON.parse(fs.readFileSync(file, "utf8").replace(/^﻿/, "")) }; } catch { return { ...fallback }; }
}
function writeJson(file, value) {
  try { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(value, null, 2)); } catch { /* best effort */ }
}
const settings = readJson(SETTINGS, { mode: "live", bounds: null, maximized: false, toldAboutTray: false, autoUpdate: true });
toldAboutTray = settings.toldAboutTray;
const saveSettings = () => writeJson(SETTINGS, settings);

function openLog() {
  fs.mkdirSync(LOG_DIR, { recursive: true });
  try { if (fs.statSync(LOG).size > 5 * 1024 * 1024) fs.renameSync(LOG, `${LOG}.old`); } catch { /* no log yet */ }
  return fs.createWriteStream(LOG, { flags: "a" });
}
const log = openLog();
const note = (line) => log.write(`[${new Date().toISOString()}] [desktop] ${line}\n`);

/** What is already listening on our port: "free", "claudewrapper" (another copy, e.g. `npm start`) or "other". */
function probePort() {
  return new Promise((done) => {
    const req = http.get({ host: "127.0.0.1", port: PORT, path: "/", headers: { Host: `127.0.0.1:${PORT}` }, timeout: 1500 }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c) => { if (body.length < 4000) body += c; });
      res.on("end", () => done(body.includes("window.CW") ? "claudewrapper" : "other"));
    });
    req.on("timeout", () => { req.destroy(); done("other"); });
    req.on("error", (e) => done(e.code === "ECONNREFUSED" ? "free" : "other"));
  });
}

function claudeExe() {
  try {
    const req = createRequire(path.join(ROOT, "package.json"));
    const exe = path.join(path.dirname(req.resolve("@anthropic-ai/claude-agent-sdk-win32-x64/package.json")), "claude.exe");
    return fs.existsSync(exe) ? exe : null;
  } catch { return null; }
}

// ---------- updates (desktop/updater.cjs) ----------
function loadUpdater() {
  if (!app.isPackaged) return null; // `npm run desktop` has no app-update.yml; nothing to update
  try { return require("electron-updater").autoUpdater; } catch (e) { note(`electron-updater not available: ${e.message}`); return null; }
}
const updates = createUpdates({
  updater: loadUpdater(),
  isPackaged: app.isPackaged,
  version: app.getVersion(),
  settings: { get autoUpdate() { return settings.autoUpdate; }, set autoUpdate(v) { settings.autoUpdate = v; }, save: saveSettings },
  note,
  notify: (title, content) => { if (tray) tray.displayBalloon({ iconType: "info", title, content }); },
  changed: () => refreshTray(),
  beforeInstall: () => { quitting = true; return stopServer(); },
});

// ---------- hotkey and notifications (desktop/shell.cjs) ----------
const desk = createShell({
  globalShortcut, Notification,
  settings: {
    get hotkey() { return settings.hotkey; }, set hotkey(v) { settings.hotkey = v; },
    get notify() { return settings.notify; }, set notify(v) { settings.notify = v; },
    save: saveSettings,
  },
  getWindow: () => win,
  showWindow: () => showWindow(),
  send: (channel, payload) => { if (win && serverUrl && win.webContents.getURL().startsWith(serverUrl)) win.webContents.send(channel, payload); },
  note,
  changed: () => refreshTray(),
});
const fromOurPage = (e) => serverUrl && e.senderFrame && e.senderFrame.url.startsWith(serverUrl);
ipcMain.on("cw:notify", (e, p) => { if (fromOurPage(e)) desk.notify(p); });
// The page's Light / Dark / System pick also drives the Windows title bar and the window's blank
// background, and is remembered so the next launch opens in the right colour before the page loads.
const THEMES = ["light", "dark", "system"];
nativeTheme.themeSource = THEMES.includes(settings.theme) ? settings.theme : "system";
const windowBg = () => (nativeTheme.shouldUseDarkColors ? "#151513" : "#f7f6f3");
ipcMain.on("cw:theme", (e, t) => {
  if (!fromOurPage(e) || !THEMES.includes(t)) return;
  nativeTheme.themeSource = t;
  if (win) win.setBackgroundColor(windowBg());
  if (settings.theme !== t) { settings.theme = t; saveSettings(); }
});

// ---------- the server ----------
async function startServer() {
  const found = await probePort();
  if (found === "claudewrapper") {
    // `npm start` / `npm run live` is already running. Two servers would both write state.json, so use it.
    serverMode = "attached";
    serverUrl = `http://127.0.0.1:${PORT}/`;
    note(`a claudeWrapper server is already running on port ${PORT}; using it`);
    return;
  }
  if (found === "other") {
    serverMode = null;
    throw new Error(`Port ${PORT} is in use by another program, so claudeWrapper can't start its server.`);
  }
  const mode = settings.mode === "demo" ? "demo" : "live";
  note(`starting server (${mode}) on port ${PORT}`);
  const child = fork(CLI, ["serve", "--no-open", "--port", String(PORT), `--${mode}`], {
    cwd: os.homedir(),
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: "1",   // run electron.exe as plain Node; cli.ts removes it again for Claude's own programs
      CW_DESKTOP: "1",
      CW_LOGIN_HINT: "Sign in now",
    },
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    windowsHide: true,
  });
  server = child;
  child.stdout.on("data", (d) => log.write(d));
  child.stderr.on("data", (d) => log.write(d));
  const ready = new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("The server didn't start within 60 seconds.")), 60_000);
    child.on("message", (m) => {
      if (m && m.type === "ready") { clearTimeout(t); serverUrl = m.url; serverMode = m.demo ? "demo" : "live"; resolve(); }
    });
    child.once("exit", (code) => { clearTimeout(t); reject(new Error(`The server stopped while starting (exit ${code}).`)); });
  });
  child.on("exit", (code, signal) => {
    note(`server exited (code ${code}, signal ${signal})`);
    if (server === child) server = null;
    if (!quitting && !restarting && serverMode !== null) void serverDied(code);
  });
  await ready;
  note(`server ready at ${serverUrl}`);
}

/** Ask the server to save and stop; force it after 10 seconds. */
function stopServer() {
  const child = server;
  if (!child) return Promise.resolve();
  return new Promise((done) => {
    const t = setTimeout(() => { note("server didn't stop in 10s; killing it"); child.kill(); }, 10_000);
    child.once("exit", () => { clearTimeout(t); done(); });
    try { child.send("shutdown"); } catch { child.kill(); }
  });
}

async function restartServer() {
  if (serverMode === "attached") return;
  restarting = true;
  try {
    showLoading("Restarting claudeWrapper…");
    await stopServer();
    await startServer();
    loadApp();
  } catch (e) {
    showError(e);
  } finally {
    restarting = false;
    refreshTray();
  }
}

async function serverDied(code) {
  serverMode = null;
  refreshTray();
  showWindow();
  const r = await dialog.showMessageBox(win, {
    type: "error",
    title: "claudeWrapper",
    message: "The claudeWrapper server stopped unexpectedly.",
    detail: `Exit code ${code}. The log may say why.`,
    buttons: ["Restart", "Open log", "Quit"],
    defaultId: 0,
  });
  if (r.response === 0) return restartServer();
  if (r.response === 1) { shell.openPath(LOG); showError(new Error("The server is stopped. Use the tray icon to restart it.")); return; }
  app.quit();
}

// ---------- sign-in ----------
function signIn() {
  const exe = claudeExe();
  if (!exe) { dialog.showErrorBox("claudeWrapper", "Couldn't find the copy of Claude Code that comes with the app. Reinstall claudeWrapper."); return; }
  note("opening Claude Code sign-in");
  // A console window of its own, so the sign-in's messages are visible. cmd strips the outer quotes.
  const p = spawn("cmd.exe", ["/d", "/c", `""${exe}" auth login & echo. & echo You can close this window. & pause"`], {
    detached: true, windowsHide: false, windowsVerbatimArguments: true, stdio: "ignore",
    env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined },
  });
  p.on("exit", () => { note("sign-in window closed"); if (win && serverUrl) win.webContents.reload(); });
  p.on("error", (e) => dialog.showErrorBox("claudeWrapper", `Couldn't open the sign-in window: ${e.message}`));
}
ipcMain.on("cw:sign-in", (e) => { if (serverUrl && e.senderFrame && e.senderFrame.url.startsWith(serverUrl)) signIn(); });

// ---------- window ----------
function page(title, body) {
  const html = `<!doctype html><meta charset="utf-8"><title>claudeWrapper</title>
<body style="font:15px 'Segoe UI',sans-serif;background:#f7f7f9;color:#1d1d22;display:flex;align-items:center;justify-content:center;height:100vh;margin:0">
<div style="max-width:520px;text-align:center"><h2 style="font-weight:600">${title}</h2><p style="color:#6b6b75">${body}</p></div>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
function showLoading(text) { if (win) win.loadURL(page(esc(text), "")); }
function showError(e) {
  note(`error: ${e.message}`);
  if (win) win.loadURL(page("claudeWrapper couldn't start", `${esc(e.message)}<br><br>Right-click the tray icon to restart, or open the log: ${esc(LOG)}`));
}
function loadApp() { if (win && serverUrl) win.loadURL(serverUrl); }

function createWindow() {
  const b = settings.bounds || { width: 1360, height: 900 };
  win = new BrowserWindow({
    ...b,
    minWidth: 760,
    minHeight: 520,
    title: "claudeWrapper",
    icon: ICON,
    show: false,
    autoHideMenuBar: true,
    backgroundColor: windowBg(),
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: true,
    },
  });
  if (settings.maximized) win.maximize();
  win.once("ready-to-show", () => { if (!startHidden) win.show(); });

  // Only the local server's pages load in this window; every other link opens in the normal browser.
  const isOurs = (url) => serverUrl && url.startsWith(serverUrl);
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url) && !isOurs(url)) shell.openExternal(url);
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (e, url) => {
    if (isOurs(url) || url.startsWith("data:")) return;
    e.preventDefault();
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
  });
  win.webContents.session.setPermissionRequestHandler((wc, permission, cb, details) => {
    const ok = isOurs(details.requestingUrl || wc.getURL()) && ["clipboard-sanitized-write", "clipboard-read", "notifications"].includes(permission);
    cb(ok);
  });
  win.webContents.on("page-title-updated", (e) => e.preventDefault());

  const remember = () => {
    if (!win || win.isMinimized()) return;
    settings.maximized = win.isMaximized();
    if (!settings.maximized) settings.bounds = win.getBounds();
    saveSettings();
  };
  win.on("resize", remember);
  win.on("move", remember);

  // Closing the window keeps claudeWrapper running in the tray, like Claude Desktop. Quit is in the tray menu.
  win.on("close", (e) => {
    if (quitting) return;
    e.preventDefault();
    win.hide();
    if (!toldAboutTray && tray) {
      toldAboutTray = settings.toldAboutTray = true;
      saveSettings();
      tray.displayBalloon({ iconType: "info", title: "claudeWrapper is still running", content: "It's in the tray, so running chats keep going. Right-click the icon and choose Quit to stop it." });
    }
  });
}

function showWindow() {
  if (!win) createWindow();
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

// ---------- tray and menus ----------
function loginItem() {
  try { return app.getLoginItemSettings({ args: ["--hidden"] }).openAtLogin; } catch { return false; }
}
function refreshTray() {
  if (!tray) return;
  const modeText = serverMode === "live" ? "Live (real Claude, real cost)" : serverMode === "demo" ? "Demo (simulated, no cost)"
    : serverMode === "attached" ? `Using the server already running on port ${PORT}` : "Server stopped";
  tray.setToolTip(`claudeWrapper · ${serverMode ?? "stopped"}`);
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: "Open claudeWrapper", click: showWindow },
    { label: modeText, enabled: false },
    { type: "separator" },
    { label: "Sign in to Claude Code…", click: signIn },
    {
      label: "Mode", enabled: serverMode !== "attached", submenu: [
        { label: "Live", type: "radio", checked: settings.mode !== "demo", click: () => setMode("live") },
        { label: "Demo (sample data, no cost)", type: "radio", checked: settings.mode === "demo", click: () => setMode("demo") },
      ],
    },
    { label: "Restart server", enabled: serverMode !== "attached", click: () => void restartServer() },
    { type: "separator" },
    {
      label: "Start with Windows", type: "checkbox", checked: loginItem(), enabled: app.isPackaged,
      click: (item) => { app.setLoginItemSettings({ openAtLogin: item.checked, args: ["--hidden"] }); refreshTray(); },
    },
    { label: "Open log folder", click: () => shell.openPath(LOG_DIR) },
    { type: "separator" },
    ...desk.menu(),
    { type: "separator" },
    ...updates.menu(),
    { label: `Version ${app.getVersion()}`, enabled: false },
    { type: "separator" },
    { label: "Quit claudeWrapper", click: () => app.quit() },
  ]));
}
function setMode(mode) {
  if (settings.mode === mode) return;
  settings.mode = mode;
  saveSettings();
  void restartServer();
}

function appMenu() {
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: "File", submenu: [{ label: "Close window", accelerator: "Ctrl+W", click: () => win && win.close() }, { label: "Quit claudeWrapper", accelerator: "Ctrl+Q", click: () => app.quit() }] },
    { role: "editMenu" },
    { label: "View", submenu: [{ role: "reload" }, { role: "forceReload" }, { type: "separator" }, { role: "resetZoom" }, { role: "zoomIn" }, { role: "zoomOut" }, { type: "separator" }, { role: "togglefullscreen" }, { role: "toggleDevTools" }] },
    { label: "Help", submenu: [{ label: "Open log folder", click: () => shell.openPath(LOG_DIR) }, { label: "Check for updates", enabled: app.isPackaged, click: () => void updates.check(true) }, { label: `Version ${app.getVersion()}`, enabled: false }] },
  ]));
}

// ---------- start-up ----------
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => showWindow());
  app.setAppUserModelId("com.jasonburkeman.claudewrapper");

  app.whenReady().then(async () => {
    appMenu();
    tray = new Tray(nativeImage.createFromPath(TRAY_ICON));
    tray.on("click", showWindow);
    refreshTray();
    createWindow();
    showLoading("Starting claudeWrapper…");
    try {
      await startServer();
      loadApp();
    } catch (e) {
      showError(e);
      if (startHidden) showWindow();
    }
    refreshTray();
    updates.schedule();
    desk.applyHotkey();
  });

  app.on("before-quit", (e) => {
    if (quitting) return;
    quitting = true;
    if (!server) return;
    e.preventDefault();
    note("quitting: stopping server");
    stopServer().finally(() => app.quit());
  });
  app.on("window-all-closed", () => { /* stay in the tray */ });
  app.on("will-quit", () => desk.dispose());
}
