# Build "claudeWrapper": a local command center that routes Claude Code sessions to the cheapest model that can do the job

> **How to use this file:** open Claude Code in an empty folder, paste this whole file as your first message, and let it work through the build order at the end. It is written as instructions for Claude.
>
> **Simpler route:** if you can access the original Git repository, clone it, then run `npm install` and `npm run live`. You only need this file to rebuild from scratch.

---

## 0. Your task (for Claude)

Build a local web app and CLI called **claudeWrapper**, in TypeScript on Node 22+. It runs Claude Code sessions through the **Claude Agent SDK**. For every user message it picks the model (Haiku, Sonnet, Opus or Fable) and the effort level. It shows what each message cost, and lets the user stop, pin or switch models mid-session.

Work in the order given in §10. After each step, run the step's acceptance checks and the test suite before moving on. Never put API keys, tokens or personal paths in code, tests, fixtures or commits.

Before you write code, check the current Agent SDK package name, version, `query()` options and model IDs against the live docs. They change often. Pin the exact SDK version in `package.json`.

---

## 1. Purpose and principles

- **One place for all Claude Code work.** The user picks a project folder, starts a session, types a task, and Claude works in that folder with its normal tools.
- **Cost-aware routing.** Most messages don't need the most capable model. The wrapper routes each message and explains its choice in one line ("Why this model").
- **Plain language.** The UI is for someone who isn't a developer. It has a tour, a glossary, tooltips on every column, and errors that say what to do next.
- **Local and private.** The server binds to `127.0.0.1` only. The UI uses a per-run token, and state lives in a JSON file in the user's home folder. The wrapper never handles Claude credentials. It reuses Claude Code's own sign-in.
- **Demo mode.** A simulated Claude with no API calls, so the whole UI can be tried and tested for free.

---

## 2. Models and prices

| Tier | Label | Use |
|---|---|---|
| 0 | Haiku | Simple asks: rename, format, list, summarize, chit-chat |
| 1 | Sonnet | Ordinary work. The default when unsure. |
| 2 | Opus | Architecture, hard debugging, refactors, security, schema |
| 3 | Fable | Long autonomous runs ("overnight", "until tests pass") |

Effort levels are `low`, `medium`, `high`, `xhigh` and `max`. The router never raises effort to `max` on its own.

Keep a price table in `src/models.ts`: input, output and cache-read price per 1M tokens, plus a cache-write multiplier of 1.25. Give it a version date and show that date in the UI. **Look up current list prices and model IDs when you build this. Don't trust any numbers you remember.**

---

## 3. Routing design (the core)

### 3.1 Classifier (rules, free, deterministic): `src/classify.ts`

The first matching row wins. Each row gives a task type, a tier, an effort level, and whether the row is **sticky** (sets a floor for the rest of the session).

| Order | Task type | Tier, effort | Sticky | Example keywords (word-boundary regex, case-insensitive) |
|---|---|---|---|---|
| 1 | security | Opus, high | **yes** | auth, oauth, jwt, secret(s), credential(s), password(s), iam, rbac, cert(s), tls, ssl, firewall, dns, cve, injection, xss, csrf, encrypt(ion), pii, api key(s), permission(s) |
| 2 | schema | Opus, high | **yes** | schema, migration(s), migrate, alter table, drop table/column/database, truncate, replication, backfill, prod, production, customer data, retention, backup(s), delete from |
| 3 | architecture | Opus, high | no | architecture, design, trade-off(s), which approach, should we, compare, rfc, spec |
| 4 | hard-debug | Opus, xhigh | no | still failing/broken, same error, doesn't work again, race condition, deadlock, memory leak, flaky |
| 5 | refactor | Opus, high | no | refactor, restructure, across all files, multi-file |
| 6 | long-run | Fable, high | no | autonomous(ly), overnight, end-to-end build, build the whole, until tests pass |
| 7 | simple | Haiku, low | no | rename, reformat, format, convert, list, what is, typo, lint, sort, regex for, summarize, spell, capitalize |
| none | chitchat | Haiku, low | no | the whole message is thanks, ok, cool, got it or 👍 (confidence 0.95) |
| none | ordinary | Sonnet, medium | no | no match (confidence 0.5) |

Confidence works like this: a sticky row gets 0.9 on a single hit. Other rows get `min(0.6 + 0.15 × hits, 0.9)`.

