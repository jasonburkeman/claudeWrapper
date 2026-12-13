import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createUpdates, CHECK_AFTER_MS, CHECK_EVERY_MS } = require("../desktop/updater.cjs") as {
  createUpdates: (deps: unknown) => {
    state: { status: string; version: string | null; percent: number; error: string | null };
    check: (manual?: boolean) => Promise<void>; schedule: () => void; stop: () => void; installNow: () => Promise<void>;
    setEnabled: (on: boolean) => void; menu: () => { label?: string; enabled?: boolean; checked?: boolean; click?: (i: { checked: boolean }) => void }[];
  };
  CHECK_AFTER_MS: number; CHECK_EVERY_MS: number;
};

class FakeUpdater extends EventEmitter {
  autoDownload = false; autoInstallOnAppQuit = false; allowPrerelease = true; allowDowngrade = true; logger: unknown = null;
  checks = 0; installs: [boolean, boolean][] = [];
  next: (u: FakeUpdater) => void = (u) => { u.emit("checking-for-update"); u.emit("update-not-available", { version: "0.2.0" }); };
  async checkForUpdates() { this.checks++; this.next(this); return null; }
  quitAndInstall(silent: boolean, runAfter: boolean) { this.installs.push([silent, runAfter]); }
}

function setup(over: Record<string, unknown> = {}) {
  const u = new FakeUpdater();
  const log: string[] = [], balloons: string[] = [], order: string[] = [];
  const timers: { kind: string; ms: number; fn: () => void }[] = [];
  const settings = { autoUpdate: true as boolean | undefined, saved: 0, save() { this.saved++; } };
  const up = createUpdates({
    updater: u, isPackaged: true, version: "0.2.0", settings,
    note: (l: string) => log.push(l), notify: (t: string, x: string) => balloons.push(`${t}: ${x}`), changed: () => {},
    beforeInstall: async () => { order.push("stop server"); },
    timers: {
      setTimeout: (fn: () => void, ms: number) => { const x = { kind: "once", ms, fn }; timers.push(x); return x; },
      setInterval: (fn: () => void, ms: number) => { const x = { kind: "every", ms, fn }; timers.push(x); return x; },
      clearTimeout: (x: unknown) => { const i = timers.indexOf(x as never); if (i >= 0) timers.splice(i, 1); },
      clearInterval: (x: unknown) => { const i = timers.indexOf(x as never); if (i >= 0) timers.splice(i, 1); },
    },
    ...over,
  });
  const orig = u.quitAndInstall.bind(u);
  u.quitAndInstall = (a, b) => { order.push("install"); orig(a, b); };
  return { u, up, log, balloons, timers, settings, order };
}

test("updater: safe defaults on the real updater object", () => {
  const { u } = setup();
  assert.equal(u.autoDownload, true);
  assert.equal(u.autoInstallOnAppQuit, true);
  assert.equal(u.allowPrerelease, false);
  assert.equal(u.allowDowngrade, false);
});

test("updater: checks 15 s after start and every 6 hours; turning it off clears both", () => {
  const { up, timers, settings } = setup();
  up.schedule();
  assert.deepEqual(timers.map((t) => [t.kind, t.ms]), [["once", CHECK_AFTER_MS], ["every", CHECK_EVERY_MS]]);
  assert.equal(CHECK_EVERY_MS, 6 * 3600_000);
  up.setEnabled(false);
  assert.equal(timers.length, 0);
  assert.equal(up.state.status, "off");
  assert.equal(settings.autoUpdate, false);
  assert.equal(settings.saved, 1);
  const auto = up.menu().find((i) => i.label === "Update automatically")!;
  assert.equal(auto.checked, false);
  auto.click!({ checked: true });
  assert.equal(timers.length, 2);
});

test("updater: does nothing outside the installed app", async () => {
  const { up, u, timers, balloons } = setup({ isPackaged: false });
  up.schedule();
  assert.equal(timers.length, 0);
  await up.check(true);
  assert.equal(u.checks, 0);
  assert.match(balloons[0]!, /installed app only/);
});

test("updater: found → downloads → one balloon → restart stops the server first, then installs silently", async () => {
  const { up, u, balloons, order } = setup();
  u.next = (x) => {
    x.emit("checking-for-update");
    x.emit("update-available", { version: "0.3.0" });
    x.emit("download-progress", { percent: 42.7 });
  };
  await up.check();
  assert.equal(up.state.status, "downloading");
  assert.equal(up.state.percent, 42);
  assert.match(up.menu()[0]!.label!, /Downloading 0\.3\.0… 42%/);
  assert.equal(up.menu()[0]!.enabled, false);
  u.emit("update-downloaded", { version: "0.3.0" });
  u.emit("update-downloaded", { version: "0.3.0" });
  assert.equal(balloons.length, 1, "told once");
  assert.match(balloons[0]!, /0\.3\.0 is downloaded/);
  await up.check();
  assert.equal(u.checks, 1, "no new check while one is ready");
  assert.equal(up.menu()[0]!.label, "Restart to update to 0.3.0");
  await up.installNow();
  await up.installNow();
  assert.deepEqual(order, ["stop server", "install"], "server stopped before the installer runs, and only once");
  assert.deepEqual(u.installs, [[true, true]]);
});

test("updater: errors are logged quietly and the next check tries again; manual check reports", async () => {
  const { up, u, balloons } = setup();
  u.next = (x) => { x.emit("checking-for-update"); x.emit("error", new Error("net::ERR_INTERNET_DISCONNECTED\nstack…")); throw new Error("offline"); };
  await up.check();
  assert.equal(up.state.status, "error");
  assert.equal(up.state.error, "net::ERR_INTERNET_DISCONNECTED");
  assert.equal(balloons.length, 0, "automatic checks don't nag");
  await up.check(true);
  assert.match(balloons[0]!, /Couldn't check for updates: net::ERR_INTERNET_DISCONNECTED/);
  u.next = (x) => { x.emit("checking-for-update"); x.emit("update-not-available", {}); };
  await up.check(true);
  assert.equal(up.state.status, "current");
  assert.match(balloons[1]!, /latest version \(0\.2\.0\)/);
});

test("package.json: installer build publishes to this repo's GitHub releases, unsigned", async () => {
  const pkg = require("../package.json") as { version: string; dependencies: Record<string, string>; build: { publish: { provider: string; owner: string; repo: string }[]; win: Record<string, unknown> } };
  assert.ok(pkg.dependencies["electron-updater"], "electron-updater ships inside the app (dependencies, not devDependencies)");
  assert.deepEqual(pkg.build.publish[0], { provider: "github", owner: "jasonburkeman", repo: "claudewrapper", releaseType: "draft" });
  assert.equal(pkg.build.win.publisherName, undefined, "no publisherName: the updater skips the signature check");
});
