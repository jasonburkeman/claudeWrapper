# Agent harness: tools and checkpoints for any model

Status: draft v1 · Requested by Bart, 2026-12-07 · Builds on [design.md](design.md) §5 (switching) and [model-eval.md](model-eval.md)

## Goal

Turn the wrapper into a harness: its own agent loop with one shared set of tools, so non-Claude models (through OpenRouter) can do real coding work, not just chat. Three must-haves, in Bart's words:

1. **Start checkpoint**: at the beginning of each task, assess and propose the model and effort to start with.
2. **Checkpoints during the session** that re-assess and pick the right model and effort automatically.
3. **If a choice costs real money, get approval first**, with an estimate, and with per-session and per-day caps.

## Decisions carried over

| # | Rule | Where it comes from |
|---|---|---|
| H1 | Security/schema work never goes below its floor (Opus) unless Bart lifts it for the session (logged). The floor applies to non-Claude models too: an unrated or lower-rated model can't take a floored task. | D5 |
| H2 | Switching reuses `route()`: hysteresis, natural boundaries, min turns between switches, the project's highest-auto-model cap. | design.md §5, PR 27 |
| H3 | Claude chat text stays off the hosted cloud by default. | hosted decisions |
| H4 | Keys are never printed, logged, saved, or passed to tool commands. | providers.ts |
| H5 | **Tools for non-Claude models run on the PC only at first.** Hosted keeps plain chat for them. Tools run commands, so we start where Bart can see the machine. Revisit after a few weeks of use. | default until Bart says otherwise |

## What costs money

| Runs on | Costs real money? | Approval needed |
|---|---|---|
| Claude through the Max sign-in | No (counts against plan usage) | No |
| Claude through an API key (`claude auth status` says `api-key`) | Yes | Yes |
| Any OpenRouter model | Yes (credits) | Yes |
| The Haiku check at a checkpoint | Only on an API key | Covered by the session approval |

"Costs money" is decided per call, not per session, so a session that starts on Claude and escalates to a paid model stops and asks at that point.

## How it fits together

```mermaid
flowchart TD
  T[New task] --> S[Start checkpoint<br/>rules + Haiku check + eval table]
  S --> P{Pick costs money?}
  P -- no --> RUN
  P -- yes --> A[Ask Bart: model, estimate,<br/>caps left today] -->|approve| RUN
  A -->|use Claude instead| RUN
  RUN[Agent loop: model ↔ tools in a scratch checkout] --> C{Checkpoint due?<br/>every 6 steps or on a signal}
  C -- no --> RUN
  C -- yes --> R[route with hysteresis + floors + cap]
  R -->|same model| RUN
  R -->|switch, free| RUN
  R -->|switch, paid or over approved amount| A
  RUN --> D[Done: diff + test result] --> AP[Bart applies the diff to the project]
```

## 1. Agent loop (`src/agent/`)

- **Model-agnostic.** `ChatModel.complete(messages, tools)` returns text, tool calls, tokens and cost. First adapter: OpenRouter Chat Completions with `tools` (OpenAI-style function calls; results go back as `role: "tool"` messages). Only models whose OpenRouter `supported_parameters` include `tools` are offered.
- **Claude keeps the Agent SDK.** Claude sessions don't move into this loop; they already have Claude Code's tools and safety rails. A non-Claude session that escalates to Claude hands off to an Agent SDK session in the same scratch checkout with a summary (design.md §5.3).
- **Limits per task:** max steps (default 40), max wall time, output caps on every tool result, and the money guard below before every paid call.

## 2. Tools

| Tool | What it does | Permission |
|---|---|---|
| `list_files` | List a folder (skips `.git`, `node_modules`) | Allowed |
| `read_file` | Read a file, with line range | Allowed |
| `search` | Text/regex search across the checkout, done in Node (no shell) | Allowed |
| `edit_file` | Replace one exact snippet (must match once) | Allowed in the scratch checkout; every edit is shown as a diff |
| `write_file` | Create or overwrite a file | Same as edit |
| `run` | Run a command in the checkout | Read-only commands run without asking (`git diff/status/log/show`, `ls`, `cat`, `head`, `tail`, `grep`, `wc`). **Anything that runs code asks Bart**, including `npm test` and `node`: the model can edit the tests and `package.json`, so a test run is model-written code. "Allow for this session" covers that exact command from then on. |
| `finish` | Model says it's done, with a summary | — |

Guards on every tool:

- **Scratch checkout.** Work happens in a `git worktree` of the project on a branch `cw/agent-<id>`, in a temp folder. The real project folder is untouched until Bart applies the diff (one click, shows the diff first).
- **Path containment.** Every path resolves inside the checkout, symlinks included; `.git` internals can't be written.
- **Command environment** is rebuilt from a short allow-list (PATH, HOME/USERPROFILE, TEMP, …). API keys and tokens are never in it.
- **Prompt injection.** Repo files can contain instructions to the model. The defenses are the permission prompt on anything off the safe list, the scratch checkout, and the diff review before applying. Nothing a model reads can widen its own permissions.