### 3.2 Router and switch policy (pure functions): `src/router.ts`

Every session tracks this state: current tier, current effort, `floor`, `floorOverride`, `pinned`, `contextTokens`, `turnsSinceSwitch`, `atBoundary` and `escalationSignal`.

Default config:

| Setting | Default |
|---|---|
| margin | 0.5 |
| minTurnsBetweenSwitches | 3 |
| minConfidence | 0.7 |
| upConfidence | 0.8 |
| summaryHandoffAbove | 20,000 tokens |
| summaryTokens | 5,000 |
| outputTokensPerTurn | 2,000 |

Expected remaining turns by task type: simple 2, chitchat 1, ordinary 4, architecture 4, refactor 8, hard-debug 6, long-run 20, security 6, schema 6.

Decision order:

1. **Pin wins, but never below the floor.** A pin below a security or schema floor is ignored. Only an explicit, logged floor override lifts the floor. The classifier still sets effort for a pinned session.
2. **Pick the target.** Use the classifier's tier if its confidence is at least `minConfidence`. Otherwise use at least Sonnet, so the router never drops to Haiku on low confidence. Then raise the target to the floor.
3. **Switching up is quality-driven.** A floor or an escalation signal switches up immediately. Otherwise the router switches up only if confidence is at least `upConfidence`. If it isn't, it stays on the current model and raises effort one step instead.
4. **Switching down is cost-driven, with hysteresis.** All of these must hold:
   - at least `minTurnsBetweenSwitches` turns since the last switch;
   - the previous turn ended cleanly (a natural boundary);
   - expected saving > rebuild cost × (1 + margin).

   The saving is the expected remaining turns × (warm-cache turn cost on the current model − warm-cache turn cost on the target). The rebuild cost is the cold cache-write cost of loading the context on the target. Sessions above `summaryHandoffAbove` may use a **summary handoff** when that is cheaper.
5. **Project policy cap.** "Highest auto model" caps automatic choices, unless a floor or a pin requires more.
6. **The first turn is never a "switch".** There is no cache to lose yet, so the session simply starts on the chosen model.

These are the **design decisions**. Keep them as written:

- **Switching works in both directions.** Haiku handles simple work and Opus or Fable handle hard work, and a session can move up or down. Every switch loses the prompt cache, so downward moves are gated by the hysteresis above.
- **Security and schema work set a sticky floor of Opus or higher** for the rest of the session. The user can lift it per session with "Override floor", and that is logged.
- **New sessions default to Auto.** Choosing a model is optional. Pinning is a dropdown next to "+ New session".
- **Escalation signals.** If the user's message matches pushback such as "that's wrong", "still failing", "doesn't work", "same error" or "try again", the next routing decision treats it as an escalation signal.

### 3.3 Switch mechanics: `src/session.ts`

- **Full handoff:** interrupt the turn if one is running, then call `setModel` on the same SDK session. The history is kept and the cache is rebuilt.
- **Summary handoff:**
  1. Fork the session (`resume` with `forkSession: true`) on Haiku, low effort, in plan mode, and ask it for a handoff summary. Prompt: *"Write a handoff summary of this conversation for another model that will continue the work. Use these headings: Goal, Decisions made, Current state, Open issues, Key files and commands. Be specific (paths, names, error messages). No preamble. Do not use any tools."*
  2. Start a fresh session on the target model.
  3. Prefix the next user message with `<handoff-summary>…</handoff-summary>` and the line "Continue from that state."
- **Effort changes** use `applyFlagSettings` (or the current SDK equivalent) between turns.
- **Force stop** calls `interrupt()`.

---

## 4. Architecture

```
Browser UI (web/*.html|js|css, no build step)
   │  fetch + Server-Sent Events, header x-cw-token
   ▼
src/server.ts      node:http, 127.0.0.1 only, Host check, per-run token, JSON API, SSE broadcast
   ▼
src/manager.ts     SessionManager: projects, sessions, turns, policy, routing per message, persistence, events
   ├─ src/classify.ts   rules classifier
   ├─ src/router.ts     route() and cost math
   ├─ src/session.ts    WrappedSession around the Agent SDK query(): streaming input queue, events, switch, stop
   ├─ src/discover.ts   finds existing Claude Code projects and sessions on this machine
   ├─ src/folders.ts    folder browser (folder names only) and common places
   ├─ src/github.ts     read-only GitHub connector: list repos, clone
   ├─ src/auth.ts       reads Claude Code's own sign-in status
   ├─ src/mock.ts       fake query() for tests
   └─ src/demo.ts       seeded demo projects and sessions
src/cli.ts         cw serve [--demo|--live] [--port N] [--no-open] | cw route "<prompt>" | cw chat | cw login
```

