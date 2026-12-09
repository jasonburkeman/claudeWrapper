// The action catalog: every action the Ops view knows, with its parameters and risk. Providers
// declare which of these they can run (OpsProvider.supports). Adding an action:
//   1. add an ActionDef here (destructive: true if it can lose data, cause an outage or lock someone out),
//   2. implement plan() and execute() for it in each provider that should support it,
//   3. add a test in test/ops.test.ts.
// The engine validates parameters against these definitions before any provider sees them.

import type { ActionDef, DeviceKind } from "./types.js";

const HOSTS: DeviceKind[] = ["server", "workstation"];
const NET: DeviceKind[] = ["switch", "router", "firewall", "access-point"];
const ALL: DeviceKind[] = [...HOSTS, ...NET];

export const ACTIONS: ActionDef[] = [
  // ---------- storage ----------
  {
    id: "volume.grow", label: "Grow volume", category: "storage", kinds: HOSTS, target: "disk", destructive: false, risk: "low",
    description: "Extend a volume into unallocated space. Online; no restart.",
    params: [{ name: "addGB", label: "Add (GB)", type: "number", min: 1, max: 4096, default: 20 }],
  },
  {
    id: "volume.shrink", label: "Shrink volume", category: "storage", kinds: HOSTS, target: "disk", destructive: true, risk: "high",
    description: "Give space back from a volume. Can fail or lose data if files sit at the end of the volume.",
    params: [{ name: "removeGB", label: "Remove (GB)", type: "number", min: 1, max: 4096, default: 10 }],
  },
  // ---------- services ----------
  {
    id: "service.restart", label: "Restart service", category: "services", kinds: HOSTS, target: "service", destructive: false, risk: "medium",
    description: "Stop and start a service. Brief interruption for whatever uses it.", params: [],
  },
  {
    id: "service.start", label: "Start service", category: "services", kinds: HOSTS, target: "service", destructive: false, risk: "low",
    description: "Start a stopped or failed service.", params: [],
  },
  {
    id: "service.stop", label: "Stop service", category: "services", kinds: HOSTS, target: "service", destructive: true, risk: "medium",
    description: "Stop a service until someone starts it again.", params: [],
  },
  // ---------- maintenance ----------
  {
    id: "temp.clear", label: "Clear temp files", category: "maintenance", kinds: HOSTS, target: null, destructive: false, risk: "low",
    description: "Delete temp and cache files older than the chosen age. Files in use are skipped.",
    params: [{ name: "olderThanDays", label: "Older than (days)", type: "number", min: 1, max: 365, default: 7 }],
  },
  {
    id: "patches.install", label: "Install patches", category: "maintenance", kinds: HOSTS, target: null, destructive: false, risk: "medium",
    description: "Install pending updates. Some need a restart to finish.",
    params: [{ name: "scope", label: "Which", type: "select", default: "critical", options: [{ value: "critical", label: "Critical only" }, { value: "all", label: "All pending" }] }],
  },
  {
    id: "host.reboot", label: "Restart machine", category: "maintenance", kinds: ALL, target: null, destructive: true, risk: "high",
    description: "Restart the whole machine or device. Everything on it is down until it is back.", params: [],
  },
  // ---------- identity ----------
  {
    id: "account.lock", label: "Lock account", category: "identity", kinds: HOSTS, target: "account", destructive: false, risk: "medium",
    description: "Block sign-in for an account (suspected compromise, leaver).", params: [],
  },
  {
    id: "account.unlock", label: "Unlock account", category: "identity", kinds: HOSTS, target: "account", destructive: false, risk: "low",
    description: "Allow sign-in again and reset the failed-logon count.", params: [],
  },
  {
    id: "account.force-reset", label: "Require new password", category: "identity", kinds: HOSTS, target: "account", destructive: false, risk: "low",
    description: "The user must set a new password at next sign-in. No password is shown or sent.", params: [],
  },
  // ---------- network ----------
  {
    id: "interface.disable", label: "Shut interface", category: "network", kinds: ALL, target: "interface", destructive: true, risk: "high",
    description: "Administratively shut an interface (port down). Anything behind it loses its link.", params: [],
  },
  {
    id: "interface.enable", label: "Bring interface up", category: "network", kinds: ALL, target: "interface", destructive: false, risk: "low",
    description: "Undo a shut (no shutdown).", params: [],
  },
  {
    id: "interface.vlan", label: "Change access VLAN", category: "network", kinds: ["switch"], target: "interface", destructive: false, risk: "medium",
    description: "Move a switch port to another VLAN. The device on it gets a new network.",
    params: [{ name: "vlan", label: "VLAN", type: "number", min: 1, max: 4094 }],
  },
  // ---------- security ----------
  {
    id: "firewall.block", label: "Block source", category: "security", kinds: ["firewall"], target: null, destructive: false, risk: "medium",
    description: "Add a deny rule at the top of the policy for an address or network.",
    params: [
      { name: "source", label: "Source IP or CIDR", type: "text", pattern: "^(\\d{1,3}\\.){3}\\d{1,3}(/\\d{1,2})?$", help: "e.g. 203.0.113.45 or 198.51.100.0/24" },
      { name: "note", label: "Reason", type: "text", pattern: "^[\\w .,:#()'/-]{0,120}$", default: "" },
    ],
  },
  {
    id: "firewall.unblock", label: "Remove block rule", category: "security", kinds: ["firewall"], target: "rule", destructive: false, risk: "medium",
    description: "Delete a deny rule this dashboard added.", params: [],
  },
  // ---------- backup ----------
  {
    id: "backup.run", label: "Back up now", category: "backup", kinds: HOSTS, target: null, destructive: false, risk: "low",
    description: "Start an extra backup job outside the schedule.", params: [],
  },
];

