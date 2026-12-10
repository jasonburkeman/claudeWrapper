# claudeWrapper: setup guide

A guide for someone new to claudeWrapper, from install to first chat. Everything personal (keys, emails, folders, domains) is a placeholder you replace with your own.

## What it is

claudeWrapper is a local web app (the "command center") that wraps Claude Code sessions. For each message it decides how hard the task is and picks the model and effort to match: **Haiku** for simple work, then **Sonnet**, **Opus**, and **Fable** for the hardest. It moves up when a task gets harder and back down when it gets easy again, and it tracks what everything costs.

It also has:
- one chat for all your projects (`@project` sends a message to a specific project),
- optional non-Claude models (GPT, Gemini, DeepSeek and others) through OpenRouter,
- an **agent mode** where those models can edit code in a scratch copy, with approval cards and spend caps,
- an optional hosted version on Cloudflare.

It runs on your own computer at `http://127.0.0.1:4317` and only accepts connections from that computer.

## Requirements

| What | Why | Check |
|---|---|---|
| **Node.js 22 or newer** | Runs the app | `node -v` |
| **Git** | Clone the repo. On Windows install **Git for Windows**, which includes Git Bash (agent mode needs it) | `git --version` |
| **A Claude login for Claude Code** | Live mode runs Claude Code. Either a Claude subscription (Pro/Max/Team) **or** an Anthropic API key. You don't need both. | `npm run login` (below) |
| OpenRouter API key *(optional)* | Only for non-Claude models and agent mode | — |

**Money:** on a Claude subscription, Claude usage counts against your plan, not extra charges. On an Anthropic API key, every message is billed per token to that Console account. OpenRouter models always cost credits.

## Install

The repo is public. Replace `<repo-url>` with the GitHub URL you were given (it ends in `claudeWrapper.git`).

**Windows (PowerShell, normal window, not Administrator):**

```powershell
node -v                                     # must say v22 or higher
New-Item -ItemType Directory -Force "$HOME\projects" | Out-Null
cd "$HOME\projects"
git clone <repo-url>
cd claudeWrapper
npm install
npm test                                    # all tests should pass; no API calls, no cost
```

**macOS / Linux (bash or zsh):**

```bash
node -v                                     # must say v22 or higher
mkdir -p ~/projects && cd ~/projects
git clone <repo-url>
cd claudeWrapper
npm install
npm test
```

To update later: `cd` into the folder, then `git pull` and `npm install`.

## Run it

All commands run from the `claudeWrapper` folder.

| Command | What it does | Costs money? |
|---|---|---|
| `npm run demo` | Sample projects, simulated Claude, saves nothing. Start here. | No |
| `npm run login` | Signs Claude Code in to your Claude account (opens a browser) | No |
| `npm run live` | Real Claude, your real projects | Depends on your login (see above) |
| `npm start` | Live if a login/key is found, otherwise demo | Same as live |

The browser opens by itself. Press **Ctrl+C** in the terminal to stop. Change the port with `npm run live -- --port 5000` or the `CW_PORT` environment variable.

**First live run:**
1. Run `npm run login` and sign in in the browser window that opens. Signing in to the Claude website or desktop app alone does **not** sign in Claude Code.
2. Run `npm run live`. The badge at the top says which login is in use (subscription or API key). If it says **Not signed in**, run `npm run login` again and click **Check again**.

## Keys: set them safely

Rules:
- **Keys go in environment variables, never in a file in the repo** (not in `.env`, not in code, not in a commit).
- Don't paste keys into chats, screenshots or issues.
- If a key leaks, revoke it at once in the provider's console and make a new one.

**Anthropic API key** (only if you are *not* using a subscription). Create it at console.anthropic.com › API keys, and set a monthly spend limit there under Billing › Limits.

```powershell
# Windows: this window only
$env:ANTHROPIC_API_KEY = "<your Anthropic key>"
# Windows: saved for new windows (restart the terminal after)
[Environment]::SetEnvironmentVariable("ANTHROPIC_API_KEY", "<your Anthropic key>", "User")
```
```bash
# macOS / Linux: this terminal only
export ANTHROPIC_API_KEY="<your Anthropic key>"
# to keep it, add that line to ~/.zshrc or ~/.bashrc
```

If `ANTHROPIC_API_KEY` is set, Claude Code uses it **instead of** your subscription. To go back to the subscription, remove it (`Remove-Item Env:ANTHROPIC_API_KEY` in PowerShell, `unset ANTHROPIC_API_KEY` in bash, and delete it from Windows "Environment Variables" or your shell profile if you saved it).

**OpenRouter key** (optional). Create it at openrouter.ai › Keys. Set a credit limit on the key.

