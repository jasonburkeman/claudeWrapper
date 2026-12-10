import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ACTIONS, CAPABILITIES } from "../src/ops/actions.ts";
import { AgentProvider, loadOpsConfig } from "../src/ops/agent.ts";
import { DemoOpsProvider, checkCidr, maxShrink } from "../src/ops/demo.ts";
import { OpsEngine, validateParams } from "../src/ops/engine.ts";
import { OpsError } from "../src/ops/errors.ts";
import { startServer } from "../src/server.ts";

const demoEngine = (now?: () => Date) => new OpsEngine([new DemoOpsProvider(now)], { demoOnly: true, now });
const machine = async (e: OpsEngine, id: string) => (await e.overview()).machines.find((m) => m.id === id)!;
const rejects = (p: Promise<unknown>, status: number, re?: RegExp) => assert.rejects(p, (e: unknown) => e instanceof OpsError && e.status === status && (!re || re.test(e.message)));

test("demo fleet: servers, workstations and network gear, all marked demo with .demo names", async () => {
  const o = await demoEngine().overview();
  assert.ok(o.demoOnly);
  const kinds = new Set(o.machines.map((m) => m.kind));
  for (const k of ["server", "workstation", "switch", "router", "firewall", "access-point"]) assert.ok(kinds.has(k as never), k);
  assert.ok(o.machines.every((m) => m.demo && m.name.endsWith(".demo") && m.provider === "demo"));
  assert.ok(o.machines.some((m) => m.status === "degraded"), "some trouble to look at");
  assert.ok(o.machines.some((m) => m.status === "offline"));
  assert.equal(o.providers.length, 1);
});

test("every catalog action is supported by the demo provider, and the capability map points at real actions", () => {
  const supported = new DemoOpsProvider().supports();
  for (const a of ACTIONS) assert.ok(supported.includes(a.id), a.id);
  const ids = new Set(ACTIONS.map((a) => a.id));
  for (const area of CAPABILITIES) for (const it of area.items) for (const a of it.actions ?? []) assert.ok(ids.has(a), a);
});

test("hosted/demo engine refuses a non-demo provider", () => {
  assert.throws(() => new OpsEngine([new AgentProvider({ type: "agent" })], { demoOnly: true }), /only runs the demo fleet/);
});

test("grow volume: preview changes nothing, execute applies it once, undo offered, audit has both", async () => {
  const e = demoEngine();
  const before = (await machine(e, "fs-01")).disks.find((d) => d.id === "D")!;
  const plan = await e.preview({ machineId: "fs-01", action: "volume.grow", target: "D", params: { addGB: 50 } }, "tester");
  assert.equal(plan.destructive, false);
  assert.equal(plan.confirmPhrase, null);
  assert.match(plan.backout, /Shrink D:/);
  assert.deepEqual(plan.undo, { machineId: "fs-01", action: "volume.shrink", target: "D", params: { removeGB: 50 } });
  assert.equal((await machine(e, "fs-01")).disks.find((d) => d.id === "D")!.sizeGB, before.sizeGB, "preview is read-only");
  const r = await e.execute(plan.id, "", "tester");
  assert.ok(r.result.ok);
  assert.equal((await machine(e, "fs-01")).disks.find((d) => d.id === "D")!.sizeGB, before.sizeGB + 50);
  await rejects(e.execute(plan.id, "", "tester"), 404, /already used/);
  const phases = e.recentAudit().map((a) => a.phase);
  assert.deepEqual(phases.slice(0, 2), ["executed", "preview"]);
  assert.equal(e.recentAudit()[0]!.user, "tester");
});

test("grow volume: can't exceed unallocated space", async () => {
  await rejects(demoEngine().preview({ machineId: "fs-01", action: "volume.grow", target: "D", params: { addGB: 9999 } }, "t"), 400);
  await rejects(demoEngine().preview({ machineId: "fs-01", action: "volume.grow", target: "C", params: { addGB: 5 } }, "t"), 400, /at most 0 GB/);
});

