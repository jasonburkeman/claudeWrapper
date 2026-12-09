// Demo ops provider: a made-up fleet of servers, workstations and network gear for the hosted
// site and demo mode. Nothing here touches a real machine: every action only changes this
// in-memory data, and it resets when the app restarts. Names, addresses and accounts are invented
// (".demo" names, 10.20.x.x addresses and RFC 5737 documentation ranges for the outside world).

import { OpsError } from "./errors.js";
import type { Account, ActionDef, PlanRequest, Disk, ExecResult, Machine, NetInterface, OpsProvider, Plan, ProviderInfo, ProviderPlan, Service } from "./types.js";

const GB = (n: number) => Math.round(n * 10) / 10;

export class DemoOpsProvider implements OpsProvider {
  readonly id = "demo";
  private fleet: Machine[];
  private ruleSeq = 100;

  constructor(private now: () => Date = () => new Date()) {
    this.fleet = demoFleet(now());
  }

  info(): ProviderInfo {
    return { id: this.id, label: "Demo fleet", type: "demo", demo: true, configured: true,
      detail: "Made-up machines and network devices. Actions only change this sample data; it resets when the app restarts." };
  }

  async inventory(): Promise<Machine[]> {
    const t = this.now().toISOString();
    for (const m of this.fleet) {
      if (m.status !== "offline") m.lastSeen = t;
      m.status = health(m);
    }
    return structuredClone(this.fleet);
  }

  supports(): string[] {
    return ["volume.grow", "volume.shrink", "service.restart", "service.start", "service.stop", "temp.clear", "patches.install", "host.reboot",
      "account.lock", "account.unlock", "account.force-reset", "interface.disable", "interface.enable", "interface.vlan", "firewall.block", "firewall.unblock", "backup.run"];
  }

