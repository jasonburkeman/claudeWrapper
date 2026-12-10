// Local provider: the first real Ops provider. It reads THIS computer (the PC the dashboard runs
// on) and is READ-ONLY: inventory() reports real disks, services, network interfaces, CPU, memory
// and temp files; plan() checks the request against that real state and writes out the exact
// commands you'd run yourself; execute() is never reached (the engine refuses plans from a
// read-only provider before calling it, and audits the refusal).
//
// Why read-only first: running admin commands from a web dashboard needs the agent design in
// docs/ops.md (least-privilege service, local allowlist, signed jobs). Until that exists, a
// preview of real state plus the commands is useful and can't break anything.
//
// How it reads the machine: node:os for CPU, memory, uptime and interfaces; a walk of os.tmpdir()
// for temp files; and a few fixed commands run WITHOUT a shell (execFile, fixed arguments, a
// timeout, nothing from the request is ever passed to them):
//   Linux    df -kPT, systemctl list-units / list-unit-files
//   macOS    df -kPl (services aren't listed yet)
//   Windows  powershell Get-CimInstance Win32_LogicalDisk, Get-Service
// A command that is missing or fails just leaves that part empty. The hosted site never loads
// this provider (OpsEngine demoOnly refuses non-demo providers).

import { execFile } from "node:child_process";
import { readdirSync, lstatSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { OpsError } from "./errors.js";
import type { ActionDef, Disk, ExecResult, Machine, NetInterface, OpsProvider, PlanRequest, ProviderInfo, ProviderPlan, Service } from "./types.js";

export interface LocalProviderConfig { type: "local"; id?: string; label?: string }

/** Runs a fixed command without a shell and returns stdout. Injected in tests. */
export type Runner = (cmd: string, args: string[]) => Promise<string>;

/** What the provider needs from the machine. Injected in tests; defaults read the real one. */
export interface LocalHost {
  platform: NodeJS.Platform;
  hostname: string;
  osName: string;
  run: Runner;
  cpu: () => Promise<number>;
  mem: () => number;
  uptimeSec: () => number;
  interfaces: () => ReturnType<typeof os.networkInterfaces>;
  tempDir: string;
  /** Size and count of files under dir older than `days` days (0 = all). Bounded walk. */
  tempScan: (dir: string, days: number) => { files: number; bytes: number; truncated: boolean };
}

const CACHE_MS = 15_000;
const GB = 1024 ** 3;
/** Stopping or restarting these takes the machine (or this dashboard's access to it) down. */
const CRITICAL = new Set([
  "sshd", "ssh", "dbus", "systemd-journald", "systemd-logind", "systemd-networkd", "systemd-resolved", "networkmanager", "network-manager", "cron", "crond", "docker", "containerd",
  "rpcss", "dcomlaunch", "dnscache", "dhcp", "eventlog", "lanmanserver", "lanmanworkstation", "winmgmt", "windefend", "mpssvc", "bfe", "netlogon", "w32time", "samss", "lsm", "termservice",
]);

export class LocalProvider implements OpsProvider {
  readonly id: string;
  private host: LocalHost;
  private cache: { at: number; machine: Machine } | null = null;

  constructor(private cfg: LocalProviderConfig = { type: "local" }, host?: Partial<LocalHost>, private now: () => Date = () => new Date()) {
    this.id = cfg.id ?? "local";
    this.host = { ...realHost(), ...host };
  }

  info(): ProviderInfo {
    return { id: this.id, label: this.cfg.label ?? "This computer", type: "local", demo: false, configured: true, readOnly: true,
      detail: "Real data from the computer running this dashboard. Read-only: previews check the real state and show the commands to run yourself; nothing runs from here." };
  }

  async inventory(): Promise<Machine[]> {
    const t = this.now().getTime();
    if (this.cache && t - this.cache.at < CACHE_MS) return [this.cache.machine];
    const machine = await this.read();
    this.cache = { at: t, machine };
    return [machine];
  }

  supports(): string[] {
    return ["service.start", "service.stop", "service.restart", "temp.clear", "host.reboot"];
  }

  async plan(m: Machine, def: ActionDef, req: PlanRequest): Promise<ProviderPlan> {
    const win = this.host.platform === "win32";
    const readOnly = "Preview only: this provider is read-only, so nothing will run from the dashboard. The steps are the commands to run yourself, in an elevated shell.";
    switch (def.id) {
      case "service.start": case "service.stop": case "service.restart": {
        const s = m.services.find((x) => x.name === req.target);
        if (!s) throw new OpsError(404, `No service ${req.target} on ${m.name}.`);
        if (def.id === "service.start" && s.state === "running") throw new OpsError(409, `${s.display} is already running.`);
        if (def.id === "service.stop" && s.state !== "running") throw new OpsError(409, `${s.display} isn't running.`);
        if (def.id === "service.restart" && s.state !== "running") throw new OpsError(409, `${s.display} isn't running; use Start service.`);
        const verb = def.id.split(".")[1]!;
        const q = psQuote(s.name);
        const cmd = win ? `${verb[0]!.toUpperCase()}${verb.slice(1)}-Service -Name ${q}` : `sudo systemctl ${verb} ${s.name}`;
        const check = win ? `Get-Service -Name ${q}` : `systemctl status ${s.name} --no-pager`;
        const harsh = s.critical && def.id !== "service.start";
        return {
          summary: `${def.label}: ${s.display} on ${m.name} (preview only)`,
          steps: [cmd, check],
          impact: def.id === "service.start" ? "Brings the service back. No interruption to anything else."
            : def.id === "service.restart" ? `A few seconds without ${s.display}.` : `${s.display} stays down until someone starts it.`,
          backout: def.id === "service.stop" ? `Start it again: ${win ? `Start-Service -Name ${q}` : `sudo systemctl start ${s.name}`}.`
            : def.id === "service.start" ? `Stop it again: ${win ? `Stop-Service -Name ${q}` : `sudo systemctl stop ${s.name}`}.`
            : `Nothing to undo. If it doesn't come back, start it: ${win ? `Start-Service -Name ${q}` : `sudo systemctl start ${s.name}`}.`,
          undo: null,
          destructive: def.destructive || harsh,
          risk: harsh ? "high" : def.risk,
          warnings: [readOnly, ...(harsh ? [`${s.display} is critical: stopping it can cut off this computer's network, sign-in or remote access.`] : [])],
        };
      }
      case "temp.clear": {
        const days = Number(req.params.olderThanDays);
        const scan = this.host.tempScan(this.host.tempDir, days);
        if (scan.files === 0) throw new OpsError(409, `No temp files older than ${days} day${days === 1 ? "" : "s"} in ${this.host.tempDir}.`);
        const cmd = win
          ? `Get-ChildItem -LiteralPath ${psQuote(this.host.tempDir)} -Recurse -File -ErrorAction SilentlyContinue | Where-Object LastWriteTime -lt (Get-Date).AddDays(-${days}) | Remove-Item -ErrorAction SilentlyContinue`
          : `find '${this.host.tempDir}' -xdev -type f -mmin +${days * 1440} -delete`;
        return {
          summary: `Clear ${scan.files}${scan.truncated ? "+" : ""} temp files (${size(scan.bytes)}) older than ${days} day${days === 1 ? "" : "s"} on ${m.name} (preview only)`,
          steps: [cmd],
          impact: `Frees about ${size(scan.bytes)}${scan.truncated ? " (or more: the scan stopped early)" : ""}. Files in use are skipped.`,
          backout: "Deleted temp files can't be restored. Apps recreate the ones they need.",
          undo: null,
          warnings: [readOnly],
        };
      }
      case "host.reboot":
        return {
          summary: `Restart ${m.name} (preview only)`,
          steps: [win ? "Restart-Computer" : "sudo systemctl reboot", "Wait for it to come back and open this dashboard again"],
          impact: `Everything on ${m.name} stops until it's back, including this dashboard and any Claude sessions it is running.`,
          backout: "Nothing to undo once it has restarted.",
          undo: null,
          warnings: [readOnly, "This is the computer running the dashboard."],
        };
      default:
        throw new OpsError(400, `${this.info().label} can't run ${def.label}.`);
    }
  }

  async execute(): Promise<ExecResult> {
    // The engine refuses plans from read-only providers before getting here; this is the second lock.
    throw new OpsError(501, "This provider is read-only: run the steps from the preview yourself.");
  }

  private async read(): Promise<Machine> {
    const h = this.host;
    const [disks, services, cpu] = await Promise.all([
      readDisks(h).catch(() => [] as Disk[]),
      readServices(h).catch(() => [] as Service[]),
      h.cpu().catch(() => 0),
    ]);
    const interfaces = readInterfaces(h.interfaces());
    const temp = h.tempScan(h.tempDir, 0);
    const mem = h.mem();
    const full = disks.some((d) => d.sizeGB > 0 && d.usedGB / d.sizeGB >= 0.9);
    const failed = services.some((s) => s.state === "failed");
    const ip = interfaces.find((i) => i.ip && i.uplink)?.ip ?? interfaces.find((i) => i.ip)?.ip ?? "127.0.0.1";
    return {
      id: `local-${h.hostname.toLowerCase().replace(/[^\w.-]/g, "-").slice(0, 60) || "pc"}`,
      name: h.hostname || "this computer",
      kind: "workstation",
      os: h.osName,
      site: "This computer",
      role: this.cfg.label ?? "Dashboard host",
      ip,
      status: full || failed || mem >= 0.95 ? "degraded" : "online",
      cpu,
      mem,
      uptimeHours: Math.round(h.uptimeSec() / 360) / 10,
      lastSeen: this.now().toISOString(),
      tempGB: gb(temp.bytes),
      disks,
      services,
      accounts: [],
      interfaces,
      patches: null,
      backup: null,
      firewallRules: [],
      provider: this.id,
      demo: false,
    };
  }
}

// ---------- reading the machine (exported for tests) ----------

async function readDisks(h: LocalHost): Promise<Disk[]> {
  if (h.platform === "win32") {
    const ps = "Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3' | Select-Object DeviceID,VolumeName,FileSystem,Size,FreeSpace | ConvertTo-Json -Compress";
    return parseWinDisks(await h.run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps]));
  }
  if (h.platform === "darwin") return parseDf(await h.run("df", ["-kPl"]), false);
  return parseDf(await h.run("df", ["-kPT"]), true);
}

