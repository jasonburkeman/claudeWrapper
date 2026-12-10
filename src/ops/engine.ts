// Ops engine: the one path every action takes, whichever provider runs it.
//
//   preview(request)  -> validate -> provider.plan() -> Plan (single use, expires in 10 min) + audit "preview"
//   execute(planId, confirm) -> plan still valid? typed confirmation matches (destructive)?
//                      machine not busy? -> provider.execute() -> audit "executed" / "failed"
//
// Refusals are audited too. A provider never sees a request the catalog would reject.

import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { ACTION_BY_ID, ACTIONS, CAPABILITIES } from "./actions.js";
import { OpsError } from "./errors.js";
import type { ActionDef, ActionRequest, AuditEntry, ExecResult, Machine, OpsProvider, Plan } from "./types.js";

export const PLAN_TTL_MS = 10 * 60_000;
const AUDIT_KEEP = 500;

export interface OpsEngineOptions {
  /** Append-only JSON-lines audit file (the PC). null: keep it in memory only (hosted demo, demo mode, tests). */
  auditPath?: string | null;
  now?: () => Date;
  /** Hosted site and demo mode: only demo providers may be registered. */
  demoOnly?: boolean;
}

export class OpsEngine {
  private providers = new Map<string, OpsProvider>();
  private plans = new Map<string, Plan>();
  private busy = new Set<string>();
  private audit: AuditEntry[] = [];
  private now: () => Date;

  constructor(providers: OpsProvider[], private opts: OpsEngineOptions = {}) {
    this.now = opts.now ?? (() => new Date());
    for (const p of providers) {
      if (opts.demoOnly && !p.info().demo) throw new Error(`refusing to load ops provider "${p.id}": this dashboard only runs the demo fleet`);
      if (this.providers.has(p.id)) throw new Error(`duplicate ops provider id ${p.id}`);
      this.providers.set(p.id, p);
    }
    if (opts.auditPath) this.audit = readAudit(opts.auditPath).slice(-AUDIT_KEEP);
  }

  get demoOnly(): boolean { return Boolean(this.opts.demoOnly); }

  /** Everything the Ops view needs in one call. */
  async overview(): Promise<{ demoOnly: boolean; providers: ReturnType<OpsProvider["info"]>[]; machines: Machine[]; actions: (ActionDef & { providers: string[] })[]; capabilities: typeof CAPABILITIES; audit: AuditEntry[]; errors: { provider: string; error: string }[] }> {
    const machines: Machine[] = [];
    const errors: { provider: string; error: string }[] = [];
    for (const p of this.providers.values()) {
      if (!p.info().configured) continue;
      try { machines.push(...(await p.inventory()).map((m) => ({ ...m, provider: p.id }))); }
      catch (e) { errors.push({ provider: p.id, error: e instanceof Error ? e.message : String(e) }); }
    }
    const actions = ACTIONS.map((a) => ({ ...a, providers: [...this.providers.values()].filter((p) => p.supports().includes(a.id)).map((p) => p.id) }));
    return { demoOnly: this.demoOnly, providers: [...this.providers.values()].map((p) => p.info()), machines, actions, capabilities: CAPABILITIES, audit: this.recentAudit(100), errors };
  }

  recentAudit(n = 100): AuditEntry[] {
    return this.audit.slice(-n).reverse();
  }