  async plan(m: Machine, def: ActionDef, req: PlanRequest): Promise<ProviderPlan> {
    const p = req.params;
    const on = `on ${m.name}`;
    switch (def.id) {
      case "volume.grow": {
        const d = disk(m, req.target);
        const add = Number(p.addGB);
        if (add > d.growableGB) throw new OpsError(400, `${d.mount} can grow by at most ${d.growableGB} GB (unallocated space ${on}).`);
        return {
          summary: `Grow ${d.mount} ${on} from ${d.sizeGB} GB to ${GB(d.sizeGB + add)} GB`,
          steps: [`Check ${GB(d.growableGB)} GB is unallocated next to ${d.mount}`, `Extend the partition and the ${d.fs} file system by ${add} GB (online)`, `Confirm ${d.mount} reports ${GB(d.sizeGB + add)} GB`],
          impact: "None expected. The volume stays online and nothing restarts.",
          backout: `Shrink ${d.mount} by ${add} GB (Shrink volume) while that space is still free. Grows are rarely worth undoing.`,
          undo: { machineId: m.id, action: "volume.shrink", target: d.id, params: { removeGB: add } },
        };
      }
      case "volume.shrink": {
        const d = disk(m, req.target);
        const remove = Number(p.removeGB);
        const max = maxShrink(d);
        if (max <= 0) throw new OpsError(400, `${d.mount} has no room to shrink: ${GB(d.sizeGB - d.usedGB)} GB free and it keeps at least 10% free.`);
        if (remove > max) throw new OpsError(400, `${d.mount} can shrink by at most ${max} GB (keeps at least 10% free).`);
        const after = GB(d.sizeGB - remove);
        return {
          summary: `Shrink ${d.mount} ${on} from ${d.sizeGB} GB to ${after} GB`,
          steps: [`Take a snapshot of ${d.mount} first`, `Check no unmovable files sit in the last ${remove} GB`, `Shrink the ${d.fs} file system, then the partition, by ${remove} GB`, `Confirm ${d.mount} reports ${after} GB with ${GB(after - d.usedGB)} GB free`],
          impact: `${d.mount} ends at ${Math.round((d.usedGB / after) * 100)}% full. If the shrink fails part way, the volume may need a repair from the snapshot.`,
          backout: `Grow ${d.mount} by ${remove} GB back into the freed space, or restore the snapshot taken in step 1.`,
          undo: { machineId: m.id, action: "volume.grow", target: d.id, params: { addGB: remove } },
          warnings: d.usedGB / after > 0.85 ? [`${d.mount} will be over 85% full afterwards.`] : [],
        };
      }
      case "service.restart":
      case "service.start":
      case "service.stop": {
        const s = service(m, req.target);
        if (def.id === "service.start" && s.state === "running") throw new OpsError(409, `${s.display} is already running.`);
        if (def.id === "service.stop" && s.state !== "running") throw new OpsError(409, `${s.display} isn't running.`);
        if (def.id === "service.restart" && s.state !== "running") throw new OpsError(409, `${s.display} is ${s.state}; use Start service.`);
        const verb = def.id === "service.restart" ? "Restart" : def.id === "service.start" ? "Start" : "Stop";
        const warnings = s.critical && def.id !== "service.start" ? [`${s.display} is critical on ${m.name} (${m.role}). Whatever depends on it stops working while it is down.`] : [];
        return {
          summary: `${verb} ${s.display} (${s.name}) ${on}`,
          steps: def.id === "service.restart" ? [`Stop ${s.name} (wait up to 30 s)`, `Start ${s.name}`, `Check it reports running`]
            : def.id === "service.start" ? [`Start ${s.name}`, `Check it reports running`] : [`Stop ${s.name} (wait up to 30 s)`, `Check it reports stopped`],
          impact: def.id === "service.start" ? "Brings the service back. No interruption to anything else."
            : def.id === "service.restart" ? `A few seconds without ${s.display}.` : `${s.display} stays down until someone starts it.`,
          backout: def.id === "service.stop" ? `Start ${s.display} (Start service).` : def.id === "service.start" ? `Stop ${s.display} (Stop service).` : `Nothing to undo. If it doesn't come back up, Start service or restart ${m.name}.`,
          undo: def.id === "service.stop" ? { machineId: m.id, action: "service.start", target: s.name, params: {} }
            : def.id === "service.start" ? { machineId: m.id, action: "service.stop", target: s.name, params: {} } : null,
          destructive: def.destructive || (s.critical && def.id !== "service.start"),
          risk: s.critical && def.id !== "service.start" ? "high" : def.risk,
          warnings,
        };
      }
      case "temp.clear": {
        const days = Number(p.olderThanDays);
        const est = GB(m.tempGB * tempShare(days));
        if (est < 0.1) throw new OpsError(409, `Less than 0.1 GB of temp files older than ${days} days ${on}.`);
        const sys = m.disks[0];
        return {
          summary: `Clear about ${est} GB of temp files older than ${days} days ${on}`,
          steps: m.os.startsWith("Windows")
            ? ["Delete from C:\\Windows\\Temp and each profile's AppData\\Local\\Temp", "Clean Windows Update download cache", "Skip files in use"]
            : ["Delete from /tmp and /var/tmp", "Clean the package cache", "Rotate and compress logs", "Skip files in use"],
          impact: `${sys ? `${sys.mount} gains about ${est} GB. ` : ""}Apps may rebuild caches the first time they start.`,
          backout: "Deleted temp files can't be put back from here; restore from backup if something needed one. Nothing in use is removed.",
          undo: null,
        };
      }
      case "patches.install": {
        if (!m.patches) throw new OpsError(400, `${m.name} has no patch data.`);
        const items = m.patches.pending.filter((x) => p.scope === "all" || x.severity === "critical");
        if (!items.length) throw new OpsError(409, p.scope === "all" ? `Nothing pending ${on}.` : `No critical patches pending ${on}. Choose "All pending" for the rest.`);
        return {
          summary: `Install ${items.length} update${items.length === 1 ? "" : "s"} ${on}`,
          steps: [...items.map((x) => `${x.id}: ${x.title}`), "Report which need a restart (the restart is not done automatically)"],
          impact: "Services may restart while updating. A restart is usually needed to finish; schedule it separately.",
          backout: "Uninstall the update, or restore last night's backup. (Rolling back updates is on the planned list.)",
          undo: null,
        };
      }
      case "host.reboot": {
        const net = m.kind !== "server" && m.kind !== "workstation";
        return {
          summary: `Restart ${m.name} (${m.role})`,
          steps: net ? ["Save the running config to startup", "Reload the device", "Wait for it to answer again (about 4 min)"]
            : ["Warn signed-in users (60 s)", "Restart the OS", "Wait for the agent to check in again (about 3 min)"],
          impact: net ? `Everything connected through ${m.name} loses its network until it is back.` : `Everything ${m.name} runs is down for about 3 minutes.`,
          backout: "No undo. If it doesn't come back, use the out-of-band console (iDRAC/iLO/serial) or go on site.",
          undo: null,
          warnings: m.role.toLowerCase().includes("domain controller") ? ["This is a domain controller: sign-ins may slow down while it is restarting."] : [],
        };
      }
      case "account.lock":
      case "account.unlock":
      case "account.force-reset": {
        const a = account(m, req.target);
        if (def.id === "account.lock" && a.locked) throw new OpsError(409, `${a.name} is already locked.`);
        if (def.id === "account.unlock" && !a.locked) throw new OpsError(409, `${a.name} isn't locked.`);
        const admins = m.accounts.filter((x) => x.admin && !x.locked);
        const warnings = def.id === "account.lock" && a.admin && admins.length <= 1 ? [`${a.name} is the last unlocked admin on ${m.name}.`] : [];
        if (def.id === "account.lock") return {
          summary: `Lock ${a.display} (${a.name}) ${on}`, steps: [`Disable sign-in for ${a.name}`, "End their open sessions"],
          impact: `${a.display} can't sign in until unlocked.`, backout: `Unlock ${a.name} (Unlock account).`,
          undo: { machineId: m.id, action: "account.unlock", target: a.name, params: {} }, warnings,
        };
        if (def.id === "account.unlock") return {
          summary: `Unlock ${a.display} (${a.name}) ${on}`, steps: [`Enable sign-in for ${a.name}`, `Reset the failed-logon count (now ${a.failedLogons})`],
          impact: `${a.display} can sign in again.`, backout: `Lock ${a.name} again (Lock account).`,
          undo: { machineId: m.id, action: "account.lock", target: a.name, params: {} },
          warnings: a.failedLogons >= 5 ? [`${a.failedLogons} failed sign-ins recently. Check it was the user before unlocking.`] : [],
        };
        return {
          summary: `Require ${a.name} to set a new password at next sign-in ${on}`, steps: [`Set "must change password" on ${a.name}`],
          impact: "No password is created, shown or sent. The user picks one at next sign-in.",
          backout: "Clear the flag in the directory console (not offered here).", undo: null,
        };
      }
      case "interface.disable":
      case "interface.enable":
      case "interface.vlan": {
        const i = iface(m, req.target);
        if (def.id === "interface.disable" && i.adminState === "down") throw new OpsError(409, `${i.name} is already shut.`);
        if (def.id === "interface.enable" && i.adminState === "up") throw new OpsError(409, `${i.name} is already up.`);
        if (def.id === "interface.vlan") {
          if (i.uplink) throw new OpsError(400, `${i.name} is an uplink/trunk. VLAN changes are for access ports.`);
          const vlan = Number(p.vlan);
          if (i.vlan === vlan) throw new OpsError(409, `${i.name} is already on VLAN ${vlan}.`);
          return {
            summary: `Move ${i.name} ${on} from VLAN ${i.vlan ?? "none"} to VLAN ${vlan}`,
            steps: ["interface " + i.name, `switchport access vlan ${vlan}`, "Save the running config"],
            impact: `${i.description || "The device on this port"} drops briefly and gets an address on VLAN ${vlan}.`,
            backout: `Put ${i.name} back on VLAN ${i.vlan} (Change access VLAN).`,
            undo: i.vlan ? { machineId: m.id, action: "interface.vlan", target: i.name, params: { vlan: i.vlan } } : null,
          };
        }
        const down = def.id === "interface.disable";
        return {
          summary: `${down ? "Shut" : "Bring up"} ${i.name} ${on}${i.description ? ` (${i.description})` : ""}`,
          steps: [`interface ${i.name}`, down ? "shutdown" : "no shutdown", "Save the running config"],
          impact: down ? `${i.description || "Whatever is connected"} loses its link.` : "The link comes back once the other end answers.",
          backout: down ? `Bring ${i.name} up again (Bring interface up). If this cuts off management, use the console port.` : `Shut ${i.name} again.`,
          undo: { machineId: m.id, action: down ? "interface.enable" : "interface.disable", target: i.name, params: {} },
          risk: down && i.uplink ? "high" : undefined,
          warnings: down && i.uplink ? [`${i.name} is an uplink: everything beyond it, possibly including this dashboard's path to ${m.name}, goes dark.`] : [],
        };
      }
      case "firewall.block": {
        const src = String(p.source);
        checkCidr(src);
        if (m.firewallRules.some((r) => r.action === "deny" && r.source === src)) throw new OpsError(409, `${src} is already blocked ${on}.`);
        return {
          summary: `Block traffic from ${src} ${on}`,
          steps: [`Add rule: deny ${src} → any, all ports, at the top of the policy`, "Commit the policy", "Log matches for 24 h"],
          impact: `Anything from ${src} is dropped, including replies to connections it already has.`,
          backout: "Remove the rule (Remove block rule). It is tagged as added by this dashboard.",
          undo: null,
          warnings: isPrivate(src) ? [`${src} is inside a private range: this can cut off your own machines.`] : [],
        };
      }
      case "firewall.unblock": {
        const r = m.firewallRules.find((x) => x.id === req.target);
        if (!r) throw new OpsError(404, `No rule ${req.target} ${on}.`);
        if (r.createdBy !== "dashboard") throw new OpsError(400, "Only rules this dashboard added can be removed here.");
        return {
          summary: `Remove rule ${r.id} (deny ${r.source}) ${on}`, steps: [`Delete rule ${r.id}`, "Commit the policy"],
          impact: `Traffic from ${r.source} is allowed again by the rules below it.`,
          backout: `Block ${r.source} again (Block source).`,
          undo: { machineId: m.id, action: "firewall.block", target: null, params: { source: r.source, note: r.note } },
        };
      }
      case "backup.run": {
        if (!m.backup) throw new OpsError(400, `${m.name} has no backup job.`);
        return {
          summary: `Back up ${m.name} now to ${m.backup.target}`,
          steps: ["Start an incremental backup outside the schedule", "Verify the job finished"],
          impact: "Extra disk and network load for a few minutes.", backout: "Nothing to undo. The extra restore point ages out with the normal retention.", undo: null,
        };
      }
    }
    throw new OpsError(400, `The demo provider can't run ${def.id}.`);
  }

