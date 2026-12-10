import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, utimesSync, writeFileSync, mkdirSync } from "node:fs";
import os, { tmpdir } from "node:os";
import { join } from "node:path";
import { loadOpsConfig } from "../src/ops/agent.ts";
import { OpsEngine } from "../src/ops/engine.ts";
import { OpsError } from "../src/ops/errors.ts";
import { LocalProvider, parseDf, parseSystemd, parseWinDisks, parseWinServices, scanDir, type LocalHost } from "../src/ops/local.ts";

const rejects = (p: Promise<unknown>, status: number, re?: RegExp) => assert.rejects(p, (e: unknown) => e instanceof OpsError && e.status === status && (!re || re.test(e.message)));

const DF_LINUX = `Filesystem     Type     1024-blocks      Used Available Capacity Mounted on
/dev/nvme0n1p2 ext4       490617784 465000000  25617784      95% /
tmpfs          tmpfs        8000000      1000   7999000       1% /run
overlay        overlay     10000000   5000000   5000000      50% /var/lib/docker/overlay2/x/merged
/dev/sdb1      xfs       1048576000 104857600 943718400      10% /mnt/data disk
`;
const UNITS = `ssh.service                 loaded active   running OpenBSD Secure Shell server
● nginx.service             loaded failed   failed  A high performance web server
cups.service                loaded inactive dead    CUPS Scheduler
ghost.service               not-found inactive dead ghost.service
`;
const UNIT_FILES = `ssh.service enabled enabled
nginx.service enabled enabled
cups.service disabled enabled
`;

/** A fake Linux PC. Records every command so tests can check nothing from a request reaches one. */
function fakeHost(over: Partial<LocalHost> = {}): { host: Partial<LocalHost>; calls: string[][] } {
  const calls: string[][] = [];
  const host: Partial<LocalHost> = {
    platform: "linux", hostname: "Bart-PC", osName: "Linux 6.8",
    run: async (cmd, args) => {
      calls.push([cmd, ...args]);
      if (cmd === "df") return DF_LINUX;
      if (args[0] === "list-units") return UNITS;
      if (args[0] === "list-unit-files") return UNIT_FILES;
      throw new Error("not found");
    },
    cpu: async () => 0.25, mem: () => 0.5, uptimeSec: () => 7200,
    interfaces: () => ({ lo: [{ address: "127.0.0.1", family: "IPv4", internal: true, netmask: "255.0.0.0", mac: "00:00:00:00:00:00", cidr: "127.0.0.1/8" }],
      eth0: [{ address: "192.0.2.10", family: "IPv4", internal: false, netmask: "255.255.255.0", mac: "aa:bb:cc:dd:ee:ff", cidr: "192.0.2.10/24" }] }),
    tempDir: "/tmp",
    tempScan: (_d, days) => (days >= 30 ? { files: 0, bytes: 0, truncated: false } : { files: 12, bytes: 3 * 1024 ** 3, truncated: false }),
    ...over,
  };
  return { host, calls };
}

test("parseDf: real local volumes only (no tmpfs/overlay), mounts with spaces kept", () => {
  const d = parseDf(DF_LINUX, true);
  assert.deepEqual(d.map((x) => x.mount), ["/", "/mnt/data disk"]);
  assert.equal(d[0]!.fs, "ext4");
  assert.ok(d[0]!.usedGB / d[0]!.sizeGB > 0.9);
  assert.equal(d[0]!.growableGB, 0);
  const mac = parseDf(`Filesystem 1024-blocks Used Available Capacity Mounted on
/dev/disk3s1s1 482797652 10000000 300000000 4% /
map auto_home 0 0 0 100% /System/Volumes/Data/home
/dev/disk3s5 482797652 150000000 300000000 34% /System/Volumes/Data
/dev/disk3s6 482797652 2000000 300000000 1% /System/Volumes/VM
`, false);
  assert.deepEqual(mac.map((x) => x.mount), ["/", "/System/Volumes/Data"]);
});

