# claudeWrapper — design

Status: draft v2 for review · Companion: [routing-rubric.md](routing-rubric.md), [skill-proposal.md](skill-proposal.md)

## 0. Decisions so far

| # | Decision | Source |
|---|---|---|
| D1 | Local **web app** (command center) with a CLI entry point | Bart, 2026-12-03 |
| D2 | The wrapper **launches and owns** Claude sessions via the **Claude Agent SDK**, which gives it full control of model, effort, stop and resume. An observe-only mode for sessions started elsewhere comes later. | Bart, 2026-12-03 |
| D3 | **Force stop and switch:** the wrapper can interrupt a running turn and resume it on another model | Bart, 2026-12-03 |
| D4 | **Two-way switching:** Haiku for simple work, Opus/Fable for advanced work, switching both up and down mid-session | Bart, 2026-12-03 |
| D5 | **Never downgrade during security or schema work** unless Bart explicitly overrides it for that session | Bart, 2026-12-03 |

Every switch has a cost: the prompt cache is lost and the model's reasoning doesn't carry over (§4). The design accepts that cost and controls it with **hysteresis** (switch only when the expected saving beats the cache-rebuild cost), **switching at natural boundaries**, and **summary handoffs** for downward switches on long sessions.

## 1. Scope

- Local web app: a command center for all projects and sessions, plus a chat view per session.
- CLI: `cw run "prompt" [--project X]`, `cw serve`, `cw switch <session> <model>`, `cw stop <session>`.
- Backend: Claude Agent SDK (TypeScript). It runs the agent loop and built-in file, bash and search tools, and exposes model choice and interrupts. The Messages API is used directly for the classifier and summary side-calls.
- Out of scope for v1: multi-user, hosting, Bedrock/Vertex, observe-only mode.

## 2. Architecture

```mermaid
flowchart LR
  UI[Command center / CLI] --> PM[Project registry]
  UI --> SM[Session manager]
  SM --> C[Classifier]
  C --> R[Router + switch policy]
  R -->|model, effort| X[Executor<br/>Agent SDK query]
  UI -->|pin / stop / switch / handoff| CTL[Control plane]
  CTL --> X
  CTL --> H[Handoff builder]
  H --> X
  X --> M[Turn monitor]
  M --> R
  X --> L[(SQLite: projects, sessions, turns, usage)]
  L --> UI
```

| Component | Responsibility |
|---|---|
| **Project registry** | Projects (name, repo path, routing policy, budget). Each session belongs to one project. |
| **Session manager** | Owns each session's history (append-only), current model and effort, floor, pin, and switch log |
| **Classifier** | Rules first, then a Haiku side-call, producing `{task_type, complexity, risk_flags, confidence}` |
| **Router + switch policy** | Rubric → target tier; the hysteresis check decides whether to actually switch |
| **Executor** | Runs the Agent SDK `query()` for the session with the chosen model and effort; streams to the UI; records `usage` |
| **Control plane** | User and policy actions: pin, force stop, switch, handoff sub-session |
| **Handoff builder** | Builds the context for the new model: full history or a summary (§5.3) |
| **Turn monitor** | Detects escalation signals (repeat failure, red tests, pushback) and de-escalation signals (task done, trivial follow-ups) |
| **Cost tracker** | Per-turn $ from `usage`, cache hit %, switch cost paid, counterfactual $ |

## 3. Command center (web UI)

| Screen | Shows | Controls |
|---|---|---|
| **Projects** | One row per project: active sessions, $ today/week vs budget, policy name | New project, edit policy, set budget |
| **Project → Policy** | Rubric overrides, keyword floors, hysteresis margin, allowed tiers (e.g. "never Fable") | Edit, then dry-run a prompt to see the routing decision |
| **Sessions** | One row per session: model, effort, state (running/idle/stopped), cache hit %, $ so far, last switch and its reason | Open, stop, switch |
| **Session view** | Chat stream; badge showing model and effort with its *reason*; per-turn timeline (model, effort, tokens, cache read, $) | **Pin model**, **Force stop**, **Switch to…** (with a cost preview), **Handoff sub-session**, **Override floor** (security/schema) |
| **Costs** | $/day by project and model, actual vs counterfactual, switch cost paid, top-cost sessions | Export CSV |

**Switch cost preview:** before a manual switch, the UI shows something like "≈ $0.25 to rebuild context on Sonnet (100K tokens). A summary handoff costs ≈ $0.03 but drops detail." That's the honest-cost rule made visible.

## 4. What a switch costs (applies to every switch, up or down)