### File layout

```
package.json  tsconfig.json  README.md
docs/design.md  docs/routing-rubric.md
src/{models,classify,router,session,manager,server,discover,folders,github,auth,mock,demo,cli}.ts
web/{index.html,app.js,help.js,style.css}
test/{router,session,server,import,github,auth,failures}.test.ts
```

### package.json scripts

```json
{
  "type": "module",
  "engines": { "node": ">=22" },
  "scripts": {
    "start": "tsx src/cli.ts serve",
    "demo": "tsx src/cli.ts serve --demo",
    "live": "tsx src/cli.ts serve --live",
    "login": "tsx src/cli.ts login",
    "typecheck": "tsc -p tsconfig.json --noEmit",
    "test": "node --import tsx --test test/*.test.ts"
  },
  "dependencies": { "@anthropic-ai/claude-agent-sdk": "<pin exact current version>", "tsx": "^4" },
  "devDependencies": { "@types/node": "^22", "typescript": "^5" }
}
```

The SDK package ships the native Claude Code binary as a platform package, so no separate Claude Code install is needed.

### Persistence

- `~/.claudewrapper/state.json` (on Windows, `%USERPROFILE%\.claudewrapper\state.json`) holds projects, sessions, turns and UI state: last project and project folders. Write it atomically. Demo mode uses a separate file.
- `~/.claudewrapper/secrets.json` (mode 0600) holds only the optional GitHub token. Never log it, and mask it in the UI.

