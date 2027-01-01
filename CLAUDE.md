# claudeWrapper

Wrapper around Claude Code / Agent SDK for control of models, effort, chats, sessions and cost.
Runs as a local web UI, a Windows Electron app and a Cloudflare-hosted dashboard.

## Scope
- AI only: models, effort, chats, sessions, costs. No personal command-center tabs (today, intel, ops).
- UI: maximum chat space, uncluttered. Other (OpenRouter) models stay collapsed behind one entry.
- Security and schema work never routes below Opus. Moving hard-debug or refactor off Opus needs a bigger eval first.

## Commands
- `npm run typecheck`
- `npm test` (Node test runner, `test/*.test.ts`)
- `npm run demo` (sample data, no API key)
- `npm run eval`, `npm run eval:routes` (model eval; see `docs/model-eval.md`)

## Where things are
- `src/` server, routing, sessions, costs; `web/` UI (plain JS); `desktop/` Electron; `deploy/cloudflare/` hosted.

## Releasing and deploying
- Desktop: bump `version` in `package.json`, merge, push tag `vX.Y.Z`. The Action builds a **draft** release; installed apps only update once it is published.
- Hosted: `npx wrangler deploy` on a PC with Docker running. Back out with `npx wrangler rollback`. A merge does not deploy.
- This repo is public. Never commit keys, tokens or personal data.