async function readServices(h: LocalHost): Promise<Service[]> {
  if (h.platform === "win32") {
    const ps = "Get-Service | Select-Object Name,DisplayName,@{n='Status';e={$_.Status.ToString()}},@{n='StartType';e={$_.StartType.ToString()}} | ConvertTo-Json -Compress";
    return parseWinServices(await h.run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps]));
  }
  if (h.platform !== "linux") return [];
  const [units, files] = await Promise.all([
    h.run("systemctl", ["list-units", "--type=service", "--all", "--no-legend", "--no-pager", "--plain"]),
    h.run("systemctl", ["list-unit-files", "--type=service", "--no-legend", "--no-pager"]).catch(() => ""),
  ]);
  return parseSystemd(units, files);
}

const SKIP_FS = new Set(["tmpfs", "devtmpfs", "squashfs", "proc", "sysfs", "ramfs", "efivarfs", "cgroup", "cgroup2", "devpts", "mqueue", "debugfs", "tracefs", "securityfs", "pstore", "bpf", "autofs", "fusectl", "configfs", "hugetlbfs", "nsfs", "overlay"]);

/** `df -kPT` (Linux, with a Type column) or `df -kPl` (macOS, without). Real local volumes only. */
export function parseDf(out: string, hasType: boolean): Disk[] {
  const disks: Disk[] = [];
  for (const line of out.trim().split("\n").slice(1)) {
    const f = line.trim().split(/\s+/);
    const min = hasType ? 7 : 6;
    if (f.length < min) continue;
    const dev = f[0]!;
    const type = hasType ? f[1]! : "";
    const [size, used] = (hasType ? [f[2], f[3]] : [f[1], f[2]]).map((x) => Number(x));
    const mount = f.slice(min - 1).join(" ");
    if (hasType ? SKIP_FS.has(type) : !dev.startsWith("/dev/")) continue;
    if (!Number.isFinite(size) || !Number.isFinite(used) || size! <= 0) continue;
    if (mount.startsWith("/System/Volumes/") && mount !== "/System/Volumes/Data") continue; // macOS system snapshots
    disks.push({ id: mount, mount, label: dev, fs: type || "apfs/hfs", sizeGB: gb(size! * 1024), usedGB: gb(used! * 1024), growableGB: 0 });
  }
  return disks.slice(0, 40);
}

