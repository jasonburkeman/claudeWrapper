# Proposal: extend `model-effort-check` into a global routing skill

Status: draft for review

## What exists today

`model-effort-check` (account skill) gives a one-line Up/Down recommendation on the first substantive request or when difficulty shifts. Rubric: architecture/hard debugging/prod-security-schema/multi-file → Up; ordinary work → Sonnet; lookups/reformatting → Haiku. It never claims to switch and never repeats itself.

Gaps against the wrapper's rubric:

| Gap | Effect |
|---|---|
| No effort recommendation | Misses the cheaper lever (effort) that doesn't break the cache |
| No Fable tier | Can't recommend the top tier for long autonomous / repeatedly-failed work |
| No switch-cost awareness | Can recommend "Down" mid-session at a bad moment, paying a cache rebuild and losing reasoning |
| No permanent security/schema floor | A trivial follow-up inside a migration can get a "Down" |
| No escalation trigger list | "Failed twice" is mentioned but not repeat user pushback, red tests, etc. |

## Proposal

Keep the same skill name (so it stays global and nothing else needs re-wiring) and the same quiet-unless-needed behavior. Change the rubric and output so it matches [routing-rubric.md](routing-rubric.md) and can later be read by the wrapper as its policy source.

### Proposed SKILL.md

```markdown
---
name: model-effort-check
description: Recommend the right Claude model tier and effort for the current task, up or down, without thrashing. Use on the first substantive request and when task difficulty clearly changes.
---

# Model + effort check

Claude cannot switch its own model or effort. The user switches in the model picker (applies next message). This skill only recommends.

## When to run
- First substantive request of a chat.
- When difficulty clearly rises (lookup becomes a migration, a fix fails twice, user pushes back twice).
- Not every message. Verdict "stay" = say nothing.

## Tiers
Haiku (T0) < Sonnet (T1) < Opus (T2) < Fable (T3). Effort: low < medium < high < xhigh < max. Verify current model names if unsure.

## Rubric (first match sets a floor; floors only go up)
| Signal | Tier | Effort |
|---|---|---|
| Security, IAM, auth, secrets, certs, firewall, DNS | Opus | high |
| Schema, migrations, replication, data deletion, prod / live-customer data | Opus | high |
| Architecture, tradeoffs, "which approach", spec from scratch | Opus | high |
| Hard debugging, same hypothesis class failed twice | Opus, then Fable if it fails again | xhigh |
| Multi-file refactor | Opus | high |
| Long autonomous run (many tool calls, >30 min) | Fable | high |
| Ordinary coding, edits, analysis, drafting | Sonnet | medium |
| Lookup, reformat, bulk mechanical edit, quick Q&A | Haiku | low |

## Rules
1. Never recommend a downgrade on security or schema work. Once either appears in a chat, Opus is the floor for the rest of that chat.
2. Up or down is allowed, but every switch drops the prompt cache and the model's prior reasoning. Recommend "Down" mid-chat only at a natural boundary (task done, new topic) and when the rest of the work is clearly simple; on a long chat, suggest a fresh chat with a short summary instead. Don't recommend a switch twice within a few turns.
3. Prefer raising effort over raising model when the task needs more thinking but not a different capability class.
4. Unsure → Sonnet, never Haiku.
5. Never claim to have switched. Never block the answer on the check: answer first, check after.
6. If the user declines or ignores it, don't repeat it for the same task.

## Output (only when the verdict is not "stay")
`Model check: <Up to Opus|Up to Fable|Down to Haiku|Effort to high>, <reason under 12 words>. Switch in the picker; applies next message.`
```

## How the wrapper uses it

- Phase 1: the wrapper ships its own copy of the rubric (`routing-rubric.md` → `policy.json`). The skill and the wrapper are kept in sync by hand.
- Later: generate the skill's rubric table from `policy.json` so there's one source of truth.

## Rollout

1. Review this doc in the PR.
2. On approval, I'll put the SKILL.md above on a save card as an update to `model-effort-check` (you click save; nothing changes until then).
3. Back-out: the card's previous version is the current SKILL.md; re-save it to revert.