  async execute(plan: Plan): Promise<ExecResult> {
    const m = this.fleet.find((x) => x.id === plan.machineId);
    if (!m) throw new OpsError(404, "machine is gone");
    const p = plan.params;
    const t = plan.target ?? "";
    const ok = (message: string, details: string[] = [], undo = plan.undo): ExecResult => { m.status = health(m); return { ok: true, message, details, undo }; };
    switch (plan.action) {
      case "volume.grow": { const d = disk(m, t); const add = Number(p.addGB); d.sizeGB = GB(d.sizeGB + add); d.growableGB = GB(d.growableGB - add); return ok(`${d.mount} is now ${d.sizeGB} GB (${pctUsed(d)} used).`); }
      case "volume.shrink": { const d = disk(m, t); const r = Number(p.removeGB); d.sizeGB = GB(d.sizeGB - r); d.growableGB = GB(d.growableGB + r); return ok(`${d.mount} is now ${d.sizeGB} GB (${pctUsed(d)} used).`, ["Snapshot kept for 7 days (demo)."]); }
      case "service.restart": { const s = service(m, t); s.state = "running"; return ok(`${s.display} restarted and is running.`); }
      case "service.start": { const s = service(m, t); s.state = "running"; return ok(`${s.display} is running.`); }
      case "service.stop": { const s = service(m, t); s.state = "stopped"; return ok(`${s.display} is stopped.`); }
      case "temp.clear": {
        const freed = GB(m.tempGB * tempShare(Number(p.olderThanDays)));
        m.tempGB = GB(m.tempGB - freed);
        const sys = m.disks[0];
        if (sys) sys.usedGB = GB(Math.max(0, sys.usedGB - freed));
        return ok(`Freed ${freed} GB${sys ? `; ${sys.mount} is ${pctUsed(sys)} used` : ""}.`);
      }
      case "patches.install": {
        const pt = m.patches!;
        const done = pt.pending.filter((x) => p.scope === "all" || x.severity === "critical");
        pt.pending = pt.pending.filter((x) => !done.includes(x));
        pt.lastPatched = new Date().toISOString();
        pt.rebootPending = true;
        return ok(`Installed ${done.length} update${done.length === 1 ? "" : "s"}. A restart is needed to finish.`, done.map((x) => x.id));
      }
      case "host.reboot": {
        m.uptimeHours = 0;
        if (m.patches) m.patches.rebootPending = false;
        for (const s of m.services) if (s.startup === "auto" && s.state === "failed") s.state = "running";
        m.cpu = Math.min(m.cpu, 0.35);
        return ok(`${m.name} restarted and checked in again.`);
      }
      case "account.lock": { const a = account(m, t); a.locked = true; return ok(`${a.name} is locked.`); }
      case "account.unlock": { const a = account(m, t); a.locked = false; a.failedLogons = 0; return ok(`${a.name} is unlocked.`); }
      case "account.force-reset": { const a = account(m, t); a.mustChangePassword = true; return ok(`${a.name} must set a new password at next sign-in.`); }
      case "interface.disable": { const i = iface(m, t); i.adminState = "down"; i.state = "down"; i.utilization = 0; return ok(`${i.name} is shut.`); }
      case "interface.enable": { const i = iface(m, t); i.adminState = "up"; i.state = i.description.includes("(unused)") ? "down" : "up"; return ok(`${i.name} is up${i.state === "down" ? " (no link: nothing plugged in)" : ""}.`); }
      case "interface.vlan": { const i = iface(m, t); i.vlan = Number(p.vlan); return ok(`${i.name} is on VLAN ${i.vlan}.`); }
      case "firewall.block": {
        const id = `R-${++this.ruleSeq}`;
        m.firewallRules.unshift({ id, action: "deny", source: String(p.source), dest: "any", port: "any", note: String(p.note ?? ""), createdBy: "dashboard" });
        return ok(`Rule ${id} blocks ${p.source}.`, [], { machineId: m.id, action: "firewall.unblock", target: id, params: {} });
      }
      case "firewall.unblock": { const i = m.firewallRules.findIndex((x) => x.id === t); const [r] = m.firewallRules.splice(i, 1); return ok(`Rule ${t} removed; ${r?.source} is no longer blocked.`); }
      case "backup.run": { const b = m.backup!; b.lastRun = new Date().toISOString(); b.ok = true; b.sizeGB = GB(b.sizeGB + 1.4); return ok(`Backup finished (${b.sizeGB} GB on ${b.target}).`); }
    }
    throw new OpsError(400, `The demo provider can't run ${plan.action}.`);
  }
}