export function parseWinDisks(json: string): Disk[] {
  return asArray(json).flatMap((d) => {
    const id = String(d.DeviceID ?? "");
    const size = Number(d.Size), free = Number(d.FreeSpace);
    if (!/^[A-Z]:$/i.test(id) || !Number.isFinite(size) || size <= 0) return [];
    return [{ id, mount: id, label: String(d.VolumeName ?? ""), fs: String(d.FileSystem ?? ""), sizeGB: gb(size), usedGB: gb(size - (Number.isFinite(free) ? free : 0)), growableGB: 0 }];
  });
}

export function parseSystemd(units: string, unitFiles: string): Service[] {
  const startup = new Map<string, Service["startup"]>();
  for (const line of unitFiles.trim().split("\n")) {
    const [unit, state] = line.trim().split(/\s+/);
    if (!unit?.endsWith(".service") || !state) continue;
    startup.set(unit, state === "enabled" ? "auto" : state === "disabled" || state === "masked" ? "disabled" : "manual");
  }
  const out: Service[] = [];
  for (const line of units.trim().split("\n")) {
    const f = line.trim().replace(/^●\s*/, "").split(/\s+/);
    const unit = f[0];
    if (!unit?.endsWith(".service") || f.length < 4 || f[1] === "not-found") continue;
    const name = unit.slice(0, -".service".length);
    const active = f[2];
    out.push({ name, display: f.slice(4).join(" ") || name, state: active === "active" ? "running" : active === "failed" ? "failed" : "stopped",
      startup: startup.get(unit) ?? "manual", critical: CRITICAL.has(name.toLowerCase()) });
  }
  return out.slice(0, 400);
}