### API (all JSON, with the `x-cw-token` header)

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/state` | Projects, sessions, spend, mode |
| GET | `/api/events` | SSE events: `update`, `delta`, `progress`, `auth` |
| GET | `/api/auth[?fresh=1]` | Claude Code sign-in status |
| POST | `/api/selfcheck` | Test connection; returns a list of steps |
| GET | `/api/discover[?dir=]` | Claude Code projects and sessions found, plus a scan report |
| GET | `/api/folders?path=` | Subfolder names, for the folder browser |
| POST | `/api/ui` | Remember last project and project folders |
| POST | `/api/import`, `/api/projects` | Add a project |
| POST | `/api/sessions` | `{projectId, pin?, resumeFrom?}` |
| GET | `/api/sessions/:id[/preview?tier=]` | Session; cost preview of a switch |
| POST | `/api/sessions/:id/send` | `{text}`; answers 202 right away; reply streams over SSE |
| POST | `/api/sessions/:id/{stop,switch,pin,override-floor,handoff}` | Controls |
| GET, POST, DELETE | `/api/connectors[/github]`, `/api/connectors/github/repos`, `/api/clone` | GitHub connector |

---

## 5. Features (all exist in the original; build each one)

### Projects

- A **Project ▾** dropdown in the top bar lists all projects, with search and keyboard navigation. The last-used project is remembered.
- Import projects from Claude Code. Scan the session files' `cwd` values, both config dirs (`~/.claude` and `~/.config/claude`), the `projects` key in `~/.claude.json`, and the SDK's `listSessions({ includeProgrammatic: true })` with no limit. Show "Scan details": what was scanned and what was found.
- Say plainly that **claude.ai chats and web sessions can't be imported**: there is no consumer API for them.
- **"+ New project"** has a dropdown of found folders, plus a **Browse** folder picker that shows folder names only.
- A **"Projects folders"** setting, for example `Documents\projects`. It lists every subfolder with an **"Add all"** button.
- Per-project policy: working folder, highest auto model, down-switch margin, turns between switches, budget in USD, and a save-transcripts checkbox.

### Sessions

- A table with these columns, each with a plain-language tooltip: Session, Model badge, Effort, Status, Cache hit %, Cost, Why this model.
- **"+ New session"** sits in the top bar and above the table. It is never disabled without a reason: with no project chosen, it opens the project picker. The model choice is optional and defaults to Auto.
- Session view:
  - Badges for model, effort, status, routing mode, context tokens and cost, plus a "Last decision" line.
  - Controls: Force stop; Switch… (shows the cost of a full vs a summary handoff before confirming); Pin; Sub-session… (hand a side task to another model); Override floor (logged).
- **"Claude Code sessions in this folder (N)"** is a collapsible list under the chat. "Continue with routing" resumes one on a fork, so the original stays as it was. The list remembers whether it was open.

### Chat and feedback

- **Optimistic send.** The user's message appears instantly. If sending fails, the text goes back in the box with "Not sent: <reason>" and a Test connection button.
- **Live status line** with a spinner and a seconds counter: "Starting Claude Code… (the first message can take 10–30 s)", then "Claude is thinking…", "Claude is using <tool>…" and "Claude is writing…".
- **Streaming.** Use `includePartialMessages: true` and stream `text_delta` events over SSE. Don't add the full assistant text again when it was already streamed.
- **No silent hangs.**
  - If the SDK iterator throws (for example a missing working folder or a failed launch), end the turn with an orange system note that explains the fix: update Working folder, run `npm install`, wait for a usage limit, check the network.
  - On "No conversation found with session ID", post a note and retry **once** in a fresh session.
  - After 2 minutes with no reply, post a "Still waiting" note.
- **Prechecks before send:** reject empty text (400), a session that is already running (409), and a missing project folder (400, with a plain fix).
- **Test connection** checks, in order: Claude Code is installed, signed in, project folder exists, and Claude answers a one-word test. The test uses Haiku, plan mode, `maxTurns: 1`, `persistSession: false`.
- The **"Show model & cost per message"** toggle opens a per-turn table: #, Model, Effort, Read, Reused, Wrote, Cost. It is hidden by default so the chat gets the full width, and the choice is remembered in localStorage.
- The page always opens scrolled to the top: set `history.scrollRestoration = "manual"` and focus the message box with `{ preventScroll: true }`. Only the chat box auto-scrolls.

### Sign-in

- Run `claude auth status --json` with the bundled binary. Show a pill: "Claude account", "API key" or "Not signed in". When needed, show a red banner with steps.
- `npm run login` (`cw login`) runs Claude Code's own `auth login` with inherited stdio. The wrapper never handles credentials or offers its own claude.ai login: Anthropic's terms don't allow third-party apps to do that.
- `npm start` picks live mode when Claude Code is signed in or an API key is set. Otherwise it starts in demo mode and says why.
- Auth errors during a turn show the sign-in fix in the chat and refresh the pill.

### Connectors tab (GitHub, read-only)

- Paste a fine-grained token with read-only Contents and Metadata. It is stored in `secrets.json` and shown masked.
- Search the user's repos, then **Clone** one into a chosen folder. It becomes a project.
- Pass the token to `git clone` through `GIT_CONFIG_COUNT`/`KEY`/`VALUE` environment variables (`http.https://github.com/.extraheader`), never in argv or `.git/config`. If the token is refused, retry once without it, which works for public repos.

### Costs tab

- Spend per project, per model and in total, against the budget.

### Help

- A first-visit **tour**: 7 spotlight steps, Skip and Back, remembered in localStorage. It covers: what the app does, pick a project, start a session, say what you want, see who answered and what it cost, keep an eye on spend, and where Help is.
- A **Help** dialog with "Take the tour", "Test connection", and a glossary: Auto, Security/schema floor, Model, Effort, Cache hit, Cost, Why this model, Pin, Force stop, Switch, Sub-session, Sign-in, Project.
- A first-run "Getting started" card with 3 steps.

### Security baseline

- Bind to `127.0.0.1` only, reject other Host headers, and require a per-run random token injected into the page.
- Render all dynamic text with `textContent`, never `innerHTML` from data.
- No secrets in logs. Use a 0600 secrets file.
- Never put personal data in fixtures or demo data.

---

## 6. CLI

| Command | What it does |
|---|---|
| `cw serve [--demo\|--live] [--port N] [--no-open]` | Starts the web UI. The default port is 4317. |
| `cw route "<prompt>" [--tier T] [--context N] [--floor T] [--mid-task] [--turns-since N]` | Dry-runs a routing decision |
| `cw chat [--cwd DIR] [--pin T]` | Terminal chat with routing |
| `cw login` | Runs Claude Code's own sign-in, then shows the status |

