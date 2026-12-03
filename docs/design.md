# claudeWrapper — design

Status: draft for review · Companion: [routing-rubric.md](routing-rubric.md), [skill-proposal.md](skill-proposal.md)

## 0. Recommendation up front

Route **per session with escalate-only**, and use **effort** (not model) as the per-turn knob. Don't switch the main thread's model every turn.

Why: on the current Claude models, a model switch throws away the prompt cache and the model's thinking blocks. On a long session that makes a "cheaper" model *more* expensive for the switching turn and worse at reasoning about what came before (§3). Effort can change per turn without either loss (per-message effort, beta `mid-conversation-output-config-2026-07-01`) `[verified 2026-11-03]`. Anthropic's own guidance is to measure "the most capable model at lower effort" before building a multi-model cascade `[verified]`. The wrapper's job is therefore mostly **picking the starting tier, setting effort per turn, escalating when warranted, and offloading cheap side-work to cheaper models in separate calls**.

## 1. Scope

- Local web app (dashboard + chat) with a CLI entry point (`cw "prompt"`, `cw serve`).
- Wraps Claude sessions: holds the conversation, decides model + effort per turn, calls Claude, tracks cost.
- v1 backend: Claude Messages API via the official TypeScript SDK. v2 option: Claude Agent SDK backend so it can drive Claude Code-style agent sessions (file/bash tools) under the same router.
- Out of scope v1: multi-user, hosting, Bedrock/Vertex.

## 2. Architecture

```mermaid
flowchart LR
  U[Web UI / CLI] --> S[Session manager]
  S --> C[Classifier]
  C --> R[Router + policy]
  R -->|model, effort| X[Executor<br/>Anthropic SDK]
  X --> E[Escalation monitor]
  E -->|escalate| R
  X --> L[(SQLite: turns, usage, cost)]
  L --> D[Dashboard]
```

| Component | Responsibility |
|---|---|
| **Session manager** | Owns message history (append-only), session floor, pinned model, cache breakpoints |
| **Classifier** | Turns the user's message + session context into `{task_type, risk_flags, complexity, confidence}` |
| **Router** | Applies the rubric: floor rules → classifier → stickiness → output `{model, effort, reason}` |
| **Executor** | Calls the API (streaming, adaptive thinking, `fallbacks: "default"` on Opus/Sonnet/Fable), records `usage` |
| **Escalation monitor** | Watches outcomes (repeat failures, red tests, user pushback, refusals) and raises the tier |
| **Cost tracker** | Per-turn $ from `usage` (input, cache write, cache read, output); "counterfactual" $ had it stayed on the default model |
| **Dashboard** | Live session view: current tier/effort + reason, $ per turn, cache hit %, escalation timeline, overrides |

### 2.1 Classifier

Two stages, cheapest first:

1. **Rules** (free, deterministic): rubric keyword floors (security/schema/prod), message length, attached-file count, "same error again" detection. Rules can only *raise* the floor.
2. **Haiku 5.5 call** (`effort: low`, structured output, ~$0.0001/turn `[inferred]`): returns `task_type`, `complexity 1–5`, `risk_flags[]`, `confidence`. Runs as a **separate request**, not in the main thread, so it never touches the main session's cache.

Skip stage 2 when stage 1 is decisive (e.g. a security floor already puts it at T2 and the session is already on T2).

### 2.2 Router policy (pseudocode)

```
floor   = max(session.floor, rule_floor(msg))
want    = rubric(classifier) if classifier.confidence >= 0.7 else T1
tier    = max(floor, want)
if session.pinned:            tier = session.pinned
elif tier < session.tier:     tier = session.tier        # escalate-only
                              # cheap work → delegate (§5), don't downgrade
if tier > session.tier and switch_cost(session) > budget.switch_limit and not floor_forced:
                              raise effort on current tier instead; log "deferred escalation"
effort  = rubric_effort(classifier, tier)
session.floor = max(session.floor, floor)    # security/schema floors are permanent
```

### 2.3 Escalation