## 3. Checkpoints

**Start checkpoint** (each new task, meaning a new session or a message at a natural boundary):

1. Classify with the rules, and **always** run the Haiku check at task start (it only runs when the rules are unsure on later turns).
2. Apply the eval table (`src/eval-routing.ts`), per-project learning, floors and the project's highest-auto-model cap.
3. Result: a proposed starting model and effort, plus why, plus an estimate. Shown as a one-line plan in the chat ("Starting on Sonnet · medium: ordinary single-file fix, est. $0 (Max)"). Free picks go ahead immediately and can be changed; paid picks wait for approval.

**During the session** (inside the agent loop, and between turns as today):

| Trigger | Signal |
|---|---|
| Every 6 tool steps | periodic re-check |
| Tests failed twice in a row, or the same tool error 3 times | escalation signal → up |
| Model asked to run a command that was refused twice | escalation signal |
| Tests just went green and the rest of the plan is small | natural boundary → down allowed (hysteresis still applies) |
| Context passes the summary-handoff size | summary handoff if switching |

Each checkpoint calls `route()` with these signals, so all the existing rules apply unchanged.

**Claude sessions get checkpoints during a turn too.** The wrapper watches Claude's Bash calls in the message stream; when a test command fails twice in a row inside one turn, it re-runs `route()` with an escalation signal and moves the rest of the turn up a tier with `setModel` (it applies to Claude's next request in that turn). Never on a pinned session, never past the project's highest-auto cap (a floor can still exceed it). On an API key it only suggests, because moving up would spend more without asking. `[inferred]` Claude Code marks a Bash result with a non-zero exit as an error; to be confirmed on the PC.

**In the agent loop, going up means handing off to Claude**, in the same scratch checkout, with a brief built from the loop's own steps (no extra model call). Free on Max; on an API key it asks first. A switch to a free model just happens and is logged in the chat with its reason. A switch to a paid model, or one that would exceed the approved amount, pauses and asks.

**Which non-Claude models can Auto pick?** Only rated ones, and always with approval (Bart, 2026-12-07). A model gets a tier rating per task type from the eval run in agent mode (`npm run eval -- --other <ids> --agent`): it is rated at tier N for a task type if it passes everything the Claude tier N passes there. Unrated models run only when Bart picks them, and checkpoints can still escalate away from them to Claude.

## 4. Money guard

- **Estimate before asking.** Per-step token guess × expected steps for the task type × the model's price, shown as a range ("≈ $0.08–0.25"). Replaced by real averages once eval runs exist.
- **Approval** is for a model and an amount for this session. The guard checks before every paid call that the next call's worst case fits in what's left; if not, it pauses and asks again.
- **Caps** (Settings, saved on the PC): per session **$1**, per day **$5** by default. Over the daily cap, paid models are refused until midnight local time; Claude on Max keeps working.
- **Unknown or variable price** (OpenRouter `-1`): never auto-picked; Bart sees "price unknown" and must approve explicitly.
- The ledger records every paid call (model, tokens, OpenRouter's reported cost), so the Today view's spend includes it.

## 5. Build order (small PRs, one at a time)

| PR | Contents | Can test on |
|---|---|---|
| A | This doc; scratch checkout, tools, permissions, agent loop, OpenRouter tool-calling adapter, money guard core; `cw agent` CLI (terminal prompts) | Cloud tests with a fake model; PC with a real key |
| B | Start check (Haiku always at task start, plan line in chat); mid-turn checkpoints for Claude sessions; agent-loop checkpoints wired to `route()`; handoff to Claude; floor enforced for unrated models (`--override-floor`, logged) | Same |
| C | Web UI: agent mode for other models, approval and permission cards, checkpoint lines in the chat, Apply diff. Scratch copy now includes uncommitted changes (snapshot commit). Caps via env vars `CW_AGENT_CAP_SESSION_USD` / `CW_AGENT_CAP_DAY_USD` (a Settings screen is a follow-up) | PC |
| D | Eval in agent mode for OpenRouter models → model ratings → Auto may pick rated ones | PC (needs OpenRouter credits, with approval) |

## Decisions in this thread

| # | Decision | Source |
|---|---|---|
| H6 | Auto may propose a paid model only when the eval has rated it for that task type, and always asks first. Unrated models run only when Bart picks them. | Bart, 2026-12-07 |

## Open questions

- PC-only tools first (H5) vs. hosted too: assumed PC-only until Bart says otherwise.
