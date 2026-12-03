# claudeWrapper
wrapper around claude to control model

## Docs (draft)
- [Routing rubric](docs/routing-rubric.md): task type → model + effort
- [Design](docs/design.md): Agent SDK sessions, command center, two-way switching with hysteresis, force stop + switch, cost tracking
- [Skill proposal](docs/skill-proposal.md): extending `model-effort-check`

## Slice 1: CLI (no UI yet)

Requires Node 22+ and Claude credentials (`ant auth login`, or `ANTHROPIC_API_KEY`).

```bash
npm install
npm test                                   # router + session tests (no API calls)
npx tsx src/cli.ts route "rename this var" --tier opus --context 150000   # dry-run routing decision
npx tsx src/cli.ts chat --cwd /path/to/project                           # live session
```

In `chat`: `/stop` force-stops the running turn, `/switch <haiku|sonnet|opus|fable> [full|summary]` switches model, `/pin <tier|off>`, `/override-floor` lifts the security/schema floor for the session (logged), `/status`, `/quit`.
