# Budget-aware Auto: free, cheap and paid

Status: Phase 1 built (plan-usage chip and per-turn log); later phases are proposals · Requested by Bart, 2026-12-13 ("intelligence that switches between free, cheap and paid based on work effort") · Builds on [design.md](design.md), [routing-rubric.md](routing-rubric.md), [agent-harness.md](agent-harness.md), [model-eval.md](model-eval.md)

## 1. Pushback first

Most of the "pick by work effort" intelligence already exists. `classify()` + the Haiku check pick a task type, tier and effort; `route()` switches up and down with hysteresis and floors; `learn.ts` and `outcomes.ts` move Auto toward the cheapest tier that keeps passing; the agent harness has a start checkpoint, money guard and caps. Building a second router beside it would be the wrong shape.

What's actually missing is **which budget pays**, not how hard the work is:

1. **On Max, Claude is already the free tier.** A Haiku, Sonnet or Opus turn costs $0 extra. The thing that runs out is plan usage (5-hour and 7-day windows, with separate weekly Opus and Sonnet limits). Auto doesn't see that today: the only trace is an error hint after Claude has already refused (`manager.ts`, "You've hit a Claude usage limit").
2. **The cheap tier already exists, and it's Claude Haiku.** Haiku 5.5 is $0.10/$0.50 per 1M tokens, has tools, and passed 10/11 tasks in the pilot. Few OpenRouter models are cheaper, none has measured quality on our tasks, and Auto can't use them for repo work (see §3). An OpenRouter "cheap" tier only earns its place when Claude is unavailable or on an API key.
3. **Free OpenRouter models are a poor fit for coding work.** 20 requests/minute and 50/day (1,000/day after buying $10 of credits) `[verified, openrouter.ai/docs/api/reference/limits, Nov 2026]`. An agent task takes 10–40 requests, so 50/day is one to five tasks. And whether a free endpoint may log or train on prompts is set per provider; OpenRouter has a separate account setting for free models `[verified, openrouter.ai/docs/guides/privacy/provider-logging]`. Private repo code shouldn't go there by default.

So the honest version of the ask: **make Auto aware of plan headroom and dollars left, so it saves the scarce budget for the work that needs it, and falls back cleanly when Claude is out.** If Bart rarely hits Max limits, the win is small. Phase 1 measures that before anything bigger gets built.

## 2. Tiers, by who pays

| Budget | What it is | Spent by | Scarce? |
|---|---|---|---|
| **Plan** (free at the margin) | Claude on the Max sign-in | every Claude turn | Yes: 5h / 7d windows, weekly Opus and Sonnet limits |
| **Free (outside)** | OpenRouter `:free` models | answer-only turns, opt-in | Yes: 50 or 1,000 requests/day, 20/min; privacy cost |
| **Cheap** | Haiku on any account; rated cheap OpenRouter models | mechanical work, answer-only fallback | No |
| **Paid** | Claude on an API key, Max overage, paid OpenRouter models | when the plan is out or a task needs it | Dollars, capped ($1/session, $5/day today) |

Difficulty still picks the **minimum capability** (tier and effort, as today). The budget layer then picks **where to run it** among options that meet that minimum, and never goes below it.

## 3. What can run where today

| Path | Tools / repo work | Auto may pick it | Notes |
|---|---|---|---|
| Claude via Agent SDK | Yes | Yes | Floors, learning, switching all apply |
| OpenRouter, chat (picker, PC and hosted) | No | No | Plain chat; answer-only |
| OpenRouter, agent mode (`cw agent`, PC only) | Yes, own loop + scratch checkout | Only rated models, always with approval (H6) | `MODEL_RATINGS` is empty, so in practice never |

Correction to the brief I was given: other models aren't chat-only everywhere. Agent mode exists on the PC. But with no ratings it's manual-pick only, and hosted stays chat-only (H5).

## 4. Signals that decide

| Signal | Source | Exists? | Effect |
|---|---|---|---|
| Task type, tier, effort | `classify()` + Haiku check | Yes | Sets the minimum tier and effort |
| Security / schema floor | rules, sticky per session | Yes | Opus or above, any budget. Never cheap, never free, never an OpenRouter model |
| **Needs tools?** | new: answer-only vs repo work | No | Answer-only (Q&A, summarize pasted text, review a pasted diff, drafting) may leave Claude; repo work may not, until a model is rated in agent mode |
| **Plan headroom** | new: SDK `rate_limit_event` (status, utilization, window, reset time) | No (SDK has it, we ignore it) | See §5 |
| Dollars left | money guard caps, spend ledger | Yes | Paid options vanish when the cap can't cover the worst case |
| Context size | session tokens | Yes | Rules out models with small windows; Haiku's price jumps above 100K tokens |
| Privacy of the project | new: project setting "may send to free providers" | No | Off by default; free tier never sees a repo file |
| Where it runs | hosted vs PC | Yes | Hosted: no OpenRouter tools |