export const ACTION_BY_ID = new Map(ACTIONS.map((a) => [a.id, a]));

/**
 * Capability map: the whole sysadmin and network engineering surface the module is meant to
 * cover. "ready" items have an action above; "planned" ones are the list to build next. Shown in
 * the Ops view so the gaps are visible, and used as the to-do list for new actions.
 */
export interface Capability { area: string; items: { name: string; status: "ready" | "planned"; actions?: string[] }[] }
export const CAPABILITIES: Capability[] = [
  { area: "Storage", items: [
    { name: "Grow and shrink volumes", status: "ready", actions: ["volume.grow", "volume.shrink"] },
    { name: "Clear temp and caches", status: "ready", actions: ["temp.clear"] },
    { name: "Add or attach disks", status: "planned" }, { name: "Snapshots", status: "planned" },
    { name: "Quotas and file share permissions", status: "planned" }, { name: "Disk health (SMART)", status: "planned" },
  ] },
  { area: "Services and processes", items: [
    { name: "Start, stop, restart services", status: "ready", actions: ["service.start", "service.stop", "service.restart"] },
    { name: "Change startup type", status: "planned" }, { name: "Kill a process", status: "planned" }, { name: "Scheduled tasks and cron", status: "planned" },
  ] },
  { area: "Patching and lifecycle", items: [
    { name: "Install pending patches", status: "ready", actions: ["patches.install"] },
    { name: "Restart machines and devices", status: "ready", actions: ["host.reboot"] },
    { name: "Maintenance windows", status: "planned" }, { name: "Roll back an update", status: "planned" },
    { name: "Firmware updates (network gear)", status: "planned" }, { name: "Software install and remove", status: "planned" },
  ] },
  { area: "Identity and access", items: [
    { name: "Lock and unlock accounts", status: "ready", actions: ["account.lock", "account.unlock"] },
    { name: "Require a new password", status: "ready", actions: ["account.force-reset"] },
    { name: "Group membership", status: "planned" }, { name: "Disable stale accounts", status: "planned" },
    { name: "Local admin audit", status: "planned" }, { name: "MFA reset", status: "planned" },
  ] },
  { area: "Backup and recovery", items: [
    { name: "Run a backup now", status: "ready", actions: ["backup.run"] },
    { name: "Restore files", status: "planned" }, { name: "Verify restores", status: "planned" }, { name: "Retention policy", status: "planned" },
  ] },
  { area: "Switching and interfaces", items: [
    { name: "Shut and enable interfaces", status: "ready", actions: ["interface.disable", "interface.enable"] },
    { name: "Access VLAN changes", status: "ready", actions: ["interface.vlan"] },
    { name: "Trunks and allowed VLANs", status: "planned" }, { name: "Port security and 802.1X", status: "planned" },
    { name: "Spanning tree view", status: "planned" }, { name: "LLDP/CDP neighbours", status: "planned" },
  ] },
  { area: "Routing, firewall and VPN", items: [
    { name: "Block an address or network", status: "ready", actions: ["firewall.block", "firewall.unblock"] },
    { name: "Firewall rule review and NAT", status: "planned" }, { name: "Static routes", status: "planned" },
    { name: "BGP/OSPF neighbours", status: "planned" }, { name: "VPN tunnel status and reset", status: "planned" },
  ] },
  { area: "Network services", items: [
    { name: "DNS records", status: "planned" }, { name: "DHCP scopes and leases", status: "planned" },
    { name: "NTP and time drift", status: "planned" }, { name: "Certificates and expiry", status: "planned" },
    { name: "Wireless SSIDs and clients", status: "planned" },
  ] },
  { area: "Diagnostics and monitoring", items: [
    { name: "Fleet health: CPU, memory, disk, services, patches", status: "ready" },
    { name: "Ping, traceroute, DNS lookup from a host", status: "planned" }, { name: "Event and syslog search", status: "planned" },
    { name: "Config backup and diff (network gear)", status: "planned" }, { name: "SNMP and flow stats", status: "planned" },
  ] },
];
