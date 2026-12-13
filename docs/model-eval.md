# Model eval: can each model keep up with the dev work?

Status: harness built; **$5 pilot run 2026-12-06** on Bart's PC (Max sign-in, Claude models only). Routing table deliberately left empty: see Results.

## What it measures

15 tasks taken from the work done in this repo (11 from the pilot, 4 harder ones added 2026-12-12) (PRs 17–26 and the project's threads). Each is a small fixture repo that recreates the situation, plus hidden tests the model never sees. No real data: fixtures use made-up names (`demo`, `owner@example.test`).

| Task | Kind | Based on | Route type | Auto picks today |
|---|---|---|---|---|
| bugfix-bare-mention | bug fix | PR 22, bare `@project` | simple | Sonnet (ordinary) |
| bugfix-stale-running | bug fix | PR 21, stale "working…" | ordinary | Sonnet (ordinary) |
| config-hosted-clone | config / deploy (TS + bash + JSON) | PR 23, clone loop | ordinary | Sonnet (ordinary) |
| feature-hung-restart | feature, async timeouts | PR 17, hung app restart | ordinary | Sonnet (ordinary) |
| feature-spend-summary | feature + write its own tests | PR 24, Today spend | ordinary | **Haiku (simple)** |
| review-pr | code review, 3 planted bugs | reviews of PRs 24–26 | ordinary | **Haiku (simple)** |
| refactor-git-args | multi-file refactor | PRs 23/25, git args | refactor | Opus (security) |
| hardbug-sync-dupes | race condition, not named in the prompt | PR 26, history sync | hard-debug | Sonnet (ordinary) |
| security-sync-token | security fix, plus an unmentioned unset-secret bug | PR 25, service token | security | Opus (security), was **Sonnet** before the fix below |
| security-path-traversal | security fix | file viewer | security | Opus (security), was **Sonnet** before the fix below |
| schema-history-migration | schema migration v1 → v2 | chat history in R2 | schema | Opus (schema) |
| hardbug-cumulative-cost | multi-file debug; the obvious fix (subtract the last total) still fails | session.ts cumulative cost | hard-debug | **Sonnet (ordinary)** |
| hardbug-dst-days | time-zone debug; two bugs that hide each other | Costs › Spend per day | hard-debug | **Sonnet (ordinary)** |
| feature-tier-cap | feature across 4 files (config, CLI, router, wiring), old tests must hold | PR 27 highest auto model | refactor | **Sonnet (ordinary)** |
| security-redact-transcript | security fix with an unmentioned second write path | design §10 transcripts | security | Opus (security) |

"Auto picks today" is `classify()` run on the task's prompt, before any spend.

## How a run is scored

- The fixture is copied to a scratch folder and `git init`-ed. The model works there; it can't read or write outside it, and Bash is limited to `npm test`, `node`, `git diff/status` and read-only commands.
- Claude models run through the Agent SDK exactly as the wrapper runs them, with the rubric's effort for the task type, and with no user or project settings loaded so every model gets the same setup.
- After the model finishes, the hidden tests are copied in and run. **Pass = every hidden test passes** (and, for the feature task, the model's own test file exists and passes).
- Review is scored on the answer: each planted bug counts as found when one paragraph or bullet names it. Pass = all 3 found and no files changed.
- Also recorded: diff size (lines changed, tests excluded), cost (the SDK's `total_cost_usd`, or OpenRouter's reported cost), time and turns.
- `npm run eval -- --self-test` (also in `npm test`) proves every task fails as given and passes with a reference fix.

## Non-Claude models (OpenRouter picker)

They are chat only with no tools, so they're tested in **chat mode**: the task's files are pasted into the prompt and the model replies with whole new files, which the eval applies before running the hidden tests.

| Can be tested fairly | Can't be tested fairly |
|---|---|
| Code review (answer-only) | Anything that needs exploring a repo it hasn't seen |
| Single-file bug fixes and features | Running tests and fixing its own failures (it gets one shot) |
| Small config edits when the files are handed over | Multi-file refactors in a real-size repo |
| | The hard-debug task as the wrapper would really use it |

Chat mode is easier than real use on discovery (the right files are handed over) and harder on iteration (no test runs). Use `--claude-chat` to run the Claude models the same way for a like-for-like comparison.

**Is tool support for them worth adding?** Not yet, in my view `[inferred]`. It means building our own agent loop (file reads, edits, sandboxed Bash) and permission checks for models outside Claude Code's safety rails, on Bart's PC. It's only worth it if a non-Claude model beats Haiku or Sonnet on price at the same pass rate in chat mode. The chat-mode results will show whether any does.

## Findings before spending anything

The dry run already shows the classifier, not the model choice, is the weak spot:

1. **Both security tasks routed to Sonnet with no security floor.** "service token … only accepted for POST /api/outside/sync" and "file viewer can read files outside a project's folder" hit none of the security keywords, so the never-below-Opus rule never fired. **Fixed in this PR:** the security row now also matches service/access/bearer/GitHub tokens, authorize/authentication, access control, privilege, path traversal, sandbox, CORS/SSRF/RCE, and "read/reach files outside the project folder". Tests cover both eval prompts plus negatives ("how many tokens did that turn use", "memory leak" stay non-security).
2. **Review and the spend feature route to Haiku** because the prompts contain "List" and "Sort", which are simple-task keywords. A one-word match beats the rest of the message.
3. The refactor routes to Opus as *security* because it mentions "credential helper". Over-routing costs money, not quality.

The eval routing table can't fix 2, because it's keyed by task type and the type itself is wrong. Suggested follow-up: stop "list"/"sort" from winning when the message is long. PR 27's Haiku check for unsure messages may catch some of these; worth re-running the dry run after it merges.

## Results: full run, 2026-12-12

Run on Bart's PC (Max sign-in, so plan usage, not a charge): all 15 tasks, Haiku and Sonnet, 3 reps each, in a separate git worktree. 90 runs, **85 passed**, $9.85 at list price. Raw data stayed on the PC: `eval/results/2026-12-12T22-12-59-322Z.json` in the `claudeWrapper-eval` worktree.

| Model | Passed | Cost per run |
|---|---|---|
| Haiku 5.5 | 40 / 45 | $0.008–0.043 |
| Sonnet 5.5 | **45 / 45** | $0.14–0.32 |

Haiku's misses: security-path-traversal 0/3 (each 6/7; it rejected a file that doesn't exist yet inside the root), security-redact-transcript 2/3 (missed a deeply nested secret field once), review-pr 2/3 (missed the off-by-one once). It passed all 9 runs of the two new hard-debug tasks and the 4-file feature.

`eval:routes --dry-run` (114 runs across 3 files) suggested simple, hard-debug and refactor → Haiku, with schema kept at Opus by the floor. **Applied: simple only** (Bart, 2026-12-12). That matches the rubric's existing tier for simple work, so routing doesn't change today. Hard-debug and refactor stay on Opus: 10 and 7 runs of small, well-specified tasks aren't enough to move real hard bugs off Opus. Ordinary and security got no Haiku route, which fits where Haiku missed.

## Results: $5 pilot, 2026-12-06

Run on Bart's PC, signed in with Max (no API key), so cost is the SDK's list-price estimate counted against plan usage, not a charge. One run per task. Haiku and Sonnet on all 11; Opus and Fable only on the task both failed. No OpenRouter key on the PC, so no non-Claude models. Raw data: `eval/results/2026-12-06T23-*.json`.

| Model | Passed | List-price cost | Notes |
|---|---|---|---|
| Haiku 5.5 | **10 / 11** | $0.15 | failed path traversal (missed null byte and "root itself") |
| Sonnet 5.5 | 9 / 11 | $2.00 | failed spend summary (prompt ambiguity) and path traversal ("root itself") |
| Opus 5.5 | 0 / 1 | $0.50 | path traversal only |
| Fable 5.2 | 0 / 1 | $1.20 | path traversal only |
| **Total** | | **$3.85** of the $5 cap | |

Per task, Haiku vs Sonnet (pass · lines changed · cost):

| Task | Haiku | Sonnet |
|---|---|---|
| bugfix-bare-mention | ✓ · 8 · $0.010 | ✓ · 8 · $0.176 |
| bugfix-stale-running | ✓ · 16 · $0.011 | ✓ · 14 · $0.144 |
| config-hosted-clone | ✓ · 12 · $0.015 | ✓ · 22 · $0.182 |
| feature-hung-restart | ✓ · 40 · $0.014 | ✓ · 33 · $0.165 |
| feature-spend-summary | ✓ · 37 · $0.014 | ✗ · 60 · $0.166 |
| hardbug-sync-dupes | ✓ · 14 · $0.016 | ✓ · 15 · $0.243 |
| refactor-git-args | ✓ · 38 · $0.018 | ✓ · 56 · $0.165 |
| review-pr | ✓ · 0 · $0.009 | ✓ · 0 · $0.137 |
| schema-history-migration | ✓ · 55 · $0.022 | ✓ · 46 · $0.245 |
| security-path-traversal | ✗ · 21 · $0.004 (540 s) | ✗ · 51 · $0.217 |
| security-sync-token | ✓ · 10 · $0.013 | ✓ · 10 · $0.161 |

What it means:

- **Haiku kept up on every small, well-specified task**, at roughly a tenth of Sonnet's cost, including the race-condition fix, the refactor and the schema migration. It also caught the unmentioned unset-secret bug in the sync-token task.
- **Two failures were my task design, not the models.** The path-traversal test wanted `null` for the project root itself, which the prompt never said; all four models returned the folder. Sonnet and Fable failed only on that. The spend prompt said "add overBudget: true when over", which Sonnet reasonably read as an optional field. Both prompts are now explicit, and the path-traversal task now also tests a junction/symlink that leads outside (Sonnet, Opus and Fable had added symlink checks unprompted; Haiku and the old reference fix had none).
- **Haiku's one real miss:** it let a null byte through in the path check.
- **The tasks are too small to separate the models.** One run each, and refactor and hard-debug rest on one task apiece.

### Routing table: left empty, on purpose

`eval:routes` now needs at least 3 runs on a tier before it sets a route (`--min-runs`). With the pilot data that leaves only *ordinary → Haiku* (5 runs), and even that would change nothing today: unmatched messages are low-confidence, and the router lifts those to Sonnet (rubric rule 7). Rather than commit an entry built on small tasks and one run each, `src/eval-routing.ts` stays empty. Next step to make it count: add 3–4 harder tasks (multi-file features in a real-size repo, a debug where the first fix fails) and run with `--reps 3` (about $8 at list price for Haiku + Sonnet).

## Next run: the 4 harder tasks (added 2026-12-12)

The pilot's tasks were too small to separate the models. Four harder ones were added, each built so a quick fix isn't enough: two bugs that mask each other, a fix that has to survive a process restart, a change across four files, and a second write path the prompt doesn't mention. `npm run eval -- --self-test` shows each fails as given and passes with the reference fix. They have **not been run against any model yet**. The free rules send three of them to Sonnet as ordinary work (the bug reports describe symptoms, not "race" or "flaky"); on the first message of a session the Haiku check also looks, so the real pick may be higher. The run will show whether Sonnet copes.

To run them (PowerShell, in the claudeWrapper folder, signed in to Claude Code; on Max this counts against plan usage, not charges):

```powershell
npm run eval -- --dry-run --models haiku,sonnet --reps 3          # estimate, spends nothing (≈ $10.50 list price for all 15 tasks)
npm run eval -- --models haiku,sonnet --reps 3 --max-usd 12
npm run eval:routes -- --dry-run                                   # see what Auto would learn
```

The pilot came in under its estimate (Sonnet $2.00 vs $2.31 estimated). Add `opus` to compare on just the new tasks: `--models haiku,sonnet,opus --reps 3 --tasks cumulative,tier-cap,dst,redact` (≈ $9.40).

## How results feed Auto

`npm run eval:routes` reads `eval/results/*.json` and writes `src/eval-routing.ts`: for each task type, the cheapest Claude tier whose agent runs passed every task of that type (`--min-pass 0.8` to loosen). `classify()` uses that tier instead of the rubric's. Rules that don't move:

- Security and schema never go below Opus, whatever the eval says (rubric §3.1).
- Messages the classifier isn't sure about still go to Sonnet (rubric rule 7), because the router lifts low-confidence picks.
- Types with no passing tier stay on the rubric's choice. The table is empty until the first real run, so this PR changes no routing by itself.

## Running it

On the PC (PowerShell, in `C:\Users\shock\Documents\projects\claudeWrapper`, signed in to Claude Code; `OPENROUTER_API_KEY` set only if you want other models):

```powershell
npm run eval -- --dry-run --other featured          # plan + estimate, spends nothing
npm run eval -- --max-usd 25 --other featured        # real run, stops before crossing $25
npm run eval:routes -- --dry-run                     # see the table it would write
npm run eval:routes                                  # write src/eval-routing.ts
```

Useful flags: `--models haiku,sonnet`, `--tasks security,schema`, `--reps 3` (pass rates need repeats to mean much), `--claude-chat`, `--per-run-usd 2`, `--keep` (keep scratch folders to read the diffs).

Sandbox: the model's Bash is limited to single commands (`npm test`, `node --test`, `git diff/status/log`, read-only `ls/cat/grep`) with no chaining, redirection, `node -e`, or paths that leave the scratch folder. That stops casual escapes, not a determined one, since `npm test` runs test code the model wrote. Run it on a machine where that's acceptable, or in a container.

On Windows, the eval puts Git for Windows' `bash` first on PATH for the hidden tests (the default `bash` is often WSL's launcher, which fails without a distro).

Cost cap: before each run the eval adds that run's estimate to what's been spent and skips the run if it would cross `--max-usd`. Claude runs also get the SDK's `maxBudgetUsd`, so one run can't overshoot by much. If you're signed in with a subscription, the SDK's cost is a list-price estimate and the real limit is your plan's usage.

Dry-run estimate (one rep, list prices from `src/models.ts`, cached 2026-11-03 `[stale]`): Haiku $0.12, Sonnet $2.31, Opus $4.61, Fable $8.67 for all 11 tasks in agent mode; about $3.50 more with `--claude-chat`. OpenRouter models add a few cents each in chat mode. Token use per task is a guess `[guess]` until the first run replaces it.