test("Windows parsers: one object or an array, fixed disks only, status/start type mapped", () => {
  const one = parseWinDisks(JSON.stringify({ DeviceID: "C:", VolumeName: "OS", FileSystem: "NTFS", Size: 500 * 1024 ** 3, FreeSpace: 100 * 1024 ** 3 }));
  assert.deepEqual(one, [{ id: "C:", mount: "C:", label: "OS", fs: "NTFS", sizeGB: 500, usedGB: 400, growableGB: 0 }]);
  assert.equal(parseWinDisks(JSON.stringify([{ DeviceID: "C:", Size: 10 }, { DeviceID: "bad", Size: 10 }, { DeviceID: "D:", Size: null }])).length, 1);
  assert.deepEqual(parseWinDisks(""), []);
  const s = parseWinServices(JSON.stringify([
    { Name: "Dnscache", DisplayName: "DNS Client", Status: "Running", StartType: "Automatic" },
    { Name: "Fax", DisplayName: "Fax", Status: "Stopped", StartType: "Disabled" },
  ]));
  assert.deepEqual(s.map((x) => [x.name, x.state, x.startup, x.critical]), [["Dnscache", "running", "auto", true], ["Fax", "stopped", "disabled", false]]);
});

test("parseSystemd: state, start-up type, critical, skips not-found", () => {
  const s = parseSystemd(UNITS, UNIT_FILES);
  assert.deepEqual(s.map((x) => [x.name, x.state, x.startup, x.critical]),
    [["ssh", "running", "auto", true], ["nginx", "failed", "auto", false], ["cups", "stopped", "disabled", false]]);
  assert.equal(s[0]!.display, "OpenBSD Secure Shell server");
});

test("local inventory: one real-looking machine, degraded by a 95% disk and a failed service, cached", async () => {
  const { host, calls } = fakeHost();
  const p = new LocalProvider({ type: "local" }, host);
  assert.deepEqual({ ...p.info(), detail: "" }, { id: "local", label: "This computer", type: "local", demo: false, configured: true, readOnly: true, detail: "" });
  const [m] = await p.inventory();
  assert.equal(m!.id, "local-bart-pc");
  assert.equal(m!.name, "Bart-PC");
  assert.equal(m!.status, "degraded");
  assert.equal(m!.ip, "192.0.2.10");
  assert.equal(m!.tempGB, 3);
  assert.equal(m!.uptimeHours, 2);
  assert.equal(m!.demo, false);
  assert.deepEqual(m!.interfaces.map((i) => [i.name, i.uplink]), [["lo", false], ["eth0", true]]);
  const n = calls.length;
  await p.inventory();
  assert.equal(calls.length, n, "second call within 15 s uses the cache");
});

test("local inventory survives missing commands (no df, no systemctl)", async () => {
  const { host } = fakeHost({ run: async () => { throw new Error("ENOENT"); } });
  const [m] = await new LocalProvider({ type: "local" }, host).inventory();
  assert.deepEqual(m!.disks, []);
  assert.deepEqual(m!.services, []);
  assert.equal(m!.status, "online");
});