---

## 7. Tests (node:test, no network by default)

- **Router:** every row of §3.1 and every rule of §3.2:
  - pins vs floors;
  - low confidence goes to Sonnet;
  - switching up raises effort instead when confidence is low;
  - each down-switch hold reason: too soon, not at a boundary, saving too small;
  - when a summary handoff is chosen;
  - the policy cap;
  - the first turn is not a switch.
- **Session** with a mock `query()`:
  - streaming deltas appear once;
  - a full switch and a summary handoff;
  - interrupt;
  - a launch failure ends the turn with a visible message;
  - a bad resume retries once fresh.
- **Server:**
  - token and Host checks;
  - 400 for an empty send;
  - selfcheck in demo mode;
  - discover, folders, ui and connectors routes.
- **GitHub:**
  - repo parsing;
  - the clone command keeps the token out of argv;
  - masking.
  - A network clone test runs only with `CW_NETWORK_TESTS=1`.
- **Auth:** parsing `claude auth status --json` and handling its failures.

---

## 8. Setup on Windows (PowerShell)

```powershell
# Prerequisites: Node.js 22+ and Git
node --version
cd $HOME\Documents\projects            # or wherever you keep code
mkdir claudeWrapper; cd claudeWrapper  # (or: git clone <repo-url>; cd claudeWrapper)
npm install
npm run login      # one-time: signs in with Claude Code's own login (Claude account or API key)
npm run demo       # try it with simulated Claude, no cost
npm run live       # real Claude; opens http://127.0.0.1:4317/
npm test
```

---

## 9. Done means

- `npm run typecheck` is clean and `npm test` is green.
- In demo mode, a non-developer can follow the tour, pick a project, start a session, send a message, and see a status line within 1 second. They also see a streamed reply, the model badge, "Why this model", the cost, and the hidden-by-default per-message cost table.
- In live mode, `Test connection` passes, the first streamed text arrives within a few seconds of the cold start, and a moved project folder produces a clear fix instead of a hang.

---

## 10. Build order with acceptance checks

| # | Step | Acceptance check |
|---|---|---|
| 1 | Scaffold: package.json, tsconfig (strict, ESM, NodeNext), `src/models.ts` with the price table and model IDs | `npm run typecheck` passes |
| 2 | `classify.ts` and `router.ts` as pure functions, plus `cw route` | Router tests cover every rule in §3; `cw route "rotate the jwt signing keys"` gives Opus with a sticky floor; `cw route "rename foo to bar"` gives Haiku |
| 3 | `session.ts`: WrappedSession over `query()` with a streaming input queue, events, interrupt, setModel, effort, full and summary handoff; `mock.ts` | Session tests pass with the mock |
| 4 | `manager.ts`: projects, sessions, per-message routing, policy cap, floor override log, turn records with cost and cache hit, JSON persistence | Restarting the server keeps all projects and sessions |
| 5 | `server.ts`: API, SSE, token and Host checks; `demo.ts`; `cw serve` | `npm run demo` serves the UI; API without the token answers 401 |
| 6 | Web UI: project picker, sessions table, session view, chat, controls, policy panel, Costs tab | You can click through a whole demo session |
| 7 | `discover.ts`, `folders.ts`, project folders and "Add all", import and "Continue with routing" | Real Claude Code projects on this machine are listed, with Scan details |
| 8 | `auth.ts`, `cw login`, sign-in pill and banner, auto live/demo choice | When signed out the banner shows `npm run login`; after login the pill says Claude account |
| 9 | Streaming, status line, failure notes, resume retry, prechecks, Test connection | Sending to a deleted folder shows the fix instantly; selfcheck lists ✓ steps |
| 10 | Connectors tab and GitHub clone | Cloning a public repo works without a token; the token never shows in `ps` output or `.git/config` |
| 11 | Help: tour, glossary, first-run card, column tooltips; cost table toggle; scroll fixes; Claude Code sessions list under the chat | A first visit starts the tour; toggles survive a reload; the page opens at the top |
| 12 | README with setup, Sign-in and Connectors sections; a design doc with the decisions in §3.2 | A new user can get from zero to the first reply with only the README |