```powershell
[Environment]::SetEnvironmentVariable("OPENROUTER_API_KEY", "<your OpenRouter key>", "User")   # then restart the app
```
```bash
export OPENROUTER_API_KEY="<your OpenRouter key>"
```

The app reads the OpenRouter key at start-up and removes it from its own environment, so Claude Code and any commands it runs never see it.

**GitHub token** (optional, for the Connectors tab). Use a fine-grained token with **Contents: Read-only**, limited to the repos you want. Paste it in the app; it's kept in `~/.claudewrapper/secrets.json` (owner-only permissions), never in a repo's `.git/config`.

## Add projects

In the web app:
- **Import:** pick a folder you've already used with Claude Code.
- **+ New:** enter a name and an existing folder (for example `<your projects folder>/my-app`).
- **Connectors tab:** paste a GitHub token to list your repos, then **Clone & add**. Existing folders are never overwritten.

Then click **+ New session**, type at the bottom and press Enter. Claude works inside that project's folder and can edit files and run commands there, so only add folders you're happy for it to change. Use git so you can review and undo.

You can also **Continue** an existing Claude Code session from the list under "Claude Code sessions in this folder". Don't send from the wrapper and Claude Code at the same time.

## Chat, Auto routing and checkpoints

- **One chat for all projects.** Type `@myproject fix the login bug` to send to that project. Messages without `@` go to the last project. Type `@` for a list, or press **Ctrl+K** to switch.
- **Model** and **Effort** stay on **Auto** unless you pick one. Each reply shows the project, model, effort and cost.
- **How Auto decides:** rules classify each message (simple edit, ordinary fix, design, security, and so on), with a quick Haiku check when the rules aren't sure. It then picks a model and effort. To avoid flip-flopping, it only moves down after a few turns and with a margin (**hysteresis**), and switches at natural boundaries.
- **Security and schema work** always gets Opus or higher (the "floor"), even above your project's highest auto model. **Override floor** lifts that for one session and logs it.
- **Checkpoints:** at the start of each task Auto proposes a starting model and effort (shown as a plan line in the chat). During work it re-checks: for example, if tests fail twice in a row it moves up a tier.
- **Outcome learning:** per project, Auto notes which model got each kind of task right and tries a cheaper one after a run of successes. It never does this for security/schema work, never for pinned models and never with paid OpenRouter models. Reset it in Settings.
- **Session controls:** **Force stop**, **Switch…** (shows the cost of switching with full history vs a summary), **Set pin**, **Sub-session…** (one task on another model), **Override floor**.

## Other models and agent mode (optional, needs OpenRouter)

**Plain chat with other models:** Model › *Choose another model…* lists GPT, Gemini, Llama, Grok, DeepSeek and more, with prices. These chats have no tools and no file access. Pick Auto or a Claude model to go back.

**Agent mode** lets an OpenRouter model actually work on code, in a scratch copy of the project (a git worktree on a `cw/agent-…` branch). Your real folder is untouched until you click **Apply**. The project must be a git repository.

In the web app, pick a model marked **agent**. Cards appear in the chat:

| Card | Buttons |
|---|---|
| **Spend** (with an estimate) | Approve / Don't spend |
| **Command** (anything that runs code, including `npm test`) | Allow once / Allow in this chat / Don't allow |
| **Result** (the diff) | Apply / Keep on branch only |

Read-only commands (`git status`, `ls`, `grep`, …) run without asking. If the model gets stuck (tests fail twice), Claude takes over in the same copy.

**Spend caps** for paid models (defaults **$1 per session**, **$5 per day**):

```powershell
[Environment]::SetEnvironmentVariable("CW_AGENT_CAP_SESSION_USD", "1", "User")
[Environment]::SetEnvironmentVariable("CW_AGENT_CAP_DAY_USD", "5", "User")    # restart the app after
```
```bash
export CW_AGENT_CAP_SESSION_USD=1
export CW_AGENT_CAP_DAY_USD=5
```

You get an alert at 80% and at 100% of each cap. Over the daily cap, paid models are refused until midnight; Claude keeps working.

**From the terminal** (there is no `cw` command; use `npx tsx src/cli.ts`):

```bash
npx tsx src/cli.ts agent --list-models     # models that can run as agents, cheapest first (no key needed)
npx tsx src/cli.ts agent "add a unit test for parseTier" --model <id from the list> --cwd <path to a git repo>
```

Options: `--max-steps N`, `--cap-session USD`, `--cap-day USD`, `--max-tier 0-3` (Haiku to Fable). Paid calls are logged in `~/.claudewrapper/paid-spend.jsonl`.

## Costs tab

Spend today, this month and all time; spend per day (7, 30 or 90 days); per project, model and kind of work; and "Saved vs Fable", an estimate of what the same work would have cost on the top model. On a subscription login, Claude amounts are list-price *value*, not charges. The **Today** screen also shows what needs you, branches to merge, and spend against budgets.