// ---------- helpers ----------
function disk(m: Machine, id: string): Disk {
  const d = m.disks.find((x) => x.id === id || x.mount === id);
  if (!d) throw new OpsError(404, `No volume ${id} on ${m.name}.`);
  return d;
}
function service(m: Machine, name: string): Service {
  const s = m.services.find((x) => x.name === name);
  if (!s) throw new OpsError(404, `No service ${name} on ${m.name}.`);
  return s;
}
function account(m: Machine, name: string): Account {
  const a = m.accounts.find((x) => x.name === name);
  if (!a) throw new OpsError(404, `No account ${name} on ${m.name}.`);
  return a;
}
function iface(m: Machine, name: string): NetInterface {
  const i = m.interfaces.find((x) => x.name === name);
  if (!i) throw new OpsError(404, `No interface ${name} on ${m.name}.`);
  return i;
}
export function maxShrink(d: Disk): number {
  return Math.max(0, Math.floor(d.sizeGB - d.usedGB - Math.max(5, d.sizeGB * 0.1)));
}
const pctUsed = (d: Disk) => `${Math.round((d.usedGB / d.sizeGB) * 100)}%`;
/** Share of temp files older than N days (made-up curve). */
const tempShare = (days: number) => days <= 1 ? 0.95 : days <= 7 ? 0.8 : days <= 30 ? 0.5 : 0.2;

