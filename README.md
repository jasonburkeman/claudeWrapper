# claudeWrapper
wrapper around claude to control model

**New here? Start with the [setup guide](docs/SETUP-FOR-FRIEND.md).**

## Docs (draft)
- [Routing rubric](docs/routing-rubric.md): task type → model + effort
- [Design](docs/design.md): Agent SDK sessions, command center, two-way switching with hysteresis, force stop + switch, cost tracking
- [Skill proposal](docs/skill-proposal.md): extending `model-effort-check`

## How to use (Windows PowerShell)

**1. Try it with sample data (no API key, no cost)**
```powershell
cd C:\dev\claudeWrapper
npm run demo
```
Demo mode shows two made-up projects and saves nothing. Press Ctrl+C to stop it.

**2. Use it with your own projects (live)**
```powershell
cd C:\dev\claudeWrapper
$env:ANTHROPIC_API_KEY = "sk-ant-..."     # or set it once with: setx ANTHROPIC_API_KEY "sk-ant-..."
npm run live
```
Then in the browser:
1. **Add a project.** Click **Project ▾** at the top: it lists folders you've already used with Claude Code, or click **+ Add a folder…** and enter a name and folder (for example `C:\dev\my-app`). The folder must exist. Per-project settings (budget, highest model) are at the top of the Settings tab.
2. **Start a session.** Pick the project in the Chat tab, type in the box at the bottom and press Enter (or use **+ New session** on the Sessions tab). Each message is routed to Haiku, Sonnet, Opus or Fable, and Claude works inside the project folder.
3. **Or continue an old Claude Code session.** Under "Claude Code sessions in this folder", click **Continue here**. Its earlier messages are shown and it stays the same conversation: what you send in the wrapper also shows in Claude Code (`claude --resume`), and anything you add there is pulled in the next time you open it here. Don't send from both at once. This works in the PC version only; the hosted dashboard shows titles from `cw sync` but never the chat text. Cowork tasks are listed but can't be continued here (Cowork keeps the conversation inside the desktop app's sandbox).
4. **Steer it** with the buttons above the chat: Force stop, Switch… (shows the cost first), Set pin, Sub-session…, Override floor.

Projects, sessions and costs are saved in `%USERPROFILE%\.claudewrapper\state.json` and come back after a restart, including each session's conversation with Claude. Live mode uses your API key and costs real money; the Costs tab shows what you've spent.

## Desktop app (Windows)

claudeWrapper as its own app: a window, a Start menu entry, a tray icon, and the server starting and stopping with the app. It is the same UI and the same data (`%USERPROFILE%\.claudewrapper`) as `npm start`.

Build the installer (PowerShell, in the claudeWrapper folder):
```powershell
npm install
npm run desktop:build
```
Then run `release\claudeWrapper Setup <version>.exe` (the version is in package.json). It installs for your Windows user only (no admin), into `%LOCALAPPDATA%\Programs\claudeWrapper`. Windows SmartScreen may warn because the installer isn't code-signed: click **More info › Run anyway**. To try it without installing: `npm run desktop`.

- **Closing the window** keeps it running in the tray, so chats in progress keep going. Right-click the tray icon › **Quit claudeWrapper** to stop it (the server saves and stops too).
- **Tray menu:** Open, Sign in to Claude Code, Mode (Live / Demo), Restart server, Start with Windows (starts hidden in the tray), Open log folder, Quick-open hotkey, Notifications, Check for updates / Restart to update, Update automatically, Quit.
- It always starts in **Live** mode. If Claude Code isn't signed in, the banner has a **Sign in now** button.
- It uses port 4317. If `npm start` is already running, the app uses that server instead of starting a second one.
- Logs: `%APPDATA%\claudeWrapper\logs\server.log`. Uninstall from Windows Settings › Apps; your projects and chats in `.claudewrapper` are kept.
- **Quick-open hotkey:** Ctrl+Shift+Space from any app brings claudeWrapper up with the cursor in the chat box; press it again to send it back to the tray. Change it (Ctrl+Alt+C, Ctrl+Shift+K) or turn it off in the tray menu; if another app already uses the key, the tray says so.
- **Notifications:** while the window isn't in front, a Windows notification tells you when Claude finishes a reply, a turn stops, an agent question is waiting, or a spend cap reaches 80% or 100%. Click it to open that chat. Turn them off in the tray menu.
- **Automatic updates** (installed app only): it checks this repo's GitHub releases 15 seconds after start and every 6 hours, downloads a newer version in the background, and tells you in a tray pop-up. Choose **Restart to update** in the tray, or it installs the next time you quit. It never restarts on its own, so a running chat isn't cut off. Untick **Update automatically** to stop the checks. The installer isn't code-signed and doesn't need to be for this: an update is trusted because it comes from this repo's published releases with a matching SHA-512, so anyone who can publish a release here can ship code to the PC.
- **Publishing an update:** bump `version` in package.json, merge, then push a tag with the same version (`git tag v0.2.1; git push origin v0.2.1`). The *Desktop release* GitHub Action builds the installer on Windows and uploads it to a **draft** release. Installed apps ignore drafts: open the release on GitHub and press **Publish release** when you want it to go out. To pull a bad release, delete it (or mark it a draft again) on GitHub; apps that already updated stay on it until a newer version is published, because downgrades are off. Pull requests that touch the desktop app also build the installer (not published) as a check.
- The first update-capable version (0.2.0) has to be installed by hand once; 0.1.0 can't update itself.

## Hosted dashboard (Cloudflare)

To use the dashboard from anywhere with your PC off, deploy it to Cloudflare behind Cloudflare Access. In that version, Claude works on cloned GitHub repos and pushes its changes to `cw/` branches. Steps: [deploy/cloudflare/README.md](deploy/cloudflare/README.md).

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
- **Elsewhere (Sessions tab):** work you did without the dashboard, per project: `claude/` branches from Claude Code on the web and other pushed branches with commits not yet merged (any project linked to a GitHub repo), plus Claude Code and Cowork sessions on your PC from the last 7 days, matched to projects by folder (local mode reads them directly; the hosted dashboard gets titles, folders and times from `cw sync` on the PC, see deploy/cloudflare/README.md › PC sync). The app opens on Chat, or on the tab you last used if that was in the last 30 minutes.
- **Chat:** one chat for every project. Type `@orchaestra fix the printer timeout` and the message goes to that project; messages without an `@` stay on the last project. Type `@` for a list of projects, or press **Ctrl+K** to switch. Each reply shows project, model, effort and cost; the header shows this chat, this project and all projects. **Model** and **Effort** stay on Auto unless you pick one for that project's chat. **New chat** starts a fresh conversation (older ones stay under Sessions). Each project keeps its own Claude conversation, so context doesn't mix between projects.
- **Other models (optional):** Model › *Choose another model…* opens a searchable list of GPT, Gemini, Llama, Grok, DeepSeek and more, through OpenRouter, with price per 1M tokens. These chats are plain chat: no tools, no files, no Auto, no security floor. Pick Auto or a Claude model to go back; Claude is told what the other model said. Costs count toward budgets. Needs an OpenRouter key: on the PC set the user environment variable `OPENROUTER_API_KEY` (PowerShell: `[Environment]::SetEnvironmentVariable("OPENROUTER_API_KEY", "<key>", "User")`, then restart the app); hosted, see deploy/cloudflare/README.md › Other models. The app reads the key at start-up and removes it from its environment, so Claude Code never sees it.
- **Projects:** working folder, spend vs budget, and a routing policy (highest auto model, down-switch margin, turns between switches, save transcripts).
- **Sessions:** model, effort, status, cache hit rate, cost and the last routing decision for each session.
- **Session view:** chat, per-turn table (tokens, cache hit, cost), and controls: **Force stop**, **Switch…** (shows the cost of full history vs a summary first), **Set pin**, **Sub-session…** (runs one task on another model and posts the result back), **Override floor** (lifts the security/schema rule for that session; logged).
- **Costs:** spend today, this month and all time; spend per day (7, 30 or 90 days); spend per project, model and kind of work; and "Saved vs Fable": what the same tokens would have cost on the top model (an estimate). On the plan sign-in, Claude costs are list-price value, not charges.
- **Spend limits:** a project's monthly budget (Settings › Budget) stops new messages at 100%, on the PC and hosted, and a Claude turn that would go past what's left is stopped mid-turn. **Most per message** (Settings, under Budget) stops any single turn that spends more than you set. Each turn's cost is priced as Claude's requests come back, so a stop lands within one request of the limit.
- **Attach files and images:** in the Chat tab, click 📎, paste a screenshot, or drop files on the message box. Images (PNG, JPEG, GIF, WebP, up to 5 MB) and PDFs (up to 20 MB) go to Claude as pictures and documents; text files (code, logs, CSV, up to 512 KB) are added to the message. Other files are refused with a reason (put them in the project folder and ask Claude to read them). Attachments show on the message and are kept in `%USERPROFILE%\.claudewrapper\attachments`. Claude chats only for now; other models refuse them. Images and PDFs add to the turn's tokens.
- **Compare models side by side:** **Compare** above the chat sends one prompt to 2 or 3 models at once (any Claude model, or another model through OpenRouter) and shows the answers in columns with time and cost. By default each model also gets the chat's last 8 messages. It's read-only: Claude can read the project but not change it, and other models have no tools. **Use … for this chat** switches the chat to the model you liked. The runs don't show in the Sessions list, but their cost counts toward spend, caps and the Costs tab; spend caps pause comparisons.
- **Export a chat:** **Export** above the chat (or *More controls* in a session) downloads it as Markdown, to read or paste into a PR or doc, with each reply's model, effort and cost, the steps Claude took, model switches and attachment names; or as JSON with everything kept about it (turns, tokens, routing, costs). In projects that don't save transcripts, messages from before the last restart are gone, so the export lists just the turns and says why.
- **Search and pinned sessions:** the Sessions tab has a search box (Ctrl+Shift+F from anywhere) that finds chats in every project whose title or messages contain all the words you type; "quoted phrases" stay together, and **this project only** narrows it. Click a result to open that chat. The ☆ next to a session pins it to the top of the list. Projects that don't save transcripts keep messages only until the app restarts, so after a restart only their titles are found.
- **Spend caps (all projects):** Settings › Model & effort › Spend caps sets a **daily cap** (every chat and model, resets at midnight on the machine running the server) and a **per-chat cap** (one chat; New chat starts from zero), both off by default. At the cap, **Pause** stops new messages with a message saying which cap and how to continue, and stops a running reply when it would go past what's left. **Cheaper** lets Auto continue on Haiku; chats pinned to a model, on another model, or doing security/schema work pause instead, so nothing you asked for is downgraded silently. A chip next to the chat's cost shows the fuller of the two meters (amber at 80%, red at 100%). On a Max/Pro sign-in Claude's figures are list-price value rather than charges, so there the caps work as a usage limit.
- **Spend alerts:** at 80% of a cap you get a heads-up in the chat that spent it (and a pop-up on any tab), and again at 100%. Caps watched: the daily and per-chat spend caps, agent mode's per-chat and per-day caps for paid models, each project's monthly budget (Settings › Budget), and the hosted dashboard's monthly cap. Each alert fires once per cap and period. The Costs tab lists the caps at 80% or more.
- **Outcome learning** (per project): Auto records which Claude model got each kind of task right (a turn passes when it finished, its last test run passed, and your next message wasn't "that's wrong" or a switch up). After 5 passes in a row it tries one model cheaper; a cheaper model that passes 80% of 3+ recent tries is used from then on, and two failures send it back up. Never for security or schema work, never below their floor, never above the project's highest auto model, never when you pinned a model, and never an OpenRouter model, so it can't start paid spending. Settings shows the results; Reset forgets them.
- **Trim long chats** (Settings, on by default): Claude Code summarizes older turns once a Claude conversation nears 120K tokens (you can set 100K or more), instead of near the full window, so later turns send fewer tokens. Off automatically during security and schema work. For other models, turns that no longer fit get a short Haiku summary instead of being dropped; if the summary fails, the chat goes on without it.

Live state is saved to `%USERPROFILE%\.claudewrapper\state.json` (chat text only for projects with "Save transcripts" on). Demo mode keeps nothing.

### Sign-in (live mode)
Live sessions run Claude Code (the copy bundled with the Agent SDK), so they use Claude Code's own sign-in: your Claude account (Pro/Max/Team subscription) or an API key. **An API key is not required.** The badge at the top of the app says which one is in use.

If the app says **Not signed in**, open PowerShell in the claudeWrapper folder and run:

```powershell
npm run login
```

Sign in in the browser window that opens, then click **Check again** in the app. Signing in to the Claude website or the Claude desktop app alone doesn't sign in Claude Code. If `ANTHROPIC_API_KEY` is set, Claude Code uses it instead of your subscription; remove it (`Remove-Item Env:ANTHROPIC_API_KEY`, and from Windows "Environment Variables" if it's saved there) to use your subscription.

### Connectors (GitHub, GitLab)
Open the **Settings** tab (GitHub connector). Paste a fine-grained GitHub token with **Contents: Read-only** to list your repos, then **Clone & add** clones one into a folder you confirm (default `C:\dev`) and adds it as a project. An existing folder is never overwritten. Public repos can be cloned by URL with no token. The token is kept only in `%USERPROFILE%\.claudewrapper\secrets.json`, shown masked, and never written into a repo's `.git\config`. Needs Git for Windows on PATH. Read-only: no push or pull-request features.

**GitLab** (PC app only; the hosted dashboard is GitHub-only because its Worker injects only a GitHub token): same tab. Enter the server address (default `https://gitlab.com`, or your company's, e.g. `https://gitlab.example.com` or `https://example.com/gitlab`) and a personal access token with the **read_api** and **read_repository** scopes; connecting checks both scopes and says which is missing. It lists the projects you're a member of (subgroups included), shows them in the project picker (Ctrl+K) under **From your GitLab**, and clones them the same way: token saved next to the GitHub one, sent only to that server, passed to git as a one-shot header scoped to the server's URL, never in the remote URL, `.git\config` or error messages. The **Clone a repo by URL** box takes GitHub or GitLab addresses (`https://gitlab.com/group/sub/project`, or a page inside it like `/-/tree/main`); a bare `owner/repo` still means GitHub. https only. A server with a self-signed or company certificate gets an error that says how to fix it (set `NODE_EXTRA_CA_CERTS` to the CA `.pem` and restart; for git, `git config --global http.sslCAInfo <file>`); certificate checks are never switched off. GitLab projects don't appear in Sessions › Elsewhere (that view reads GitHub branches only).

### claude.ai projects (import and export)
claude.ai has no API for personal projects, so this goes through files, one way at a time:

- **Import:** on claude.ai open Settings > Privacy > Export data and download the zip from the email. In the app press Ctrl+K > **Import from claude.ai…**, choose the zip, tick the projects you want. Each becomes a new folder (default `Documents\claude.ai imports`): instructions in `CLAUDE.md` (Claude Code reads it on its own), knowledge files in `knowledge\`. It's a copy: nothing syncs back, and existing folders are never overwritten. Chats that aren't in a project can be copied too, as Markdown, into one "claude.ai chats" folder.
- **Export:** Settings > Project > **Export for claude.ai** downloads a zip with `instructions.txt` (from `CLAUDE.md`) and `files\` (from `knowledge\`), plus a README with the paste and upload steps. Files over claude.ai's 30 MB limit are left out and listed.

No claude.ai login, cookie or private endpoint is used. Desktop app only (the hosted dashboard's disk is wiped on restart).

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
git checkout main
npm install
npm test

$env:ANTHROPIC_API_KEY = "sk-ant-..."      # this window only
# setx ANTHROPIC_API_KEY "sk-ant-..."      # or save it for new windows

npx tsx src/cli.ts route "rename this variable" --tier opus --context 150000   # dry run, no API call
npx tsx src/cli.ts chat --cwd C:\dev\claudeWrapper
```

### Agent mode: non-Claude models with tools (PC only)

An OpenRouter model works on a task in a scratch copy of the project, with the wrapper's own tools. Read-only commands run freely; anything that runs code (including `npm test`) asks you first; spending asks you first with an estimate and stops at $1 per session and $5 per day. If the model gets stuck (tests fail twice in a row), Claude takes over in the same copy. At the end you see the changed files and choose whether to apply them. Design: [docs/agent-harness.md](docs/agent-harness.md).

There is no `cw` command unless you build and link the package; run it with `npx tsx src/cli.ts` from the claudeWrapper folder (PowerShell):

```powershell
cd C:\Users\shock\Documents\projects\claudeWrapper
git pull
npm install
npx tsx src/cli.ts agent --list-models                # models that can run as agents, cheapest first (no key needed)
$env:OPENROUTER_API_KEY = "<your OpenRouter key>"     # this window only; the app never saves it
npx tsx src/cli.ts agent "add a unit test for parseTier" --model <id from the list> --cwd C:\Users\shock\Documents\projects\claudeWrapper
```

The `--cwd` folder must be a git repository; its uncommitted changes are copied into the scratch copy as a snapshot commit, so the diff you apply is only the agent's work. Options: `--max-steps N`, `--cap-session USD`, `--cap-day USD`, `--max-tier 0-3` (Haiku to Fable), `--override-floor` (lets an unrated model take security/schema work; printed in the output). Paid calls are logged to `%USERPROFILE%\.claudewrapper\paid-spend.jsonl`.

**In the web app:** set `OPENROUTER_API_KEY` as a User environment variable, restart the app (`npm run live`), and pick a model marked **agent** in the model picker for a project that is a git repository. Spend, commands and the final diff each show up as a card in the chat with buttons (Approve / Don't spend, Allow once / Allow in this chat / Don't allow, then Apply / Keep on branch only). Caps: `CW_AGENT_CAP_SESSION_USD` and `CW_AGENT_CAP_DAY_USD` (defaults 1 and 5). Agent mode is off on the hosted dashboard.
