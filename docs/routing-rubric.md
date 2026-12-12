# Routing rubric: task type → model + effort

Status: draft for review · Prices checked against Anthropic's pricing page 2026-12-12 `[verified, stale-able]`; the Costs tab warns once the table is 45 days old.

## 1. The tiers

| Tier | Model ID | $/1M in | $/1M out | Cache read $/1M | Use for |
|---|---|---|---|---|---|
| T0 | `claude-haiku-5-5` | 0.10 (≤100K ctx) / 0.50 | 0.50 / 2.50 | 0.01 / 0.05 | Lookups, reformatting, bulk mechanical edits, classification, summaries |
| T1 | `claude-sonnet-5-5` | 2.00 | 10.00 | 0.10 | Ordinary coding, edits, analysis, drafting |
| T2 | `claude-opus-5-5` | 4.00 | 20.00 | 0.20 | Architecture, hard debugging, multi-file refactors, risky ops |
| T3 | `claude-fable-5-2` | 8.00 | 40.00 | 0.20 | Long-horizon autonomous work, problems T2 failed on |

Effort (`output_config.effort`): `low` · `medium` · `high` · `xhigh` · `max`. Defaults differ per model (Opus 5.5 and Haiku 5.5 default to `medium`; Sonnet 5.5 defaults to `high`) — **the wrapper always sets effort explicitly**.

## 2. Rubric

Evaluate top to bottom; first matching row sets the **floor**. A floor can be raised by later signals, never lowered.

| # | Signal | Floor | Effort |
|---|---|---|---|
| 1 | **Security, IAM, auth, secrets, certs, firewall, DNS** | T2 | `high` |
| 2 | **Schema, migrations, replication, data deletion, prod/live-customer data** | T2 | `high` |
| 3 | Architecture, tradeoffs, "which approach", spec/design from scratch | T2 | `high` |
| 4 | Hard debugging; same hypothesis class failed twice | T2 → T3 on next failure | `xhigh` |
| 5 | Multi-file refactor (>3 files or cross-module) | T2 | `high` |
| 6 | Long autonomous run (>30 min expected, many tool calls) | T3 | `high` |
| 7 | Ordinary coding, single-file edits, analysis, drafting, review | T1 | `medium` |
| 8 | Quick Q&A, lookup, reformat, rename, bulk mechanical edit | T0 | `low` |
| 9 | Chit-chat / acknowledgement / "thanks" | stay on current, effort `low` | `low` |

## 3. Hard rules

1. **Never downgrade on security or schema work.** Once rows 1–2 fire in a session, the session's floor is T2 for its remaining life, even if later turns look trivial. A "simple" follow-up inside a migration is still part of the migration. Only Bart can override this, per session, and the override is logged (design §5.5).
2. **Two-way switching, with hysteresis.** Sessions move up and down. Up: when quality needs it (floor, escalation trigger, confident classifier). Down: only when the expected saving beats the cache-rebuild cost by the margin, at a natural boundary, and not within K turns of the last switch. Long sessions go down through a summary handoff, not the full history (design §5).
3. **Effort before model.** If a turn needs more thinking but not a different capability class, raise effort on the current model first. It's cheaper than a switch and, with per-message effort, doesn't break the cache.
4. **Escalation triggers (up)** (any one): same failure twice; tests still red after a fix attempt; user says "that's wrong" / re-asks; model reports low confidence; a rule-1/2 keyword appears.
5. **De-escalation triggers** (down, subject to rule 2): task completed, topic change toward rows 8–9, several consecutive trivial turns.
6. **User override wins.** A pinned model (`/model opus`, UI pin) disables auto-routing for that session; the wrapper still logs what it *would* have picked.
7. **Unknown → T1 `medium`.** Classifier confidence below threshold defaults to Sonnet, not Haiku. Misrouting down costs more than misrouting up.

## 4. Keyword hints for the classifier (non-exhaustive)

| Floor | Hint terms |
|---|---|
| T2 (rule 1) | auth, oauth, jwt, service/access/bearer/API/GitHub token, authorize, authentication, access control, privilege, path traversal, files outside the project folder, sandbox, secret, credential, password, IAM, RBAC, policy, cert, TLS, firewall, CVE, injection, XSS, CSRF, CORS, SSRF, RCE, encryption, PII |
| T2 (rule 2) | schema, migration, ALTER, DROP, TRUNCATE, index, replication, backfill, prod, production, customer data, retention, backup |
| T2 (rule 3) | architecture, design, tradeoff, approach, should we, compare, RFC, spec |
| T0 | rename, format, convert, list, what is, typo, lint, sort, regex for |

Keywords set a floor only; they never pull a task below what the classifier decided.

## 5. Labeled routing set

`eval/routing/cases.ts` holds about 60 prompts labeled with the task type and the cheapest acceptable tier. `npm run eval:classify` scores the free rules against it (no model calls, no spend), and `npm test` fails if any security/schema case lands below Opus, if anything that needs Sonnet lands on Haiku, or if type accuracy drops under 95%.

First run (2026-12-12), before the fixes in the same PR: 69% type accuracy, **9 security/schema prompts below Opus**, 5 long messages sent to Haiku because of an incidental "list", "sort", "convert" or "format". After: 98%, 0, 0. Fixes: more security and data wording (other users' data, signatures, injection, `*_API_KEY`, saved-state format, purging old data), "design" only counts as architecture when it's about a system, and a "simple" keyword only wins in a message of 14 words or fewer.

The rules were tuned against this set, so its score flatters them. Add every real misroute as a new case before fixing it, so the set keeps getting harder.
