# claudeWrapper
wrapper around claude to control model

## Docs (draft)
- [Routing rubric](docs/routing-rubric.md): task type → model + effort
- [Design](docs/design.md): Agent SDK sessions, command center, two-way switching with hysteresis, force stop + switch, cost tracking
- [Skill proposal](docs/skill-proposal.md): extending `model-effort-check`

## Slice 1: CLI (no UI yet)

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