test("shrink volume is destructive: typed machine name required, wrong text refused and audited", async () => {
  const e = demoEngine();
  const plan = await e.preview({ machineId: "sql-01", action: "volume.shrink", target: "L", params: { removeGB: 20 } }, "t");
  assert.equal(plan.destructive, true);
  assert.equal(plan.confirmPhrase, "sql-01.demo");
  await rejects(e.execute(plan.id, "yes", "t"), 400, /Type sql-01\.demo/);
  assert.equal(e.recentAudit()[0]!.phase, "refused");
  const r = await e.execute(plan.id, " sql-01.demo ", "t");
  assert.ok(r.result.ok);
  assert.equal((await machine(e, "sql-01")).disks.find((d) => d.id === "L")!.sizeGB, 180);
});

test("shrink keeps 10% free", async () => {
  assert.equal(maxShrink({ id: "x", mount: "x", label: "", fs: "", sizeGB: 100, usedGB: 50, growableGB: 0 }), 40);
  await rejects(demoEngine().preview({ machineId: "fs-01", action: "volume.shrink", target: "D", params: { removeGB: 5 } }, "t"), 400, /no room|at most/);
});

test("plans expire after 10 minutes", async () => {
  let t = Date.parse("2026-12-09T12:00:00Z");
  const e = demoEngine(() => new Date(t));
  const plan = await e.preview({ machineId: "web-02", action: "temp.clear", params: {} }, "t");
  t += 11 * 60_000;
  await rejects(e.execute(plan.id, "", "t"), 410);
});

test("services: state checks, critical stop needs confirmation, restart fixes nothing that's stopped", async () => {
  const e = demoEngine();
  await rejects(e.preview({ machineId: "web-02", action: "service.restart", target: "php8.3-fpm" }, "t"), 409, /use Start/);
  const start = await e.preview({ machineId: "web-02", action: "service.start", target: "php8.3-fpm" }, "t");
  await e.execute(start.id, "", "t");
  assert.equal((await machine(e, "web-02")).services.find((s) => s.name === "php8.3-fpm")!.state, "running");
  const stopNginx = await e.preview({ machineId: "web-02", action: "service.restart", target: "nginx" }, "t");
  assert.equal(stopNginx.destructive, true, "restarting a critical service asks for the name");
  assert.ok(stopNginx.warnings.length > 0);
});

test("accounts: lock/unlock with undo; unlock warns about failed logons", async () => {
  const e = demoEngine();
  const u = await e.preview({ machineId: "ws-fin-07", action: "account.unlock", target: "kim.demo" }, "t");
  assert.ok(u.warnings.some((w) => /failed sign-ins/.test(w)));
  await e.execute(u.id, "", "t");
  const a = (await machine(e, "ws-fin-07")).accounts.find((x) => x.name === "kim.demo")!;
  assert.equal(a.locked, false);
  assert.equal(a.failedLogons, 0);
  assert.equal(u.undo?.action, "account.lock");
});