  async preview(raw: unknown, user: string): Promise<Plan> {
    const req = parseRequest(raw);
    const { provider, machine, def } = await this.resolve(req);
    let params: Record<string, string | number>;
    try {
      params = validateParams(def, req.params);
      if (def.target && !req.target) throw new OpsError(400, `${def.label} needs a ${def.target} to work on.`);
      if (machine.status === "offline") throw new OpsError(409, `${machine.name} is offline (last seen ${machine.lastSeen}). Actions run when it checks in again.`);
    } catch (e) {
      this.record({ user, phase: "refused", provider, machine, action: def.id, target: req.target ?? null, params: req.params ?? {}, planId: null, message: errMsg(e), backout: null });
      throw e;
    }
    const full = { machineId: machine.id, action: def.id, target: def.target ? req.target ?? null : null, params };
    let pp;
    try { pp = await provider.plan(machine, def, { ...full, target: full.target ?? "" }); }
    catch (e) {
      this.record({ user, phase: "refused", provider, machine, action: def.id, target: full.target, params, planId: null, message: errMsg(e), backout: null });
      throw e;
    }
    const destructive = def.destructive || pp.destructive === true;
    const now = this.now();
    const plan: Plan = {
      ...pp,
      id: randomUUID(),
      providerId: provider.id,
      machineId: machine.id,
      machineName: machine.name,
      action: def.id,
      actionLabel: def.label,
      target: full.target,
      params,
      destructive,
      risk: pp.risk ?? def.risk,
      warnings: pp.warnings ?? [],
      confirmPhrase: destructive ? machine.name : null,
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + PLAN_TTL_MS).toISOString(),
      demo: provider.info().demo,
      readOnly: provider.info().readOnly === true,
    };
    this.prune();
    this.plans.set(plan.id, plan);
    this.record({ user, phase: "preview", provider, machine, action: def.id, target: plan.target, params, planId: plan.id, message: plan.summary, backout: plan.backout });
    return plan;
  }

  async execute(planId: string, confirm: string, user: string): Promise<{ plan: Plan; result: ExecResult }> {
    const plan = this.plans.get(planId);
    if (!plan) throw new OpsError(404, "That preview has expired or was already used. Preview the action again.");
    const provider = this.providers.get(plan.providerId)!;
    const refuse = (status: number, message: string): never => {
      this.recordPlan(user, "refused", plan, message);
      throw new OpsError(status, message);
    };
    if (Date.parse(plan.expiresAt) < this.now().getTime()) { this.plans.delete(planId); refuse(410, "That preview is more than 10 minutes old. Preview the action again so it reflects the machine as it is now."); }
    if (plan.readOnly) { this.plans.delete(planId); refuse(501, `${provider.info().label} is read-only: nothing runs from the dashboard. Use the steps in the preview.`); }
    if (plan.destructive && confirm.trim() !== plan.confirmPhrase) refuse(400, `Type ${plan.confirmPhrase} exactly to run this.`);
    if (this.busy.has(plan.machineId)) refuse(409, `Another action is running on ${plan.machineName}. Try again when it finishes.`);
    this.plans.delete(planId); // single use, whatever happens next
    this.busy.add(plan.machineId);
    try {
      const result = await provider.execute(plan);
      this.recordPlan(user, result.ok ? "executed" : "failed", plan, result.message);
      return { plan, result };
    } catch (e) {
      this.recordPlan(user, "failed", plan, errMsg(e));
      throw e instanceof OpsError ? e : new OpsError(502, `${plan.actionLabel} failed: ${errMsg(e)}`);
    } finally {
      this.busy.delete(plan.machineId);
    }
  }

  private async resolve(req: ActionRequest): Promise<{ provider: OpsProvider; machine: Machine; def: ActionDef }> {
    const def = ACTION_BY_ID.get(req.action);
    if (!def) throw new OpsError(400, `Unknown action ${req.action}.`);
    for (const provider of this.providers.values()) {
      if (!provider.info().configured) continue;
      const machine = (await provider.inventory()).find((m) => m.id === req.machineId);
      if (!machine) continue;
      if (!provider.supports().includes(def.id)) throw new OpsError(400, `${provider.info().label} can't run ${def.label} yet.`);
      if (!def.kinds.includes(machine.kind)) throw new OpsError(400, `${def.label} doesn't apply to a ${machine.kind}.`);
      return { provider, machine, def };
    }
    throw new OpsError(404, `No machine ${req.machineId}.`);
  }

  private prune(): void {
    const t = this.now().getTime();
    for (const [id, p] of this.plans) if (Date.parse(p.expiresAt) < t) this.plans.delete(id);
  }

  private recordPlan(user: string, phase: AuditEntry["phase"], plan: Plan, message: string): void {
    this.push({ id: randomUUID(), at: this.now().toISOString(), user, phase, providerId: plan.providerId, demo: plan.demo, machineId: plan.machineId, machineName: plan.machineName,
      action: plan.action, target: plan.target, params: plan.params, planId: plan.id, message, backout: plan.backout });
  }

  private record(e: { user: string; phase: AuditEntry["phase"]; provider: OpsProvider; machine: Machine; action: string; target: string | null; params: Record<string, unknown>; planId: string | null; message: string; backout: string | null }): void {
    this.push({ id: randomUUID(), at: this.now().toISOString(), user: e.user, phase: e.phase, providerId: e.provider.id, demo: e.provider.info().demo, machineId: e.machine.id,
      machineName: e.machine.name, action: e.action, target: e.target, params: cleanParams(e.params), planId: e.planId, message: e.message, backout: e.backout });
  }

  private push(entry: AuditEntry): void {
    this.audit.push(entry);
    if (this.audit.length > AUDIT_KEEP) this.audit.splice(0, this.audit.length - AUDIT_KEEP);
    if (this.opts.auditPath) {
      // Append-only on disk: the file keeps every entry even when memory keeps the last 500.
      mkdirSync(dirname(this.opts.auditPath), { recursive: true });
      appendFileSync(this.opts.auditPath, JSON.stringify(entry) + "\n", { mode: 0o600 });
    }
  }
}