export function checkCidr(src: string): void {
  const [ip, bits] = src.split("/");
  const octets = (ip ?? "").split(".").map(Number);
  if (octets.length !== 4 || octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) throw new OpsError(400, `${src} isn't an IPv4 address or network.`);
  if (bits !== undefined && (!/^\d{1,2}$/.test(bits) || Number(bits) > 32)) throw new OpsError(400, `${src} has a bad prefix length.`);
  if (bits !== undefined && Number(bits) < 16) throw new OpsError(400, `/${bits} is too broad to block from here (the smallest allowed is /16).`);
}
function isPrivate(src: string): boolean {
  const [a, b] = src.split(".").map(Number);
  return a === 10 || a === 127 || (a === 172 && b! >= 16 && b! <= 31) || (a === 192 && b === 168);
}

/** Health from the numbers, the same rule for every provider's machines. */
export function health(m: Machine): Machine["status"] {
  if (m.status === "offline") return "offline";
  const diskFull = m.disks.some((d) => d.usedGB / d.sizeGB >= 0.9);
  const failed = m.services.some((s) => s.state === "failed" && s.startup === "auto");
  const linkDown = m.interfaces.some((i) => i.uplink && i.state === "down");
  return diskFull || failed || linkDown || m.cpu >= 0.9 || m.mem >= 0.93 ? "degraded" : "online";
}

