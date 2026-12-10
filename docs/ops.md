# Ops: sysadmin and network operations

The **Ops** tab shows the health of machines and network devices and runs actions on them.
Code: `src/ops/`. Tests: `test/ops.test.ts`.

## Where it runs

| Where | Providers loaded | Can touch real machines? |
|---|---|---|
| Hosted site (Cloudflare) | Demo fleet only (`OpsEngine` `demoOnly`, refuses anything else) | No. Also, the container's egress only allows Anthropic and GitHub. |
| `cw serve --demo` | Demo fleet only | No |
| PC, live mode | From `~/.claudewrapper/ops.json` (default: demo fleet + this computer + the agent stub) | Reads this computer only; runs nothing. The agent provider is still a stub |

The demo fleet is made up: `.demo` names, `10.20.x.x` inside, RFC 5737 documentation ranges
outside, accounts like `alex.demo`. Actions change only that in-memory data, which resets when
the app restarts. The UI labels it DEMO everywhere.

`~/.claudewrapper/ops.json` (PC only, optional):

```json
{ "demoFleet": true, "providers": [ { "type": "local" }, { "type": "agent", "label": "Office servers" } ] }
```

Without a `providers` list you get `local` and `agent`. List only the ones you want to drop one.

## This computer (`local` provider, read-only)

`src/ops/local.ts`, tests in `test/ops-local.test.ts`. The first real provider: it reads the PC the
dashboard runs on and never changes it.

| | What it does |
|---|---|
| `info()` | "This computer", `configured: true`, `readOnly: true` |
| `inventory()` | Real CPU (200 ms sample), memory, uptime, network interfaces (`node:os`), disks and services (fixed commands below), size of temp files (bounded walk of the temp folder). Cached 15 s. Status is `degraded` when a disk is 90%+ full, a service has failed, or memory is 95%+ used. No accounts, patches, backups or firewall rules yet. |
| `plan()` | Checks the request against that real state and returns the exact commands to run by hand. Supports `service.start` / `stop` / `restart` (service must exist and be in the right state; critical ones such as sshd, Dnscache or RpcSs need the typed name), `temp.clear` (counts the files that would go), `host.reboot` (warns it's the dashboard's own machine). Anything else is refused. |
| `execute()` | Never reached. The engine refuses plans from a read-only provider with 501 and audits it as `refused`; `execute()` throws as a second lock. The UI shows "Steps to run yourself" and no Run button. |

Commands it runs, only to read state. No shell (`execFile`), fixed arguments, 10 s timeout, and
nothing from a request ever goes into one (a test checks this). A missing or failing command just
leaves that part empty.

| OS | Disks | Services |
|---|---|---|
| Linux | `df -kPT` (skips tmpfs, overlay, squashfs, …) | `systemctl list-units --type=service --all`, `systemctl list-unit-files --type=service` |
| macOS | `df -kPl` | not listed yet |
| Windows | `powershell Get-CimInstance Win32_LogicalDisk` (fixed disks) | `powershell Get-Service` |

Next steps for this provider: accounts and pending patches in inventory; then running actions
needs the agent design below (least-privilege service and local allowlist), not the dashboard
process calling `sudo`.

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
`execute()`. Register it in `buildOps()` in `src/server.ts` (PC only). Set `readOnly: true` in
`info()` if it only previews: the engine then refuses to execute its plans. The engine does the generic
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
