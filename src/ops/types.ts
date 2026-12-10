// Ops (sysadmin and network engineering) module: shared types.
//
// Every capability is reached through an OpsProvider. The dashboard never talks to a machine
// directly: it asks a provider for its inventory, asks it to *plan* an action (a preview with the
// steps, impact and back-out), and only after the user confirms does it ask the provider to
// *execute* that exact plan. The engine (engine.ts) does the checks that must hold for every
// provider: known action, valid parameters, typed confirmation for destructive actions, single-use
// plans that expire, one action per machine at a time, and the audit log.
//
// Providers:
//   demo   (demo.ts)  fake machines and network devices with made-up data. The only provider the
//                     hosted site and demo mode ever load.
//   local  (local.ts) this computer, read-only: real inventory, plans that check real state and
//                     list the commands to run by hand. The engine never executes its plans.
//   agent  (agent.ts) the intended real design: an outbound-only agent on each host. A documented
//                     stub for now; see docs/ops.md.

export type DeviceKind = "server" | "workstation" | "switch" | "router" | "firewall" | "access-point";
export type Health = "online" | "degraded" | "offline";

export interface Disk {
  id: string;
  /** Mount point or drive letter, e.g. "C:" or "/var". */
  mount: string;
  label: string;
  fs: string;
  sizeGB: number;
  usedGB: number;
  /** Unallocated space the volume can grow into (same disk or volume group). */
  growableGB: number;
}
export interface Service {
  name: string;
  display: string;
  state: "running" | "stopped" | "failed";
  startup: "auto" | "manual" | "disabled";
  /** Stopping it takes something important down (shown in the plan, needs typed confirmation). */
  critical: boolean;
}
export interface Account {
  name: string;
  display: string;
  locked: boolean;
  admin: boolean;
  lastLogon: string | null;
  failedLogons: number;
  mustChangePassword: boolean;
}
export interface NetInterface {
  name: string;
  description: string;
  /** Operational state (link). */
  state: "up" | "down";
  /** What an admin set: "down" means shut. */
  adminState: "up" | "down";
  speedMbps: number;
  vlan: number | null;
  ip: string | null;
  /** 0..1 */
  utilization: number;
  errors: number;
  /** Uplinks and management interfaces: shutting them cuts off other things or this dashboard. */
  uplink: boolean;
}
export interface PatchItem { id: string; title: string; severity: "critical" | "important" | "moderate" }
export interface PatchStatus { pending: PatchItem[]; lastPatched: string; rebootPending: boolean }
export interface FirewallRule { id: string; action: "deny" | "allow"; source: string; dest: string; port: string; note: string; createdBy: string }
export interface BackupStatus { lastRun: string; ok: boolean; sizeGB: number; target: string }

export interface Machine {
  id: string;
  name: string;
  kind: DeviceKind;
  os: string;
  site: string;
  role: string;
  ip: string;
  status: Health;
  /** 0..1 */
  cpu: number;
  /** 0..1 */
  mem: number;
  uptimeHours: number;
  lastSeen: string;
  /** Temp and cache files that "clear temp" would remove. */
  tempGB: number;
  disks: Disk[];
  services: Service[];
  accounts: Account[];
  interfaces: NetInterface[];
  patches: PatchStatus | null;
  backup: BackupStatus | null;
  firewallRules: FirewallRule[];
  /** Provider that owns it. */
  provider: string;
  /** Made-up data from the demo provider. */
  demo: boolean;
}

export type ActionCategory = "storage" | "services" | "maintenance" | "identity" | "network" | "security" | "backup";
/** What on the machine the action works on; the request's target names it. */
export type TargetKind = "disk" | "service" | "account" | "interface" | "rule" | null;

export interface ActionParam {
  name: string;
  label: string;
  type: "number" | "text" | "select";
  options?: { value: string; label: string }[];
  min?: number;
  max?: number;
  /** Text params: what's allowed. Checked on the server. */
  pattern?: string;
  help?: string;
  default?: string | number;
}

export interface ActionDef {
  id: string;
  label: string;
  category: ActionCategory;
  description: string;
  kinds: DeviceKind[];
  target: TargetKind;
  params: ActionParam[];
  /** Data loss, an outage or lock-out is possible: the user must type the machine's name to run it. */
  destructive: boolean;
  risk: "low" | "medium" | "high";
}

export interface ActionRequest {
  machineId: string;
  action: string;
  target?: string | null;
  params?: Record<string, string | number>;
}

/** A validated request as providers see it: target is "" for actions without one. */
export interface PlanRequest { machineId: string; action: string; target: string; params: Record<string, string | number> }

/** What a provider returns when asked to plan: the engine adds ids, timing and confirmation. */
export interface ProviderPlan {
  summary: string;
  steps: string[];
  impact: string;
  /** How to put it back, in words. Always stated, even when the answer is "nothing to undo". */
  backout: string;
  /** The action that undoes this one, offered after it runs (it goes through preview again). */
  undo: ActionRequest | null;
  /** Provider can raise the risk for this case (e.g. stopping a critical service). */
  destructive?: boolean;
  risk?: ActionDef["risk"];
  warnings?: string[];
}

export interface Plan extends ProviderPlan {
  id: string;
  providerId: string;
  machineId: string;
  machineName: string;
  action: string;
  actionLabel: string;
  target: string | null;
  params: Record<string, string | number>;
  destructive: boolean;
  risk: ActionDef["risk"];
  warnings: string[];
  /** Destructive only: the user types this exactly to run it. */
  confirmPhrase: string | null;
  createdAt: string;
  expiresAt: string;
  demo: boolean;
  /** From a read-only provider: a preview to act on by hand; execute is refused. */
  readOnly: boolean;
}

export interface ExecResult {
  ok: boolean;
  message: string;
  details: string[];
  /** Same as the plan's, unless running it changed what undo means. */
  undo: ActionRequest | null;
}

export interface ProviderInfo {
  id: string;
  label: string;
  type: "demo" | "agent" | "local";
  demo: boolean;
  configured: boolean;
  /** Plans only: the engine refuses to execute its plans (the steps are for a person to run). */
  readOnly?: boolean;
  detail: string;
}

export interface OpsProvider {
  readonly id: string;
  info(): ProviderInfo;
  inventory(): Promise<Machine[]>;
  /** Action ids this provider can run (subset of the catalog in actions.ts). */
  supports(): string[];
  /** Check the target and parameters against the machine's real state and describe what will happen. Must not change anything. */
  plan(machine: Machine, def: ActionDef, req: PlanRequest): Promise<ProviderPlan>;
  /** Run a plan the user confirmed. */
  execute(plan: Plan): Promise<ExecResult>;
}

export interface AuditEntry {
  id: string;
  at: string;
  user: string;
  phase: "preview" | "executed" | "failed" | "refused";
  providerId: string;
  demo: boolean;
  machineId: string;
  machineName: string;
  action: string;
  target: string | null;
  params: Record<string, string | number>;
  planId: string | null;
  message: string;
  backout: string | null;
}