// ---------- the made-up fleet ----------
function demoFleet(now: Date): Machine[] {
  const ago = (h: number) => new Date(now.getTime() - h * 3_600_000).toISOString();
  const base = { provider: "demo", demo: true, lastSeen: now.toISOString(), backup: null, patches: null, tempGB: 0 };
  const empty = () => ({ firewallRules: [] as Machine["firewallRules"], accounts: [] as Account[], interfaces: [] as NetInterface[], services: [] as Service[], disks: [] as Disk[] });
  const svc = (name: string, display: string, state: Service["state"] = "running", critical = false, startup: Service["startup"] = "auto"): Service => ({ name, display, state, startup, critical });
  const acct = (name: string, display: string, o: Partial<Account> = {}): Account => ({ name, display, locked: false, admin: false, lastLogon: ago(5), failedLogons: 0, mustChangePassword: false, ...o });
  const nic = (name: string, ip: string, o: Partial<NetInterface> = {}): NetInterface => ({ name, description: "", state: "up", adminState: "up", speedMbps: 1000, vlan: null, ip, utilization: 0.12, errors: 0, uplink: false, ...o });
  const winAdmins = () => [acct("demo.admin", "Demo Administrator", { admin: true, lastLogon: ago(30) })];
  const patch = (n: number, crit: number, days: number, reboot = false) => ({
    pending: [
      ...Array.from({ length: crit }, (_, i) => ({ id: `DEMO-KB${5040000 + i * 17}`, title: `Sample security update ${i + 1} (critical)`, severity: "critical" as const })),
      ...Array.from({ length: n - crit }, (_, i) => ({ id: `DEMO-KB${5030000 + i * 13}`, title: `Sample quality update ${i + 1}`, severity: (i % 2 ? "moderate" : "important") as "moderate" | "important" })),
    ], lastPatched: ago(days * 24), rebootPending: reboot,
  });
  const backup = (h: number, ok = true, size = 42): Machine["backup"] => ({ lastRun: ago(h), ok, sizeGB: size, target: "backup-01.demo:/vault" });

  const fleet: Machine[] = [
    { ...base, ...empty(), id: "dc-01", name: "dc-01.demo", kind: "server", os: "Windows Server 2022", site: "Demo HQ", role: "Domain controller, DNS", ip: "10.20.0.10",
      status: "online", cpu: 0.18, mem: 0.52, uptimeHours: 412, tempGB: 2.1,
      disks: [{ id: "C", mount: "C:", label: "System", fs: "NTFS", sizeGB: 120, usedGB: 71, growableGB: 40 }],
      services: [svc("NTDS", "Active Directory Domain Services", "running", true), svc("DNS", "DNS Server", "running", true), svc("Netlogon", "Netlogon", "running", true), svc("W32Time", "Windows Time"), svc("Spooler", "Print Spooler", "stopped", false, "disabled")],
      accounts: [...winAdmins(), acct("alex.demo", "Alex (demo)"), acct("jordan.demo", "Jordan (demo)", { locked: true, failedLogons: 7, lastLogon: ago(50) }), acct("taylor.demo", "Taylor (demo)", { lastLogon: ago(200) }), acct("svc-backup", "Backup service account", { lastLogon: ago(9) })],
      interfaces: [nic("Ethernet0", "10.20.0.10", { uplink: true, description: "Server LAN" })], patches: patch(3, 1, 12), backup: backup(9, true, 38) },
    { ...base, ...empty(), id: "fs-01", name: "fs-01.demo", kind: "server", os: "Windows Server 2022", site: "Demo HQ", role: "File server", ip: "10.20.0.21",
      status: "online", cpu: 0.27, mem: 0.61, uptimeHours: 1290, tempGB: 6.4,
      disks: [{ id: "C", mount: "C:", label: "System", fs: "NTFS", sizeGB: 100, usedGB: 58, growableGB: 0 }, { id: "D", mount: "D:", label: "Shares", fs: "NTFS", sizeGB: 500, usedGB: 463, growableGB: 250 }],
      services: [svc("LanmanServer", "Server (SMB shares)", "running", true), svc("DFSR", "DFS Replication"), svc("ShadowCopy", "Volume Shadow Copy", "running", false, "manual")],
      accounts: [...winAdmins()], interfaces: [nic("Ethernet0", "10.20.0.21", { uplink: true, description: "Server LAN", speedMbps: 10000, utilization: 0.41 })],
      patches: patch(6, 2, 41, true), backup: backup(9, true, 410) },
    { ...base, ...empty(), id: "sql-01", name: "sql-01.demo", kind: "server", os: "Windows Server 2019", site: "Demo HQ", role: "SQL Server (sample ERP database)", ip: "10.20.0.30",
      status: "online", cpu: 0.63, mem: 0.88, uptimeHours: 300, tempGB: 3.3,
      disks: [{ id: "C", mount: "C:", label: "System", fs: "NTFS", sizeGB: 120, usedGB: 66, growableGB: 0 }, { id: "E", mount: "E:", label: "Data", fs: "NTFS", sizeGB: 800, usedGB: 690, growableGB: 400 }, { id: "L", mount: "L:", label: "Logs", fs: "NTFS", sizeGB: 200, usedGB: 61, growableGB: 0 }],
      services: [svc("MSSQLSERVER", "SQL Server (MSSQLSERVER)", "running", true), svc("SQLSERVERAGENT", "SQL Server Agent", "failed"), svc("SQLBrowser", "SQL Server Browser", "stopped", false, "manual")],
      accounts: [...winAdmins(), acct("svc-sql", "SQL service account")], interfaces: [nic("Ethernet0", "10.20.0.30", { uplink: true, description: "Server LAN", speedMbps: 10000 })],
      patches: patch(2, 0, 20), backup: backup(33, false, 655) },
    { ...base, ...empty(), id: "web-01", name: "web-01.demo", kind: "server", os: "Ubuntu 24.04 LTS", site: "Demo HQ", role: "Web (nginx, sample shop)", ip: "10.20.1.11",
      status: "online", cpu: 0.34, mem: 0.47, uptimeHours: 720, tempGB: 1.2,
      disks: [{ id: "root", mount: "/", label: "root", fs: "ext4", sizeGB: 40, usedGB: 19, growableGB: 20 }, { id: "var", mount: "/var", label: "var", fs: "xfs", sizeGB: 60, usedGB: 47, growableGB: 30 }],
      services: [svc("nginx", "nginx web server", "running", true), svc("php8.3-fpm", "PHP FastCGI"), svc("fail2ban", "fail2ban"), svc("node_exporter", "Metrics exporter")],
      accounts: [acct("deploy.demo", "Deploy user (demo)", { admin: true }), acct("alex.demo", "Alex (demo)")],
      interfaces: [nic("eth0", "10.20.1.11", { uplink: true, description: "DMZ" })], patches: patch(14, 3, 33, true), backup: backup(10, true, 12) },
    { ...base, ...empty(), id: "web-02", name: "web-02.demo", kind: "server", os: "Ubuntu 24.04 LTS", site: "Demo HQ", role: "Web (nginx, sample shop)", ip: "10.20.1.12",
      status: "online", cpu: 0.94, mem: 0.71, uptimeHours: 720, tempGB: 9.8,
      disks: [{ id: "root", mount: "/", label: "root", fs: "ext4", sizeGB: 40, usedGB: 37.2, growableGB: 20 }, { id: "var", mount: "/var", label: "var", fs: "xfs", sizeGB: 60, usedGB: 29, growableGB: 30 }],
      services: [svc("nginx", "nginx web server", "running", true), svc("php8.3-fpm", "PHP FastCGI", "failed"), svc("fail2ban", "fail2ban"), svc("node_exporter", "Metrics exporter")],
      accounts: [acct("deploy.demo", "Deploy user (demo)", { admin: true })],
      interfaces: [nic("eth0", "10.20.1.12", { uplink: true, description: "DMZ", utilization: 0.78 })], patches: patch(14, 3, 33, true), backup: backup(10, true, 12) },
    { ...base, ...empty(), id: "app-01", name: "app-01.demo", kind: "server", os: "RHEL 9.4", site: "Demo Branch", role: "Line-of-business app (sample)", ip: "10.20.8.15",
      status: "online", cpu: 0.22, mem: 0.58, uptimeHours: 2210, tempGB: 4.0,
      disks: [{ id: "root", mount: "/", label: "rhel-root", fs: "xfs", sizeGB: 50, usedGB: 21, growableGB: 70 }, { id: "opt", mount: "/opt", label: "rhel-opt", fs: "xfs", sizeGB: 100, usedGB: 38, growableGB: 70 }],
      services: [svc("lob-app", "Sample LOB app", "running", true), svc("httpd", "Apache httpd"), svc("chronyd", "Time sync"), svc("auditd", "Audit daemon")],
      accounts: [acct("ops.demo", "Ops user (demo)", { admin: true }), acct("taylor.demo", "Taylor (demo)")],
      interfaces: [nic("ens192", "10.20.8.15", { uplink: true, description: "Branch servers" })], patches: patch(22, 5, 97, false), backup: backup(11, true, 64) },
    { ...base, ...empty(), id: "backup-01", name: "backup-01.demo", kind: "server", os: "Debian 12", site: "Demo HQ", role: "Backup target", ip: "10.20.0.40",
      status: "online", cpu: 0.11, mem: 0.33, uptimeHours: 3100, tempGB: 0.6,
      disks: [{ id: "root", mount: "/", label: "root", fs: "ext4", sizeGB: 30, usedGB: 11, growableGB: 0 }, { id: "vault", mount: "/vault", label: "vault", fs: "xfs", sizeGB: 4000, usedGB: 3120, growableGB: 2000 }],
      services: [svc("backup-agent", "Sample backup service", "running", true), svc("ssh", "OpenSSH server"), svc("smartd", "Disk health monitor")],
      accounts: [acct("ops.demo", "Ops user (demo)", { admin: true }), acct("svc-backup", "Backup service account")],
      interfaces: [nic("eno1", "10.20.0.40", { uplink: true, description: "Server LAN", speedMbps: 10000 })], patches: patch(4, 0, 15), backup: null },
    { ...base, ...empty(), id: "ws-fin-07", name: "ws-fin-07.demo", kind: "workstation", os: "Windows 11 23H2", site: "Demo HQ", role: "Finance desk", ip: "10.20.10.57",
      status: "online", cpu: 0.08, mem: 0.44, uptimeHours: 30, tempGB: 3.9,
      disks: [{ id: "C", mount: "C:", label: "OS", fs: "NTFS", sizeGB: 256, usedGB: 171, growableGB: 0 }],
      services: [svc("WinDefend", "Microsoft Defender Antivirus", "running", true), svc("wuauserv", "Windows Update", "running", false, "manual"), svc("Spooler", "Print Spooler")],
      accounts: [acct("kim.demo", "Kim (demo)", { locked: true, failedLogons: 6, lastLogon: ago(20) }), ...winAdmins()],
      interfaces: [nic("Ethernet", "10.20.10.57", { uplink: true, description: "Desk port" })], patches: patch(5, 2, 26, true), backup: null },
    { ...base, ...empty(), id: "ws-dev-12", name: "ws-dev-12.demo", kind: "workstation", os: "Windows 11 24H2", site: "Demo HQ", role: "Developer workstation", ip: "10.20.10.112",
      status: "online", cpu: 0.41, mem: 0.79, uptimeHours: 190, tempGB: 18.6,
      disks: [{ id: "C", mount: "C:", label: "OS", fs: "NTFS", sizeGB: 512, usedGB: 489, growableGB: 0 }, { id: "D", mount: "D:", label: "Code", fs: "NTFS", sizeGB: 1000, usedGB: 402, growableGB: 0 }],
      services: [svc("WinDefend", "Microsoft Defender Antivirus", "running", true), svc("com.docker.service", "Docker Desktop Service"), svc("wuauserv", "Windows Update", "running", false, "manual")],
      accounts: [acct("sam.demo", "Sam (demo)", { admin: true }), ...winAdmins()],
      interfaces: [nic("Ethernet", "10.20.10.112", { uplink: true, description: "Desk port" }), nic("vEthernet (WSL)", "172.29.0.1", { description: "WSL virtual switch", utilization: 0.02 })], patches: patch(2, 0, 9), backup: null },
    { ...base, ...empty(), id: "lt-sales-03", name: "lt-sales-03.demo", kind: "workstation", os: "Windows 11 23H2", site: "Remote", role: "Sales laptop", ip: "10.20.40.33",
      status: "offline", cpu: 0, mem: 0, uptimeHours: 0, lastSeen: ago(76), tempGB: 5.2,
      disks: [{ id: "C", mount: "C:", label: "OS", fs: "NTFS", sizeGB: 256, usedGB: 140, growableGB: 0 }],
      services: [svc("WinDefend", "Microsoft Defender Antivirus", "running", true)],
      accounts: [acct("jordan.demo", "Jordan (demo)")], interfaces: [nic("Wi-Fi", "10.20.40.33", { uplink: true, description: "Wireless" })], patches: patch(9, 3, 52), backup: null },

    { ...base, ...empty(), id: "core-sw-01", name: "core-sw-01.demo", kind: "switch", os: "Demo NOS 17.9 (sample)", site: "Demo HQ", role: "Core switch", ip: "10.20.0.2",
      status: "online", cpu: 0.21, mem: 0.39, uptimeHours: 5400,
      interfaces: [
        nic("Te1/1/1", "", { uplink: true, description: "Uplink to edge-rtr-01", speedMbps: 10000, vlan: null, utilization: 0.36 }),
        nic("Te1/1/2", "", { uplink: true, description: "Trunk to access-sw-02", speedMbps: 10000, vlan: null, utilization: 0.22 }),
        nic("Gi1/0/1", "", { description: "fs-01", vlan: 20, utilization: 0.41 }),
        nic("Gi1/0/2", "", { description: "sql-01", vlan: 20, utilization: 0.33 }),
        nic("Gi1/0/3", "", { description: "web-01", vlan: 30, utilization: 0.18 }),
        nic("Gi1/0/4", "", { description: "web-02", vlan: 30, utilization: 0.71, errors: 1840 }),
        nic("Gi1/0/5", "", { description: "Printer, 2nd floor", vlan: 60, utilization: 0.01 }),
        nic("Gi1/0/6", "", { description: "(unused)", vlan: 99, state: "down", adminState: "down", utilization: 0 }),
        nic("Gi1/0/7", "", { description: "Conference room", vlan: 10, utilization: 0.03 }),
        nic("Vlan1", "10.20.0.2", { uplink: true, description: "Management", vlan: 1, utilization: 0.01 }),
      ] },
    { ...base, ...empty(), id: "edge-rtr-01", name: "edge-rtr-01.demo", kind: "router", os: "Demo RouterOS 7 (sample)", site: "Demo HQ", role: "Internet edge router", ip: "10.20.0.1",
      status: "online", cpu: 0.29, mem: 0.48, uptimeHours: 2900,
      interfaces: [
        nic("wan0", "203.0.113.2", { uplink: true, description: "ISP circuit (sample)", speedMbps: 1000, utilization: 0.52 }),
        nic("lan0", "10.20.0.1", { uplink: true, description: "To core-sw-01", speedMbps: 10000, utilization: 0.36 }),
        nic("tun-branch", "10.255.0.1", { description: "VPN to Demo Branch", speedMbps: 200, utilization: 0.12 }),
      ] },
    { ...base, ...empty(), id: "fw-01", name: "fw-01.demo", kind: "firewall", os: "Demo FW 11.1 (sample)", site: "Demo HQ", role: "Perimeter firewall", ip: "10.20.0.3",
      status: "online", cpu: 0.37, mem: 0.55, uptimeHours: 2900,
      interfaces: [nic("ethernet1/1", "198.51.100.10", { uplink: true, description: "Outside", utilization: 0.49 }), nic("ethernet1/2", "10.20.0.3", { uplink: true, description: "Inside", utilization: 0.31 }), nic("ethernet1/3", "10.20.1.1", { description: "DMZ", utilization: 0.27 })],
      firewallRules: [
        { id: "R-010", action: "allow", source: "any", dest: "10.20.1.0/24", port: "443", note: "Public web (sample)", createdBy: "baseline" },
        { id: "R-020", action: "allow", source: "10.20.0.0/16", dest: "any", port: "any", note: "Outbound (sample)", createdBy: "baseline" },
        { id: "R-099", action: "deny", source: "any", dest: "any", port: "any", note: "Default deny", createdBy: "baseline" },
      ] },
    { ...base, ...empty(), id: "ap-lobby-01", name: "ap-lobby-01.demo", kind: "access-point", os: "Demo AP 6.6 (sample)", site: "Demo HQ", role: "Wi-Fi, lobby", ip: "10.20.0.51",
      status: "online", cpu: 0.12, mem: 0.3, uptimeHours: 96,
      interfaces: [nic("eth0", "10.20.0.51", { uplink: true, description: "PoE to core-sw-01 Gi1/0/7", utilization: 0.2 }), nic("radio0", "", { description: "2.4 GHz (guest SSID)", speedMbps: 300, utilization: 0.08 }), nic("radio1", "", { description: "5 GHz (staff SSID)", speedMbps: 1200, utilization: 0.26 })] },
  ];
  for (const m of fleet) m.status = health(m);
  return fleet;
}
