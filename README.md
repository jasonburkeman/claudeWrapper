# claudeWrapper
wrapper around claude to control model

## Docs (draft)
- [Routing rubric](docs/routing-rubric.md): task type → model + effort
- [Design](docs/design.md): Agent SDK sessions, command center, two-way switching with hysteresis, force stop + switch, cost tracking
- [Skill proposal](docs/skill-proposal.md): extending `model-effort-check`

## Command center (web UI)

One command starts it and opens your browser. Without an API key it runs in **demo mode**: simulated Claude, sample projects and sessions, no API calls, no cost.

```powershell
cd C:\dev\claudeWrapper
git pull
npm install
npm run demo        # demo mode, always simulated
npm start           # live if ANTHROPIC_API_KEY is set, otherwise demo
npm run live        # live only (real API calls, real cost)
```

It serves on http://127.0.0.1:4317 (change with `--port` or `CW_PORT`). It only accepts connections from this computer, and every API call needs a token baked into the page, because live sessions can edit files and run commands in the project folder.

What's in it:
- **Projects:** working folder, spend vs budget, and a routing policy (highest auto model, down-switch margin, turns between switches, save transcripts).
- **Sessions:** model, effort, status, cache hit rate, cost and the last routing decision for each session.
- **Session view:** chat, per-turn table (tokens, cache hit, cost), and controls: **Force stop**, **Switch…** (shows the cost of full history vs a summary first), **Set pin**, **Sub-session…** (runs one task on another model and posts the result back), **Override floor** (lifts the security/schema rule for that session; logged).
- **Costs:** spend per project and model, and the top sessions.

Live state is saved to `%USERPROFILE%\.claudewrapper\state.json` (chat text only for projects with "Save transcripts" on). Demo mode keeps nothing.

## CLI

Requires Node 22+ and an Anthropic API key in `ANTHROPIC_API_KEY` (create one in the Claude Console under API keys; usage is billed to that Console account, not a claude.ai plan).

```bash
npm install
npm test                                   # router + session tests (no API calls)
npx tsx src/cli.ts route "rename this var" --tier opus --context 150000   # dry-run routing decision
npx tsx src/cli.ts chat --cwd /path/to/project                           # live session
```

In `chat`: `/stop` force-stops the running turn, `/switch <haiku|sonnet|opus|fable> [full|summary]` switches model, `/pin <tier|off>`, `/override-floor` lifts the security/schema floor for the session (logged), `/status`, `/quit`.

### Windows (PowerShell)

Use a normal (not Administrator) PowerShell window. Don't work in `C:\WINDOWS\System32`.

```powershell
node -v                                    # needs v22 or newer
New-Item -ItemType Directory -Force C:\dev | Out-Null
cd C:\dev
git clone https://github.com/jasonburkeman/claudeWrapper.git
cd claudeWrapper
git checkout claude/project-thread-0faczo  # until PR #2 is merged; then use main
npm install
npm test

$env:ANTHROPIC_API_KEY = "sk-ant-..."      # this window only
# setx ANTHROPIC_API_KEY "sk-ant-..."      # or save it for new windows

npx tsx src/cli.ts route "rename this variable" --tier opus --context 150000   # dry run, no API call
npx tsx src/cli.ts chat --cwd C:\dev\claudeWrapper
```
