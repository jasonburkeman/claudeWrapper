// Auto-update for the installed desktop app, from this repo's GitHub releases (electron-updater).
//
// How it works: the installer build writes resources/app-update.yml pointing at
// github.com/jasonburkeman/claudewrapper. The app checks the latest *published* release's
// latest.yml (drafts are ignored), downloads the new installer in the background, checks its
// SHA-512 against latest.yml, and installs it silently when you choose "Restart to update" or the
// next time you quit. It never restarts on its own, so a running chat is never cut off.
//
// Unsigned is fine: electron-updater only checks a code signature when the build sets a
// publisherName, and ours doesn't. What that means in practice: an update is trusted because it
// came from this repo's releases over HTTPS with a matching hash, not because of a certificate.
// Anyone who can publish a release on the repo can ship code to this PC. Signing would not change
// that much for a one-person app; it mainly removes the SmartScreen warning on the first install.
//
// Kept apart from main.cjs, with everything it touches passed in, so test/updater.test.ts can
// drive it with fakes.

const CHECK_AFTER_MS = 15_000;            // first check, once the server is up
const CHECK_EVERY_MS = 6 * 60 * 60_000;   // then every 6 hours

/**
 * deps: {
 *   updater   electron-updater's autoUpdater (or a fake with the same events and methods)
 *   isPackaged  boolean: updates only work in the installed app
 *   version   the running version
 *   settings  { autoUpdate?: boolean } (persisted by main.cjs), save()
 *   note      (line) => void, writes the desktop log
 *   notify    (title, text) => void, a tray balloon
 *   changed   () => void, rebuild the tray menu
 *   beforeInstall  () => Promise<void>, stop the server so the installer can replace its files
 *   timers    { setTimeout, setInterval, clearTimeout, clearInterval } (optional, for tests)
 * }
 */
function createUpdates(deps) {
  const t = deps.timers || { setTimeout, setInterval, clearTimeout, clearInterval };
  const u = deps.updater;
  /** idle | off | checking | downloading | ready | current | error */
  const state = { status: "idle", version: null, percent: 0, error: null, checkedAt: null };
  let first = null;
  let every = null;
  let told = null; // version we already showed a balloon for
  let installing = false;

  const set = (patch) => { Object.assign(state, patch); deps.changed(); };
  const enabled = () => deps.settings.autoUpdate !== false;

  if (u) {
    u.autoDownload = true;
    u.autoInstallOnAppQuit = true;  // a downloaded update goes in the next time you quit
    u.allowPrerelease = false;
    u.allowDowngrade = false;
    u.logger = { info: (m) => deps.note(`update: ${m}`), warn: (m) => deps.note(`update warn: ${m}`), error: (m) => deps.note(`update error: ${m}`), debug: () => {} };
    u.on("checking-for-update", () => set({ status: "checking", error: null }));
    u.on("update-available", (info) => set({ status: "downloading", version: info && info.version, percent: 0 }));
    u.on("update-not-available", () => set({ status: "current", checkedAt: new Date().toISOString() }));
    u.on("download-progress", (p) => { const pct = Math.floor((p && p.percent) || 0); if (pct !== state.percent) set({ percent: pct }); });
    u.on("update-downloaded", (info) => {
      set({ status: "ready", version: info && info.version, percent: 100, checkedAt: new Date().toISOString() });
      if (told !== state.version) {
        told = state.version;
        deps.notify("claudeWrapper update ready", `Version ${state.version} is downloaded. Choose "Restart to update" in the tray menu, or it installs the next time you quit.`);
      }
    });
    u.on("error", (e) => {
      // Offline, GitHub rate limit, no release yet: log it and try again next time. Don't nag.
      const msg = e && e.message ? String(e.message).split("\n")[0].slice(0, 200) : String(e);
      set({ status: state.status === "ready" ? "ready" : "error", error: msg });
    });
  }

  async function check(manual = false) {
    if (!deps.isPackaged || !u) {
      if (manual) deps.notify("claudeWrapper", "Updates work in the installed app only (not when run with npm run desktop).");
      return;
    }
    if (state.status === "checking" || state.status === "downloading" || state.status === "ready") return;
    try {
      await u.checkForUpdates();
      if (manual && state.status === "current") deps.notify("claudeWrapper", `You're on the latest version (${deps.version}).`);
    } catch (e) {
      // The "error" event already recorded it.
      if (manual) deps.notify("claudeWrapper", `Couldn't check for updates: ${state.error || (e && e.message) || e}`);
    }
  }

  function schedule() {
    stop();
    if (!deps.isPackaged || !u || !enabled()) { set({ status: "off" }); return; }
    if (state.status === "off") set({ status: "idle" });
    first = t.setTimeout(() => void check(false), CHECK_AFTER_MS);
    every = t.setInterval(() => void check(false), CHECK_EVERY_MS);
  }
  function stop() {
    if (first) t.clearTimeout(first);
    if (every) t.clearInterval(every);
    first = every = null;
  }

  async function installNow() {
    if (state.status !== "ready" || installing) return;
    installing = true;
    deps.note(`installing update ${state.version}`);
    try {
      await deps.beforeInstall();
    } catch (e) {
      deps.note(`stopping the server before the update failed: ${e && e.message}`);
    }
    // isSilent: the per-user installer runs without its wizard; isForceRunAfter: reopen afterwards.
    u.quitAndInstall(true, true);
  }

  function setEnabled(on) {
    deps.settings.autoUpdate = Boolean(on);
    deps.settings.save();
    schedule();
  }

  /** Tray menu entries. */
  function menu() {
    const label = {
      idle: "Check for updates now",
      off: deps.isPackaged ? "Check for updates now" : "Updates: installed app only",
      checking: "Checking for updates…",
      downloading: `Downloading ${state.version || "update"}… ${state.percent}%`,
      current: "Up to date · check again",
      error: "Update check failed · try again",
      ready: `Restart to update to ${state.version}`,
    }[state.status];
    const items = [];
    if (state.status === "ready") items.push({ label, click: () => void installNow() });
    else items.push({ label, enabled: deps.isPackaged && state.status !== "checking" && state.status !== "downloading", click: () => void check(true) });
    items.push({ label: "Update automatically", type: "checkbox", checked: enabled(), enabled: deps.isPackaged, click: (item) => setEnabled(item.checked) });
    return items;
  }

  return { state, check, schedule, stop, installNow, setEnabled, menu };
}

module.exports = { createUpdates, CHECK_AFTER_MS, CHECK_EVERY_MS };