test("local plans: real-state checks, commands to run by hand, execute refused and audited", async () => {
  const { host, calls } = fakeHost();
  const e = new OpsEngine([new LocalProvider({ type: "local" }, host)]);
  const id = "local-bart-pc";

  const r = await e.preview({ machineId: id, action: "service.restart", target: "ssh" }, "me");
  assert.equal(r.readOnly, true);
  assert.equal(r.destructive, true, "ssh is critical");
  assert.equal(r.risk, "high");
  assert.deepEqual(r.steps, ["sudo systemctl restart ssh", "systemctl status ssh --no-pager"]);
  assert.match(r.warnings[0]!, /Preview only/);
  assert.equal(r.undo, null);

  await rejects(e.execute(r.id, "Bart-PC", "me"), 501, /read-only/);
  assert.equal(e.recentAudit()[0]!.phase, "refused");
  await rejects(e.execute(r.id, "Bart-PC", "me"), 404); // the plan is used up after the refusal

  await rejects(e.preview({ machineId: id, action: "service.start", target: "ssh" }, "me"), 409, /already running/);
  await rejects(e.preview({ machineId: id, action: "service.restart", target: "nginx" }, "me"), 409, /use Start/);
  await rejects(e.preview({ machineId: id, action: "service.stop", target: "nope; rm -rf /" }, "me"), 404);
  const start = await e.preview({ machineId: id, action: "service.start", target: "nginx" }, "me");
  assert.equal(start.destructive, false);

  const t = await e.preview({ machineId: id, action: "temp.clear", params: { olderThanDays: 7 } }, "me");
  assert.match(t.summary, /12 temp files \(3 GB\)/);
  assert.deepEqual(t.steps, ["find '/tmp' -xdev -type f -mmin +10080 -delete"]);
  await rejects(e.preview({ machineId: id, action: "temp.clear", params: { olderThanDays: 30 } }, "me"), 409, /No temp files/);

  const b = await e.preview({ machineId: id, action: "host.reboot" }, "me");
  assert.equal(b.confirmPhrase, "Bart-PC");
  assert.ok(b.warnings.some((w) => /running the dashboard/.test(w)));

  await rejects(e.preview({ machineId: id, action: "volume.grow", target: "/", params: { addGB: 1 } }, "me"), 400, /can't run/);
  await rejects(e.preview({ machineId: id, action: "account.lock", target: "root" }, "me"), 400, /can't run/);

  // Only the fixed inventory commands ever ran: nothing from a request reached a command line.
  const ran = new Set(calls.map((c) => c.join(" ")));
  assert.deepEqual([...ran].sort(), [
    "df -kPT",
    "systemctl list-unit-files --type=service --no-legend --no-pager",
    "systemctl list-units --type=service --all --no-legend --no-pager --plain",
  ]);
});

test("local plans on Windows use PowerShell, with names quoted", async () => {
  const { host } = fakeHost({
    platform: "win32", tempDir: "C:\\Users\\me\\AppData\\Local\\Temp",
    run: async (_c, args) => args.at(-1)!.startsWith("Get-Service")
      ? JSON.stringify([{ Name: "Spooler", DisplayName: "Print Spooler", Status: "Running", StartType: "Automatic" }, { Name: "it's", DisplayName: "odd", Status: "Stopped", StartType: "Manual" }])
      : JSON.stringify({ DeviceID: "C:", Size: 100, FreeSpace: 50 }),
  });
  const e = new OpsEngine([new LocalProvider({ type: "local" }, host)]);
  const id = "local-bart-pc";
  const s = await e.preview({ machineId: id, action: "service.stop", target: "Spooler" }, "me");
  assert.deepEqual(s.steps, ["Stop-Service -Name 'Spooler'", "Get-Service -Name 'Spooler'"]);
  assert.match(s.backout, /Start-Service -Name 'Spooler'/);
  const q = await e.preview({ machineId: id, action: "service.start", target: "it's" }, "me");
  assert.equal(q.steps[0], "Start-Service -Name 'it''s'");
  const t = await e.preview({ machineId: id, action: "temp.clear", params: { olderThanDays: 7 } }, "me");
  assert.match(t.steps[0]!, /^Get-ChildItem -LiteralPath 'C:\\Users\\me\\AppData\\Local\\Temp' .*AddDays\(-7\)/);
  assert.equal((await e.preview({ machineId: id, action: "host.reboot" }, "me")).steps[0], "Restart-Computer");
});

test("scanDir: counts only files older than the cutoff, doesn't change anything", () => {
  const dir = mkdtempSync(join(tmpdir(), "cw-scan-"));
  try {
    mkdirSync(join(dir, "sub"));
    writeFileSync(join(dir, "new.txt"), "x".repeat(10));
    writeFileSync(join(dir, "sub", "old.txt"), "y".repeat(100));
    const old = new Date(Date.now() - 20 * 86_400_000);
    utimesSync(join(dir, "sub", "old.txt"), old, old);
    assert.deepEqual(scanDir(dir, 7), { files: 1, bytes: 100, truncated: false });
    assert.deepEqual(scanDir(dir, 0), { files: 2, bytes: 110, truncated: false });
    assert.deepEqual(scanDir(join(dir, "missing"), 0), { files: 0, bytes: 0, truncated: false });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("local provider reads the real machine this test runs on", async () => {
  const [m] = await new LocalProvider().inventory();
  assert.equal(m!.name, os.hostname());
  assert.ok(m!.mem > 0 && m!.mem < 1);
  assert.ok(m!.cpu >= 0 && m!.cpu <= 1);
  assert.ok(m!.interfaces.length > 0);
});

test("hosted/demo engine refuses the local provider", () => {
  assert.throws(() => new OpsEngine([new LocalProvider()], { demoOnly: true }), /only runs the demo fleet/);
});

test("ops.json: local and agent providers, unknown types dropped", () => {
  const dir = mkdtempSync(join(tmpdir(), "cw-opscfg-"));
  try {
    const path = join(dir, "ops.json");
    writeFileSync(path, JSON.stringify({ demoFleet: false, providers: [{ type: "local", label: "My PC" }, { type: "ssh", host: "x" }, { type: "agent", id: "bad id!" }] }));
    assert.deepEqual(loadOpsConfig(path), { demoFleet: false, providers: [{ type: "local", label: "My PC" }, { type: "agent" }] });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
