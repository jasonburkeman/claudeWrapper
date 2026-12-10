// Agent provider: the intended way to reach real machines. (For THIS computer, read-only, see
// local.ts.) A STUB for now: it loads, shows in the
// Ops view as "not built yet", and refuses to plan or run anything. The design is in docs/ops.md.
//
// Shape of the real thing (so the stub's interface matches it):
//   - A small agent runs on each host as a least-privilege service. It makes OUTBOUND HTTPS
//     connections only (long-poll to the dashboard on this PC); no inbound port is opened anywhere.
//   - Each agent is enrolled once with a one-time code and keeps its own Ed25519 key; the
//     dashboard keeps its own signing key. Jobs are signed by the dashboard and checked by the
//     agent; results are signed by the agent.
//   - The agent has its own allowlist of action ids and parameter bounds and refuses anything
//     else, even a correctly signed job. So a compromised dashboard still can't run arbitrary
//     commands.
//   - Inventory (disks, services, patches, accounts, interfaces) is reported by the agent on a
//     schedule; plan() reads that cached state, execute() queues a signed job and waits for its result.
//   - Network gear that can't run an agent is reached by a "collector" agent on a nearby host,
//     using SSH/NETCONF/vendor APIs with per-device credentials kept on that host only.
//
// The hosted site never loads this provider (OpsEngine demoOnly), and the hosted container's
// egress only allows Anthropic and GitHub, so it couldn't reach an agent anyway.

import { readFileSync } from "node:fs";
import { OpsError } from "./errors.js";
import type { LocalProviderConfig } from "./local.js";
import type { ExecResult, Machine, OpsProvider, ProviderInfo, ProviderPlan } from "./types.js";

export interface AgentProviderConfig { type: "agent"; id?: string; label?: string }

export class AgentProvider implements OpsProvider {
  readonly id: string;
  constructor(private cfg: AgentProviderConfig) {
    this.id = cfg.id ?? "agents";
  }
  info(): ProviderInfo {
    return { id: this.id, label: this.cfg.label ?? "Host agents", type: "agent", demo: false, configured: false,
      detail: "Not built yet. Real machines will be reached by an outbound-only agent on each host; see docs/ops.md for the design and how to add it." };
  }
  async inventory(): Promise<Machine[]> { return []; }
  supports(): string[] { return []; }
  async plan(): Promise<ProviderPlan> { throw new OpsError(501, "The host agent provider isn't built yet (see docs/ops.md)."); }
  async execute(): Promise<ExecResult> { throw new OpsError(501, "The host agent provider isn't built yet (see docs/ops.md)."); }
}

/**
 * ~/.claudewrapper/ops.json on the PC. Example:
 *   { "demoFleet": true, "providers": [ { "type": "local" }, { "type": "agent", "label": "Office servers" } ] }
 * demoFleet (default true) keeps the made-up fleet visible next to real providers.
 * Without a providers list: this computer (read-only, see local.ts) and the agent stub.
 */
export type ProviderConfig = AgentProviderConfig | LocalProviderConfig;
export interface OpsConfig { demoFleet: boolean; providers: ProviderConfig[] }

export function loadOpsConfig(path: string | null): OpsConfig {
  const cfg: OpsConfig = { demoFleet: true, providers: [{ type: "local" }, { type: "agent" }] };
  if (!path) return cfg;
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(path, "utf8")); } catch { return cfg; }
  if (!raw || typeof raw !== "object") return cfg;
  const r = raw as Record<string, unknown>;
  if (typeof r.demoFleet === "boolean") cfg.demoFleet = r.demoFleet;
  if (Array.isArray(r.providers)) {
    cfg.providers = r.providers.filter((p): p is ProviderConfig => Boolean(p) && typeof p === "object" && ["agent", "local"].includes((p as { type?: unknown }).type as string))
      .map((p) => ({ type: p.type, ...(typeof p.id === "string" && /^[\w-]{1,40}$/.test(p.id) ? { id: p.id } : {}), ...(typeof p.label === "string" ? { label: p.label.slice(0, 60) } : {}) }) as ProviderConfig);
  }
  return cfg;
}
