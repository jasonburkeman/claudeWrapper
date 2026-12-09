# Ops: sysadmin and network operations

The **Ops** tab shows the health of machines and network devices and runs actions on them.
Code: `src/ops/`. Tests: `test/ops.test.ts`.

## Where it runs

| Where | Providers loaded | Can touch real machines? |
|---|---|---|
| Hosted site (Cloudflare) | Demo fleet only (`OpsEngine` `demoOnly`, refuses anything else) | No. Also, the container's egress only allows Anthropic and GitHub. |
| `cw serve --demo` | Demo fleet only | No |
| PC, live mode | From `~/.claudewrapper/ops.json` (default: demo fleet + the agent stub) | Not yet: the agent provider is a stub |

The demo fleet is made up: `.demo` names, `10.20.x.x` inside, RFC 5737 documentation ranges
outside, accounts like `alex.demo`. Actions change only that in-memory data, which resets when
the app restarts. The UI labels it DEMO everywhere.

`~/.claudewrapper/ops.json` (PC only, optional):

```json
{ "demoFleet": true, "providers": [ { "type": "agent", "label": "Office servers" } ] }
```

## The one path every action takes

```
Action button
   │  (parameters, if any)
   ▼
POST /api/ops/preview ──► engine: known action? applies to this kind of device? params valid?
   │                        machine online? ──► provider.plan(): checks real state, CHANGES NOTHING
   │                      ◄── Plan: summary, steps, impact, back-out, undo, risk, warnings
   │                          single use, expires in 10 min; audit "preview" (or "refused")
   ▼
User reads the plan. Destructive (or provider raised it): must type the machine's name.
   ▼
POST /api/ops/execute {planId, confirm} ──► engine: plan exists, not expired, confirm matches,
   │                                         no other action running on that machine
   │                                         ──► provider.execute(plan)
   ▼
Result + "Undo…" (the undo goes through preview again). Audit "executed" / "failed" / "refused".
```

The audit log keeps who (Access email on hosted, "you (this computer)" on the PC), when, machine,
action, target, parameters, outcome and the stated back-out. On the PC it is appended to
`~/.claudewrapper/ops-audit.jsonl`; on hosted and in demo mode it is in memory only.

## Adding an action

1. Add an `ActionDef` to `ACTIONS` in `src/ops/actions.ts`. Set `destructive: true` if it can lose
   data, cause an outage or lock someone out. Text parameters need a `pattern`.
2. Implement it in each provider's `plan()` (validate against the machine's state, describe
   steps, impact, back-out, undo) and `execute()`.
3. Mark it `ready` in `CAPABILITIES` and add tests. The UI picks it up from the catalog.

`CAPABILITIES` in the same file is the full sysadmin/network-engineering map, with what's
`planned` next (DNS, DHCP, trunks, routing neighbours, VPN, certificates, restores, …).

## Adding a provider

Implement `OpsProvider` (`src/ops/types.ts`): `info()`, `inventory()`, `supports()`, `plan()`,
`execute()`. Register it in `buildOps()` in `src/server.ts` (PC only). The engine does the generic
checks, so a provider only has to check things that depend on the real machine.

## Real machines: the agent design (not built yet)

The intended real provider is an **outbound-only agent** on each host. Why this one:

- **No inbound ports.** Hosts never accept connections from the dashboard; the agent long-polls
  the dashboard over HTTPS. Nothing new is exposed on the network, and it works through NAT.
- **No shared admin credentials in the dashboard.** Each agent runs as a least-privilege service
  (sudoers entries or a JEA endpoint limited to the commands it needs). The dashboard never holds
  domain admin or root passwords.
- **Two locks on every job.** Jobs are signed by the dashboard's key and the agent verifies them;
  the agent also has its **own local allowlist** of action ids and parameter bounds and refuses
  anything outside it, even a correctly signed job. A compromised dashboard still can't run
  arbitrary commands.
- **Enrolment:** a one-time code per host; the agent generates its own Ed25519 key pair and
  registers the public key. Revoking a host = deleting its key.
- **Results are signed by the agent** and go into the same audit log.
- **Network gear** that can't run an agent is reached by a *collector* agent on a nearby host
  (SSH/NETCONF/vendor API), with per-device credentials stored only on that host.

What's needed to build it: the agent itself (a small Go or .NET service for Windows and Linux),
the enrolment and poll endpoints on the PC dashboard, job signing, and an `AgentProvider` that
maps the catalog actions to agent jobs. The stub in `src/ops/agent.ts` already has the interface.

Alternatives considered: direct WinRM/SSH from the dashboard (needs inbound ports and stored
admin credentials: rejected as less secure), and vendor RMM APIs (fine later as another
provider, but adds a paid third party).