export function parseWinServices(json: string): Service[] {
  return asArray(json).flatMap((s) => {
    const name = String(s.Name ?? "");
    if (!name || name.length > 120) return [];
    const st = String(s.Status ?? "");
    const sty = String(s.StartType ?? "");
    return [{ name, display: String(s.DisplayName ?? name), state: st === "Running" ? "running" : "stopped",
      startup: sty === "Automatic" ? "auto" : sty === "Disabled" ? "disabled" : "manual", critical: CRITICAL.has(name.toLowerCase()) } satisfies Service];
  }).slice(0, 400);
}

export function readInterfaces(ifs: ReturnType<typeof os.networkInterfaces>): NetInterface[] {
  return Object.entries(ifs).flatMap(([name, addrs]) => {
    const list = addrs ?? [];
    if (!list.length) return [];
    const v4 = list.find((a) => a.family === "IPv4") ?? list[0]!;
    const internal = list.every((a) => a.internal);
    return [{ name, description: internal ? "Loopback" : list.map((a) => a.address).join(", ").slice(0, 120), state: "up" as const, adminState: "up" as const,
      speedMbps: 0, vlan: null, ip: v4.address, utilization: 0, errors: 0, uplink: !internal && v4.family === "IPv4" }];
  });
}

function asArray(json: string): Record<string, unknown>[] {
  if (!json.trim()) return [];
  const v = JSON.parse(json) as unknown; // PowerShell emits one object, not an array, when there's only one
  return (Array.isArray(v) ? v : [v]).filter((x): x is Record<string, unknown> => Boolean(x) && typeof x === "object");
}

/** PowerShell single-quoted literal. Service names come from the machine's own list, but quote anyway. */
function psQuote(v: string): string { return `'${v.replace(/'/g, "''")}'`; }

function size(bytes: number): string { return bytes >= GB / 10 ? `${gb(bytes)} GB` : `${Math.max(1, Math.round(bytes / 1024 ** 2))} MB`; }

function gb(bytes: number): number { return Math.round((bytes / GB) * 10) / 10; }

// ---------- the real machine ----------

function realHost(): LocalHost {
  return {
    platform: process.platform,
    hostname: os.hostname(),
    osName: `${os.type()} ${os.release()}${typeof os.version === "function" ? ` (${os.version()})` : ""}`.slice(0, 120),
    run: (cmd, args) => new Promise((resolve, reject) => {
      execFile(cmd, args, { timeout: 10_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true, shell: false }, (err, stdout) => (err ? reject(err) : resolve(String(stdout))));
    }),
    cpu: sampleCpu,
    mem: () => 1 - os.freemem() / os.totalmem(),
    uptimeSec: () => os.uptime(),
    interfaces: () => os.networkInterfaces(),
    tempDir: os.tmpdir(),
    tempScan: scanDir,
  };
}

/** CPU busy fraction over a short sample (os.loadavg is always 0 on Windows). */
async function sampleCpu(): Promise<number> {
  const snap = () => os.cpus().reduce((a, c) => { const t = c.times; a.idle += t.idle; a.total += t.user + t.nice + t.sys + t.idle + t.irq; return a; }, { idle: 0, total: 0 });
  const a = snap();
  await new Promise((r) => setTimeout(r, 200));
  const b = snap();
  const total = b.total - a.total;
  return total > 0 ? Math.min(1, Math.max(0, 1 - (b.idle - a.idle) / total)) : 0;
}

const SCAN_MAX_ENTRIES = 50_000;
const SCAN_MAX_DEPTH = 8;

/** Bounded, read-only walk. Doesn't follow symlinks; unreadable entries are skipped. */
export function scanDir(dir: string, days: number, nowMs = Date.now()): { files: number; bytes: number; truncated: boolean } {
  const cutoff = nowMs - days * 86_400_000;
  let files = 0, bytes = 0, seen = 0, truncated = false;
  const walk = (d: string, depth: number): void => {
    if (truncated) return;
    let names: string[];
    try { names = readdirSync(d); } catch { return; }
    for (const n of names) {
      if (++seen > SCAN_MAX_ENTRIES) { truncated = true; return; }
      const p = join(d, n);
      let st;
      try { st = lstatSync(p); } catch { continue; }
      if (st.isDirectory()) { if (depth < SCAN_MAX_DEPTH) walk(p, depth + 1); }
      else if (st.isFile() && (days === 0 || st.mtimeMs < cutoff)) { files++; bytes += st.size; }
    }
  };
  walk(dir, 0);
  return { files, bytes, truncated };
}