| Trigger | Action |
|---|---|
| Same failure / hypothesis class twice | +1 tier, effort `xhigh` |
| User pushback ("wrong", re-asks same thing) | +1 effort; second time +1 tier |
| Rule-1/2 keyword appears mid-session | Floor → T2 (permanent) |
| `stop_reason: refusal` | Server-side `fallbacks` handles it; log it, don't count as escalation |
| T3 also fails twice | Stop and surface to user; don't loop |

De-escalation of the main thread: **never automatic**. The user can start a new session (or click "fork to cheaper model", which starts a new session seeded with a summary — explicit, one-time cache cost the user sees).

## 3. Per-turn mid-session switching: the shortcomings

This is the answer to "what is the shortcoming of mid-session switching?".

| # | Shortcoming | What actually happens | Severity |
|---|---|---|---|
| 1 | **Prompt cache invalidation** | Caches are per model. Switching model makes the whole history a cold read on the new model, plus a cache-write premium. Changing top-level `effort` mid-conversation also invalidates the messages cache. `[verified]` | High (cost + latency) |
| 2 | **Context carry-over cost** | The new model re-reads the entire history at full input price. See worked example below. | High on long sessions |
| 3 | **Reasoning continuity loss** | Thinking blocks are bound to the model (and conversation) that wrote them; other models silently drop them. The new model sees *what* was said, not *why*. `[verified]` | Medium–high on debugging/design threads |
| 4 | **Inconsistent style and behavior** | Different tiers differ in verbosity, caution, formatting, tool-call habits, and how literally they follow instructions. Users perceive a "personality flip" and lose trust. | Medium |
| 5 | **Misclassification** | A per-turn classifier makes a fresh mistake every turn. "Just rename it" inside a migration looks trivial and gets downgraded; that's exactly where a schema mistake slips in. | High for risky work |
| 6 | **Added latency** | Classifier call (~0.3–1 s `[guess]`) + cold cache on the new model (time-to-first-token grows with uncached context). | Medium |
| 7 | **Oscillation / thrash** | Up on one turn, down on the next, up again — each flip pays #1–#3 again. | Medium |
| 8 | **Feature mismatch** | Models differ in what they accept (e.g. Sonnet 5.5 `between_tools`, forced `tool_choice` 400s on several current models, advisor pairing rules). Request shapes must be per-model or calls 400. `[verified]` | Low (engineering cost) |
| 9 | **Harder debugging & eval** | "Why did it answer that?" now depends on which model handled which turn; costs per session become noisy. | Low–medium |

### Worked example: switching "down" can cost more `[inferred from list prices]`

Session at 100K tokens of history, currently on Opus 5.5 with a warm cache. Next turn is "simple".

| Option | Input cost for the turn |
|---|---|
| Stay on Opus 5.5 (cache read $0.20/M) | 100K × $0.20/M ≈ **$0.02** |
| Switch to Sonnet 5.5 (cold, $2/M + ~1.25× write premium `[inferred]`) | ≈ **$0.25** |
| Switch to Haiku 5.5 (cold, $0.50/M above 100K ctx) | ≈ **$0.05–0.06** |

The Opus→Sonnet switch only pays back after Sonnet has saved ~$10/M on ~23K output tokens — and every switch back pays again. On long sessions, **the cache, not the list price, decides cost**.

### Mitigations (built into the design)

| Shortcoming | Mitigation |
|---|---|
| 1, 2, 7 | **Sticky routing, escalate-only.** Pick the tier at session start; only move up. Switch-cost guard in the router (§2.2). |
| 1 | **Effort as the per-turn knob** via per-message effort system messages (no cache reset). Never edit the top-level `system` mid-session; use mid-conversation system messages. |
| 2, 5 | **Delegate, don't downgrade** (§5): cheap sub-tasks go to Haiku in a separate call with only the slice of context they need; the main thread's model and cache are untouched. |
| 3 | Escalate early (before the reasoning-heavy part), not late; on escalation, inject a short "state of the investigation" summary as a mid-conversation system message. Keep thinking blocks in history unchanged (append-only). |
| 4 | One shared system prompt with explicit style rules (length, format, tone) applied to every tier. |
| 5 | Security/schema floors are permanent for the session; low-confidence → T1, never T0. |
| 6 | Rules first, Haiku classifier only when rules aren't decisive; run classifier in parallel with cache pre-warm where possible. |
| 8 | Per-model request builder with a capability table, covered by tests. |
| 9 | Every turn logs `{model, effort, reason, classifier output, cost, cache_read}`; the dashboard shows it. |