## Settings (per project)

Open a project and expand **Settings**.

| Setting | What it does |
|---|---|
| Working folder | Where Claude works for this project |
| Highest auto model | Auto never goes above this (security/schema floor can still exceed it) |
| Down-switch margin | How clearly easier a task must be before Auto moves down |
| Turns between switches | Minimum turns between model changes |
| Budget (USD) | Monthly budget for this project; alerts at 80% and 100% |
| Save transcripts | Save chat text to disk (off = only costs and metadata) |
| Haiku checks hard messages | Let a quick Haiku call classify messages the rules aren't sure about |
| Trim long chats / Trim Claude at (tokens) | Summarize older turns once a conversation nears this size (default 120K) to send fewer tokens |
| Learned results / Reset | What outcome learning has found; Reset forgets it |

## Where your data lives

Everything local is under `~/.claudewrapper/` (Windows: `%USERPROFILE%\.claudewrapper\`):
- `state.json`: projects, sessions, costs (chat text only where Save transcripts is on),
- `secrets.json`: GitHub token, owner-only,
- `paid-spend.jsonl`: paid agent calls.

Demo mode saves nothing.

## Optional: hosted dashboard on Cloudflare

You can run it in the cloud behind Cloudflare Access so you can use it with your computer off. Follow [deploy/cloudflare/README.md](../deploy/cloudflare/README.md), but **change the values that belong to the original owner first**:
- in `wrangler.jsonc`: the `routes` pattern and `DASH_HOSTNAME` (use your own domain),
- the Access policy: your own email,
- secrets (`wrangler secret put`): your own Anthropic key, GitHub token, Access team domain and AUD tag.

It costs about $10/month on Cloudflare plus Claude API usage. Agent mode is off on the hosted version.

## Tests

```bash
npm test            # unit tests, no API calls, no cost
npm run typecheck   # TypeScript check
```

## Troubleshooting

| Problem | Fix |
|---|---|
| **401 / "invalid api key" / Not signed in** right after setting a key | You probably pasted the example text (`sk-ant-...` or `<your key>`) instead of a real key. Check with `echo $env:ANTHROPIC_API_KEY` (PowerShell) or `echo $ANTHROPIC_API_KEY` (bash). Or remove the key and use `npm run login` with your subscription. |
| "Not signed in" though you're signed in to claude.ai | Claude Code has its own login. Run `npm run login`, then **Check again**. |
| Using the API key when you wanted your subscription | `ANTHROPIC_API_KEY` is set somewhere. Remove it from the terminal and your saved environment variables, then restart. |
| `cw` is not recognized | There is no global `cw` command. Use `npx tsx src/cli.ts <command>` from the claudeWrapper folder (or `npm run cw -- <command>`). |
| Agent mode commands fail on Windows | Install **Git for Windows** (it includes Git Bash) and make sure `git` is on PATH. Agent commands run in Git Bash. |
| Tests or git diffs fail on Windows with line-ending noise | Windows git may convert line endings (CRLF). The tests handle `core.autocrlf=true`. If shell scripts break (`\r: command not found`), run `git config core.autocrlf input`, then `git rm --cached -r . -q` and `git reset --hard` to re-checkout. |
| `node` version error / install fails | You need Node 22+. Install the current LTS from nodejs.org and open a new terminal. |
| New environment variable isn't picked up | Saved variables only apply to **new** terminals. Close the terminal, open a new one, restart the app. |
| Page says "missing or wrong token; reload the page" | The app restarted. Reload the browser tab. |
| Port 4317 already in use | Another copy is running. Stop it, or run `npm run live -- --port 5000`. |
| Agent mode says the folder isn't a git repo | Run `git init` and make a first commit in the project, or pick a project that's already a repo. |
| "Clone & add" fails | Check the token has access to that repo and hasn't expired. Install Git. |

## Security notes

- **Claude can edit files and run commands in project folders.** Only add folders you're happy for it to change, keep them under git, and review changes before you commit or push.
- **Keys:** environment variables only, never in repo files or commits. Set spend limits at Anthropic and OpenRouter. Revoke anything that leaks.
- **Local only:** the app listens on `127.0.0.1` and every API call needs a token baked into the page. Don't expose the port to your network or the internet (no port forwarding, no `0.0.0.0`). For remote access use the Cloudflare setup with Access in front.
- **Agent mode** works in a scratch copy, asks before running code or spending, and never gives the model your keys. Repo files can contain instructions aimed at the model ("prompt injection"), so read the command and diff cards before approving.
- **GitHub token:** fine-grained, limited to specific repos, read-only unless you set up the hosted version.