Plan usage data: the Agent SDK emits `rate_limit_event` messages in the session stream with `status` (`allowed`, `allowed_warning`, `rejected`), `utilization`, `rateLimitType` (`five_hour`, `seven_day`, `seven_day_opus`, `seven_day_sonnet`, `overage`) and `resetsAt` `[verified, sdk.d.ts in @anthropic-ai/claude-agent-sdk 0.3.335]`. There's also a `usage()` method with the same windows, marked **experimental, may be removed**; use the stream event, treat `usage()` as optional. How much of the plan each model uses per token isn't published; assume Opus costs more plan than Sonnet `[inferred]`.

## 5. The policy

Run the existing pipeline unchanged, then one budget step:

1. **Plenty of headroom** (utilization under 70% on every window): today's behaviour. No change.
2. **Getting tight** (70–90%, or `allowed_warning`): for work **without** a floor, prefer the cheaper option that meets the minimum. Concretely, stop optional up-moves (the "raise effort instead" path wins over a tier switch), and let Opus-tier non-floored work (architecture, refactor) start on Sonnet at high effort if the weekly Opus window is the tight one. Floored work is untouched.
3. **Out** (`rejected`): show a card, don't pick silently. Options in this order: wait until `resetsAt` (shown in Bart's local time); Max overage if enabled; Claude on API key with an estimate (money guard); for answer-only turns, a cheap or free OpenRouter model. Security/schema work only gets "wait" or "paid Claude Opus".
4. **On an API key** (no plan): dollars are the budget. Today's routing already minimizes those; the only addition is offering a rated cheap OpenRouter model for answer-only turns.

Answer-only turns go to an outside model only when all hold: no floor in the session, the classifier says no tools needed, the project allows it (and for `:free`, allows free providers), and the model is rated for that task type in chat mode. Otherwise they stay on Claude.

## 6. Catching a wrong pick

| Wrong pick | Caught by | Then |
|---|---|---|
| Too weak for the work | existing escalation signals: tests red twice, same error, "that's wrong", re-ask | `route()` moves up; `learn.ts` records it |
| Outside model needed tools | new: reply says it can't see files, or Bart asks it to change code | Re-send that turn to Claude with the history; count it as a miss for that model |
| Free endpoint failed | HTTP 429 / provider error | Fall to the next option on the card, never silently to a paid model |
| Down-shift under plan pressure hurt quality | `outcomes.ts` pass/fail for the turn | Learning sees it like any other miss; pressure-driven picks are tagged so they don't teach Auto that the cheaper tier is fine in general |

Escalation always goes to Claude, never from one outside model to another, so a hard turn doesn't bounce through three cheap answers.

## 7. In the UI

Keep it to two small things (Bart: minimal, max chat space):

- **One status chip** by the model picker: `Auto · Sonnet · plan 62%` (the tightest window). Turns amber at 70%, red when out. Tapping it shows the windows and reset times.
- **One chat line on a budget-driven change**, like the existing switch lines: "Started on Sonnet · high instead of Opus: weekly Opus usage at 85%." The out-of-plan case is the card from §5.3.

No new tab.

## 8. Phases, cheapest first

| # | What | Cost to build | Exit check |
|---|---|---|---|
| **1 (recommended)** | Read `rate_limit_event` in the manager, store the latest per window, show the chip, log headroom per turn. **No routing change.** | Small: one handler, one field in session state, one chip | Two weeks of data: how often is Bart over 70% / out? If almost never, stop here |
| 2 | Budget step in `route()` for "tight" (§5.2) + the "out" card (§5.3) with wait / overage / API key | Small–medium; pure function + tests | Labeled cases: floored work never changes under pressure; non-floored work steps down only when tight |
| 3 | "Needs tools?" signal in the classifier + answer-only lane to rated cheap OpenRouter models when Claude is out or on API key | Medium; needs chat-mode ratings from the eval (`--other`) | No repo-work turn routes outside; answer-only misses under 10% on a labeled set |
| 4 | `:free` OpenRouter for answer-only, opt-in per project, request-level "no training" provider filter, daily request counter | Medium; verify which free endpoints survive the no-training filter first | If the filter leaves no usable free model, drop this phase |
| 5 | Agent-mode OpenRouter models for repo work | Already built; needs agent-mode ratings (PR D, OpenRouter credits) | Only after a model matches Haiku or Sonnet on the eval at a lower price, which Haiku's price makes unlikely |

## 8a. Planning and other non-coding work on cheaper models

Bart, 2026-12-13: fine with cheaper models for coding, and wants OpenRouter or other cheap models used for planning and non-coding work. How Auto would do it, and where I'd hold back.

**What counts as answer-only.** The turn needs no tools and no repo files beyond what's in the chat: questions, explanations, summaries of pasted text, drafting (PR text, emails, docs), reviewing a pasted diff, brainstorming. The classifier gets a `needsTools` flag. It starts as rules (a message that names files, says fix/change/run/test, or follows a tool-using turn needs tools) and the Haiku check can confirm it. When unsure, it needs tools and stays on Claude.