**Alternative worth prototyping:** the **advisor tool** — run the main thread on Sonnet 5.5 and let it consult Opus 5.5 as an advisor only when stuck (`claude-sonnet-5-5` executor accepts an Opus 5.5 advisor) `[verified]`. That gives "escalation" without switching the main thread at all. Measure it against sticky routing in Phase 3.

## 4. Session start routing

The first substantive message decides the starting tier using the rubric. Because the main thread rarely moves down, the start is biased: if the first message is a lookup but the project context (repo, previous sessions) says this is security/infra work, start at T1 not T0.

## 5. Delegation (how cheap work stays cheap)

When a turn classifies below the session tier, the router may hand it to a **side call** instead of the main thread:

- Examples: summarize a log, reformat a table, generate test fixtures, rename symbols across files, write a commit message.
- Side call = new request to Haiku 5.5 (or Sonnet) with only the needed slice + instructions; result is appended to the main thread as a tool result / note.
- Never delegate anything matching a rule-1/2 floor.

## 6. Cost tracking

Per turn, store `usage.input_tokens`, `cache_creation_input_tokens`, `cache_read_input_tokens`, `output_tokens`, model, effort, price-table version. Compute:

- **Actual $** and **counterfactual $** (same turn on the session's default tier, assuming it had stayed warm).
- **Cache hit %** per session (alert if a session drops to 0 — a silent invalidator).
- **Escalations per session** and whether they resolved the problem (did the next turn pass?).

Price table is a versioned JSON file, not hard-coded, so price changes don't require a code change.

## 7. Dashboard (v1 screens)

| Screen | Shows |
|---|---|
| Session | Chat, current tier/effort badge with *reason*, pin/unpin, "fork to cheaper model" |
| Timeline | Per-turn row: model, effort, classifier verdict, tokens, $, cache hit |
| Costs | $/day, $/session, actual vs counterfactual, top-cost sessions |
| Policy | Edit rubric thresholds and keyword lists; dry-run a prompt to see the routing decision |

## 8. Stack

| Choice | Pick | Why |
|---|---|---|
| Language | TypeScript (Node 22) | One language for CLI, server, UI; official SDK |
| Server | Fastify (or Next.js route handlers) | Streaming SSE to the UI |
| UI | React + Vite | Simple local app |
| Store | SQLite (better-sqlite3) | Local, zero-ops, easy to export |
| Auth to API | `ant auth login` profile, or `ANTHROPIC_API_KEY` | SDK picks either up |

## 9. Phases

| Phase | Deliverable | Exit check |
|---|---|---|
| 1 | CLI: rules + Haiku classifier + sticky router + executor + SQLite log | Routes a 30-prompt test set; security/schema prompts never land below T2 |
| 2 | Web UI: session + timeline + cost views | Cost per turn matches API `usage` to the cent |
| 3 | Escalation monitor, delegation, per-message effort; A/B sticky vs advisor tool | Report: $/completed task and success rate per strategy |
| 4 | Agent SDK backend (Claude Code-style sessions) | Same router drives a file-editing session |

## 10. Risks / open questions

- **Measure before optimizing.** Opus 5.5 at `low`/`medium` effort may beat Sonnet 5.5 for many "ordinary" turns at similar cost. Phase 3 must measure $/completed task, not $/request.
- Per-message effort and several features used here are **beta**; the wrapper must degrade to "effort fixed per session" if a beta is withdrawn.
- If the target is Claude Code (subscription) rather than the API, model choice is per session/flag and billing is plan-based; the cost view becomes "usage share", not dollars. Decide before Phase 4.
- Store no secrets or customer data in the SQLite log beyond what's needed; make transcript logging opt-in.