| # | Cost | Detail |
|---|---|---|
| 1 | **Cache rebuild** | Caches are per model. After a switch, the whole history is a cold read on the new model plus a cache-write premium. Changing top-level `effort` mid-conversation also invalidates the messages cache; per-message effort (beta) does not. `[verified 2026-11-03]` |
| 2 | **Lost reasoning** | Thinking blocks belong to the model that wrote them, and other models silently drop them. The new model sees *what* was said, not *why*. `[verified]` |
| 3 | **Style drift** | Tiers differ in verbosity, caution and tool habits, so users notice the change |
| 4 | **Misclassification** | Every routing decision can be wrong. A "simple" rename inside a migration is the classic downgrade mistake. |
| 5 | **Latency** | Classifier call plus a cold cache adds time to first token `[guess: 0.5–3 s]` |
| 6 | **Thrash** | Flipping up and down repeatedly pays costs 1 and 2 every time |
| 7 | **Feature mismatch** | Request shapes differ per model (thinking modes, forced `tool_choice` 400s, advisor pairings) `[verified]` |

### Worked example `[inferred from list prices]`

A session has 100K tokens of history and is on Opus 5.5 with a warm cache.

| Next turn on… | Input cost for that turn |
|---|---|
| Opus 5.5, staying (cache read $0.20/M) | ≈ $0.02 |
| Sonnet 5.5, full history (cold $2/M × ~1.25 write) | ≈ $0.25 |
| Haiku 5.5, full history (cold $0.10/M at ≤100K × ~1.25 write) | ≈ $0.0125 |
| Haiku 5.5, full history at 150K (long-context rate $0.50/M) | ≈ $0.094 |
| Haiku 5.5, **summary handoff** (Haiku reads history, writes ~5K summary, target loads it) | ≈ $0.013 at 100K, ≈ $0.088 at 150K |
| Sonnet 5.5, **summary handoff** at 100K | ≈ $0.025 (vs $0.25 full) |

Takeaways: going down to **Haiku is cheap even cold**, because Haiku is so inexpensive; up to 100K tokens the full history is as cheap as a summary, so the router only picks a summary for Haiku above that. A summary handoff saves the most when going down to **Sonnet**. Going down to **Sonnet from a warm Opus with full history** rarely pays off on long sessions. Going **up** is driven by quality, not cost.

## 5. Switching design

### 5.1 Switch policy (hysteresis)

```
target   = rubric(classifier, floors)          # may be up or down
if session.pinned: target = session.pinned
if target < session.floor and not session.floor_override: target = session.floor   # D5

if target > current:                            # UP: quality-driven
    switch if trigger is a floor, or an escalation signal fired, or classifier confidence ≥ 0.8
elif target < current:                          # DOWN: cost-driven
    rebuild   = handoff_cost(target, mode)      # full history or summary, whichever is cheaper
    saving    = est_turns_remaining × (cost_per_turn(current) − cost_per_turn(target))
    switch only if saving > rebuild × (1 + margin)   # default margin 0.5
             and at a natural boundary (§5.2)
             and no switch in the last K turns (default K = 3)   # anti-thrash
```

- `est_turns_remaining`: starts with a per-task-type default (e.g. lookup = 1, refactor = 8) and is learned from history per project.
- `cost_per_turn` uses each model's cache-read price for its own warm history plus expected output at that tier.
- Each decision, switch or no switch, is logged with its numbers so the policy can be tuned.

### 5.2 Natural boundaries (when automatic switches happen)

Automatic switches happen only **between turns**, and only at:

- a task completing (tests pass, the user says done or thanks, a PR is opened);
- the user starting a new topic (the classifier sees low overlap with recent turns);
- an escalation signal firing (upward only; this can't wait for a boundary).

They never happen in the middle of a tool loop. Mid-turn switching is reserved for **force stop** (§5.4).

### 5.3 Handoff modes

| Mode | What the new model gets | Use when |
|---|---|---|
| **Full history** | The same append-only transcript (thinking blocks stay in place; the API drops what the new model can't read) | Going up; short sessions (< ~20K tokens); the next turn depends on earlier detail |
| **Summary handoff** | A new session seeded with a structured summary (goal, decisions, current state, open issues, key file paths) written by a Haiku/Sonnet side-call, plus the last N turns verbatim | **Going down on long sessions**; topic change; the cache-rebuild cost exceeds the saving |
| **Handoff sub-session** | A child session on a different model for one sub-task; its result is posted back into the parent as a note | One-off cheap or hard work without moving the parent (e.g. "have Haiku rename these 40 files"; "have Fable look at this race") |

The summary is also shown in the UI so the user can see what the cheaper model was told.

### 5.4 Force stop and switch (D3)

Wrapper-launched sessions are driven through the Agent SDK in streaming-input mode, which provides an interrupt and a way to change the model between turns. `[unverified: exact API names; confirm against the Agent SDK docs before Phase 2]`

Flow:

1. The user (or a policy, e.g. a budget hit) clicks **Force stop**, and the executor interrupts the running turn.
2. The session manager closes the turn cleanly: any `tool_use` without a result gets a `tool_result` with `is_error: true` ("interrupted by user"), and partial assistant text is kept and marked as interrupted. History stays append-only.
3. The user picks **Resume on…** a model and a handoff mode (full or summary), with the cost preview shown.
4. The executor resumes with a mid-conversation system note ("Previous turn was interrupted and moved from Opus to Haiku; continue from the state above"), then the user's next message or an automatic "continue".

Safety: if the interrupted turn was running a shell command or file edit, the UI shows "an action may have partly completed" with the last tool call, so the user can check before resuming.

### 5.5 Floors and overrides (D5)

- Security, IAM, secrets, certs, firewall and DNS work, and schema, migration, replication and prod-data work, set a **session floor of T2 (Opus)**.
- An automatic downgrade below the floor is never allowed. Delegating a sub-task below the floor is not allowed either.
- **Override:** Bart can lift the floor for one session via the UI or `cw switch --override-floor`. The override is logged with a timestamp and shown as a red badge on the session for its lifetime.

## 6. Classifier

1. **Rules** (free): keyword floors from the rubric, message size, attachment count, "same error again" detection, topic-change detection.
2. **Haiku 5.5 side-call** (`effort: low`, structured output): returns `task_type`, `complexity 1–5`, `risk_flags[]` and `confidence`. It's a separate request, so it never touches the session's cache. It's skipped when the rules are decisive.

Low confidence → T1 (Sonnet), never T0.

**As built (Smart Auto, Dec 2026):** the side-call goes through the Agent SDK (one Haiku turn, no tools, `persistSession: false`) rather than the Messages API, so it works with a Claude Code login on the PC and with the egress-injected key on the hosted site. It returns `{taskType, tier, effort, confidence, why}` as one JSON line. Rules at confidence ≥ 0.9 (chit-chat, security, schema) skip it. Haiku can add a security/schema floor but never remove one. Timeout, offline or junk output falls back to the rules. Its cost is added to the turn. Project setting: "Haiku checks hard messages" (on by default).

**Learning (src/learn.ts):** per project, Auto records a correction when you switch or pin a session off its pick, or reply "that's wrong / still failing" after an Auto turn. When the last 8 corrections for a task type lean 2+ net in one direction, Auto starts that task type one tier higher or lower (never below a floor, never above "Highest auto model"). The router's down-switch estimates (output tokens per turn, turns per task) also come from the project's real turns once there are enough. Settings shows what was learned, with Reset.

## 7. Cost tracking

Per turn: model, effort, `input_tokens`, `cache_creation_input_tokens`, `cache_read_input_tokens`, `output_tokens`, price-table version, switch flag, switch cost.

Rollups: $ per project/session/model/day; **switch cost paid** vs **saving realized** (did the downgrade pay back?); cache hit % (alert when a session sits at 0%); escalations per session and whether they fixed the problem.

The price table is a versioned JSON file.

## 8. Stack

| Choice | Pick |
|---|---|
| Language | TypeScript (Node 22) |
| Agent runtime | Claude Agent SDK (TypeScript) |
| Side-calls | Anthropic TypeScript SDK (Messages API) |
| Server | Node `http` with SSE for streaming (no framework needed yet) |
| UI | Plain HTML/JS, no build step (React + Vite later if the UI outgrows it) |
| Store | JSON file in the user's home folder (SQLite later; `better-sqlite3` needs native build tools on Windows) |
| Auth | `ant auth login` profile or `ANTHROPIC_API_KEY` |

## 9. Phases

| Phase | Deliverable | Exit check |
|---|---|---|
| 1 | CLI: project registry, Agent SDK executor, rules + Haiku classifier, router with floors, SQLite log | A 30-prompt test set routes as expected; security/schema prompts never land below T2 |
| 2 | Command center: projects, sessions, session view, costs; pin / force stop / switch with cost preview | A forced stop mid-tool-loop resumes cleanly on another model; $ matches `usage` to the cent |
| 3 | Automatic two-way switching with hysteresis, natural boundaries, summary handoffs, sub-sessions | Report: $/completed task and success rate for fixed-model vs auto-switch on the same task set |
| 4 | Observe-only mode for sessions started elsewhere | Shows model/cost for an external session without controlling it |

## 10. Risks and open questions

- **Measure before trusting the policy.** Opus 5.5 at low effort may beat switching to Sonnet for many turns. Phase 3 must report $/completed task, not $/request.
- **Agent SDK auth and billing:** the Agent SDK bills against an API key or Console login, not a claude.ai subscription `[inferred]`. Confirm which account pays before Phase 1.
- Per-message effort and some other features are **beta**. If one is withdrawn, the wrapper falls back to fixed effort per session.
- A summary handoff loses detail by design. Keep the full transcript in SQLite so the user can always "switch back with full history".
- Transcript logging stores code and prompts locally. Keep it opt-in per project, and never log secrets (redact env and credential patterns).