// ---------- validation ----------
export function parseRequest(raw: unknown): ActionRequest {
  if (!raw || typeof raw !== "object") throw new OpsError(400, "expected a JSON object");
  const r = raw as Record<string, unknown>;
  const machineId = typeof r.machineId === "string" ? r.machineId : "";
  const action = typeof r.action === "string" ? r.action : "";
  if (!/^[\w.-]{1,80}$/.test(machineId)) throw new OpsError(400, "machineId is missing or invalid");
  if (!/^[\w.-]{1,60}$/.test(action)) throw new OpsError(400, "action is missing or invalid");
  const target = typeof r.target === "string" && r.target ? r.target : null;
  if (target !== null && (target.length > 120 || /[\u0000-\u001f]/.test(target))) throw new OpsError(400, "target is invalid");
  const params = r.params && typeof r.params === "object" && !Array.isArray(r.params) ? r.params as Record<string, string | number> : {};
  return { machineId, action, target, params };
}

export function validateParams(def: ActionDef, given: Record<string, unknown> = {}): Record<string, string | number> {
  const out: Record<string, string | number> = {};
  for (const k of Object.keys(given)) if (!def.params.some((p) => p.name === k)) throw new OpsError(400, `${def.label} doesn't take "${k}".`);
  for (const p of def.params) {
    let v = given[p.name];
    if ((v === undefined || v === "") && p.default !== undefined) v = p.default;
    if (v === undefined || v === "") {
      if (p.type === "text" && p.default === "") { out[p.name] = ""; continue; }
      throw new OpsError(400, `${p.label} is required.`);
    }
    if (p.type === "number") {
      const n = typeof v === "number" ? v : Number(String(v).trim());
      if (!Number.isFinite(n)) throw new OpsError(400, `${p.label} must be a number.`);
      if (p.min !== undefined && n < p.min) throw new OpsError(400, `${p.label} must be at least ${p.min}.`);
      if (p.max !== undefined && n > p.max) throw new OpsError(400, `${p.label} must be at most ${p.max}.`);
      out[p.name] = n;
    } else if (p.type === "select") {
      if (!p.options?.some((o) => o.value === v)) throw new OpsError(400, `${p.label}: choose one of ${p.options?.map((o) => o.value).join(", ")}.`);
      out[p.name] = String(v);
    } else {
      const s = String(v).trim();
      if (s.length > 200) throw new OpsError(400, `${p.label} is too long.`);
      if (p.pattern && !new RegExp(p.pattern).test(s)) throw new OpsError(400, `${p.label} isn't valid${p.help ? ` (${p.help})` : ""}.`);
      out[p.name] = s;
    }
  }
  return out;
}

function cleanParams(p: Record<string, unknown>): Record<string, string | number> {
  const out: Record<string, string | number> = {};
  for (const [k, v] of Object.entries(p).slice(0, 10)) if (typeof v === "number" || typeof v === "string") out[k.slice(0, 40)] = typeof v === "string" ? v.slice(0, 200) : v;
  return out;
}
function errMsg(e: unknown): string { return e instanceof Error ? e.message : String(e); }
function readAudit(path: string): AuditEntry[] {
  try {
    return readFileSync(path, "utf8").split("\n").filter(Boolean).flatMap((l) => { try { return [JSON.parse(l) as AuditEntry]; } catch { return []; } });
  } catch { return []; }
}