**Planning is the exception I'd push back on.** A plan is cheap to write and expensive to follow. A weak plan for a multi-file change sends Sonnet or Opus down the wrong path for many turns, and that costs more than the plan saved. A plan also needs to read the code to be any good, which answer-only models can't do. So:

| Kind of planning | Where it goes |
|---|---|
| Planning that touches security, schema, prod data, or architecture | Claude, at the floor or the rubric's tier. Never cheap |
| Planning a change in this repo (which files, what order) | Claude, because it has to read the code. Sonnet at high effort is usually enough |
| Planning with no code in it (a rollout checklist, comparing options from a pasted doc, a to-do list) | Answer-only lane: a rated cheap model |

Cheap plans also get a guard: if the coding turns that follow a cheap plan escalate (tests red twice, "that's wrong"), the outcome is recorded against the plan's model too, so Auto stops planning there for that kind of work.

**Order of preference for answer-only turns:** Haiku on the Max plan first (no extra cost, best-known quality), then a rated cheap OpenRouter model when the plan is tight or out, then `:free` only if the project allows it. On an API key, a rated OpenRouter model can go first if it's cheaper than Haiku for the same rating.

**Privacy rule for free providers (hard rule):**
- Off by default, per project. The setting says plainly that free endpoints may log prompts and may train on them.
- Even when on, only the turn's own text goes out. No repo files, no tool output, and no earlier turns that contain either.
- Requests carry OpenRouter's provider filter for no data collection. If no free endpoint passes that filter, the free option doesn't appear, rather than quietly relaxing it `[verify before Phase 4: which free endpoints survive the filter]`.
- Turns in a session with a security or schema floor never go outside Claude.
- A secrets redaction pass (API keys, tokens, `*_SECRET` values) runs on anything sent out, as a backstop. It doesn't exist yet and has to be written for this phase.

## 9. Recommendation

**Phase 1 is built** (see §11). Build nothing else yet. Phase 1 was the cheapest step, changes no routing, adds no privacy exposure, and answers the question this whole design depends on: does Bart actually run short of Max usage? Decide on Phase 2 from that data. Hold Phases 3–5 until the Haiku/Sonnet eval (running separately) and a chat-mode OpenRouter eval exist; there's no measured quality for any open model yet.

## 10. Risks

- **Plan usage per model isn't published.** The "tight" thresholds are guesses until Phase 1 data shows how fast each model drains the windows.
- **SDK field churn.** `rate_limit_event` fields could change between SDK versions; `usage()` is explicitly experimental. Parse defensively, and treat missing data as "plenty of headroom" (today's behaviour).
- **Classifier error is the bigger quality risk than model choice** (pilot finding). Plan pressure stacks a second reason to go down on top of it. The floors and "unknown goes to Sonnet" stay absolute.
- **Privacy.** Free endpoints may log or train. Default off; never send repo files; per-project opt-in.
- **Free-tier reliability.** No uptime guarantee and tight daily caps; a free pick must always have a non-silent fallback.
- **Scope creep.** This stays AI-only (models, effort, sessions, costs), per the project scope rule. No usage dashboard tab.

## 11. Phase 1 as built (2026-12-13)

- `src/planusage.ts` reads `rate_limit_event` messages: window kind, status, percent used, reset time. Utilization is read as a fraction when ≤ 1 and a percent otherwise, and `resetsAt` as seconds or milliseconds by size, because the SDK doesn't document either `[inferred]`. Junk fields are ignored, not guessed.
- The manager keeps the latest of each window in memory (not saved; it refills on the next turn), and every turn record gets `plan: { kind, status, pct }` for the tightest window. That's the data for the "how often is Bart short" question.
- `GET /api/state` returns `plan`, and a `plan` server event updates the chip live.
- Chip by the model picker: `plan 42%`, amber at 70% or a warning, red at the limit; tooltip (tap on a phone) lists every window with its reset time in local time. Hidden when Claude hasn't reported any usage (API key, hosted). On phones it only shows once it's amber or red, so the chat header doesn't overflow.
- Routing is unchanged; a test checks the same message routes the same with plan usage known.
- Demo mode simulates a 5-hour window that fills with spend, so the chip can be seen without a real plan.

Not verified: a real Max sign-in on the PC. The event format comes from the SDK's type file; the first live turn will show whether the scale guesses are right.

Sources: [OpenRouter limits](https://openrouter.ai/docs/api/reference/limits), [OpenRouter provider logging](https://openrouter.ai/docs/guides/privacy/provider-logging), [OpenRouter :free variants](https://www.openrouter.ai/docs/guides/routing/model-variants/free), [OpenRouter free APIs compared](https://openrouter.ai/blog/tutorials/free-llm-apis-compared/).