test("network: shutting an uplink is high risk; VLAN change refused on uplinks; actions limited to device kinds", async () => {
  const e = demoEngine();
  const p = await e.preview({ machineId: "core-sw-01", action: "interface.disable", target: "Te1/1/1" }, "t");
  assert.equal(p.risk, "high");
  assert.equal(p.confirmPhrase, "core-sw-01.demo");
  await rejects(e.preview({ machineId: "core-sw-01", action: "interface.vlan", target: "Te1/1/1", params: { vlan: 30 } }, "t"), 400, /uplink/);
  const v = await e.preview({ machineId: "core-sw-01", action: "interface.vlan", target: "Gi1/0/5", params: { vlan: 61 } }, "t");
  assert.deepEqual(v.undo?.params, { vlan: 60 });
  await rejects(e.preview({ machineId: "core-sw-01", action: "volume.grow", target: "C", params: { addGB: 1 } }, "t"), 400, /doesn't apply/);
});

test("firewall: block adds a rule, undo removes it; broad or bad ranges refused; baseline rules protected", async () => {
  const e = demoEngine();
  await rejects(e.preview({ machineId: "fw-01", action: "firewall.block", params: { source: "0.0.0.0/0" } }, "t"), 400, /too broad/);
  await rejects(e.preview({ machineId: "fw-01", action: "firewall.block", params: { source: "1.2.3.999" } }, "t"), 400);
  await rejects(e.preview({ machineId: "fw-01", action: "firewall.block", params: { source: "1.2.3.4; reboot" } }, "t"), 400);
  const p = await e.preview({ machineId: "fw-01", action: "firewall.block", params: { source: "203.0.113.45", note: "brute force" } }, "t");
  const r = await e.execute(p.id, "", "t");
  assert.equal(r.result.undo?.action, "firewall.unblock");
  const u = await e.preview(r.result.undo!, "t");
  await e.execute(u.id, "", "t");
  assert.ok(!(await machine(e, "fw-01")).firewallRules.some((x) => x.source === "203.0.113.45"));
  await rejects(e.preview({ machineId: "fw-01", action: "firewall.unblock", target: "R-099" }, "t"), 400, /Only rules/);
  assert.doesNotThrow(() => checkCidr("198.51.100.0/24"));
});

test("offline machines and unknown things are refused", async () => {
  const e = demoEngine();
  await rejects(e.preview({ machineId: "lt-sales-03", action: "temp.clear" }, "t"), 409, /offline/);
  await rejects(e.preview({ machineId: "nope", action: "temp.clear" }, "t"), 404);
  await rejects(e.preview({ machineId: "web-01", action: "rm.rf" }, "t"), 400, /Unknown action/);
  await rejects(e.preview({ machineId: "web-01", action: "temp.clear", params: { cmd: "x" } }, "t"), 400, /doesn't take/);
  await rejects(e.preview({ machineId: "web-01", action: "service.restart" }, "t"), 400, /needs a service/);
});

test("validateParams: defaults, numbers, ranges, select options", () => {
  const grow = ACTIONS.find((a) => a.id === "volume.grow")!;
  assert.deepEqual(validateParams(grow, {}), { addGB: 20 });
  assert.deepEqual(validateParams(grow, { addGB: "15" }), { addGB: 15 });
  assert.throws(() => validateParams(grow, { addGB: 0 }), /at least 1/);
  const patches = ACTIONS.find((a) => a.id === "patches.install")!;
  assert.throws(() => validateParams(patches, { scope: "everything" }), /choose one/);
});

test("PC config: agent stub listed but not configured; audit appended to disk", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cw-ops-"));
  try {
    assert.deepEqual(loadOpsConfig(null), { demoFleet: true, providers: [{ type: "local" }, { type: "agent" }] });
    const agent = new AgentProvider({ type: "agent" });
    assert.equal(agent.info().configured, false);
    const path = join(dir, "ops-audit.jsonl");
    const e = new OpsEngine([new DemoOpsProvider(), agent], { auditPath: path });
    const o = await e.overview();
    assert.equal(o.providers.length, 2);
    assert.ok(o.machines.every((m) => m.provider === "demo"));
    const p = await e.preview({ machineId: "web-01", action: "backup.run" }, "me");
    await e.execute(p.id, "", "me");
    const lines = readFileSync(path, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(lines.map((l) => l.phase), ["preview", "executed"]);
    assert.equal(new OpsEngine([new DemoOpsProvider()], { auditPath: path }).recentAudit().length, 2, "read back on start");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("HTTP: /api/ops needs the token; preview + execute round trip; demo mode is demo-only", async () => {
  const srv = await startServer({ port: 0, demo: true, storePath: null });
  try {
    const call = (method: string, p: string, body?: unknown) => globalThis.fetch(srv.url + p.slice(1), { method, headers: { "x-cw-token": srv.token, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
    assert.equal((await globalThis.fetch(srv.url + "api/ops")).status, 401);
    const o = await (await call("GET", "/api/ops")).json();
    assert.equal(o.demoOnly, true);
    assert.ok(o.machines.length >= 10);
    const plan = await (await call("POST", "/api/ops/preview", { machineId: "dc-01", action: "host.reboot" })).json();
    assert.equal(plan.confirmPhrase, "dc-01.demo");
    assert.equal((await call("POST", "/api/ops/execute", { planId: plan.id, confirm: "nope" })).status, 400);
    const r = await (await call("POST", "/api/ops/execute", { planId: plan.id, confirm: "dc-01.demo" })).json();
    assert.ok(r.result.ok);
    const audit = await (await call("GET", "/api/ops/audit")).json();
    assert.deepEqual(audit.audit.slice(0, 3).map((a: { phase: string }) => a.phase), ["executed", "refused", "preview"]);
    assert.equal(audit.audit[0].user, "you (this computer)");
    assert.equal((await call("POST", "/api/ops/preview", { machineId: "dc-01", action: "volume.grow", target: "Z", params: { addGB: 1 } })).status, 404);
  } finally { await srv.close(); }
});
