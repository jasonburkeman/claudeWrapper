# Hosted dashboard on Cloudflare

This runs claudeWrapper in the cloud at **https://dash.claudecommandcenter.com**, so you can use it from anywhere with your PC off. Only your email can sign in.

## How it works

```
Browser ─► Cloudflare Access (your email only)
        ─► Worker (checks the Access login again)
        ─► container running the app and Claude Code
```

- **Where Claude works.** Claude works on **copies of your GitHub repos**, cloned from the Connectors tab into the container. After every answer, its changes are committed and pushed to a **`cw/<session>` branch**. You review and merge them on GitHub.
- **What's saved.** Projects, sessions, **chat history** and costs are saved in a **private R2 bucket** called `claudewrapper-state`.
  - The bucket has no public access, Cloudflare encrypts it at rest, and only this Worker can read it.
  - A rolling daily copy is kept under `backups/` in the same bucket.
- **What's wiped.** The container's disk is wiped when it sleeps, which happens after 60 idle minutes. When you come back, it wakes in a few seconds. Repos are cloned again the next time you send a message, and Claude continues from your saved chat. If the app inside the container stops answering, the dashboard restarts only the app, so your clones are kept; the whole container (and its disk) is restarted only if that doesn't help. To see when and why it last restarted, open `/cw-container-status`.
- **Where the secrets live.** The container has **no secrets**. The Worker adds your Anthropic API key and GitHub token to the container's outgoing requests. The container can only reach Anthropic and GitHub.
- **Spend cap.** Sends stop once this month's spend reaches **$50**. That is `CW_MONTHLY_BUDGET_USD` in `wrangler.jsonc`. Per-project budgets in the Policy box are enforced too.
- **What's kept out of logs and commits.** Commit messages contain only the session id and turn number, never chat text. Logs contain no chat text or secrets.

## Cost

- Workers Paid plan: **$5/month**.
- Container: roughly **$5/month** if it's awake about 4 hours a day.
- R2: about $0 within the free allowance.
- **Claude API usage** comes on top, billed by Anthropic per token. Your Claude subscription doesn't cover it.

## One-time setup

You need: a Cloudflare account with **claudecommandcenter.com** on Cloudflare DNS, **Docker Desktop** (installed and running), **Node.js 22+**, and this repo on your PC.

### A. In your browser

1. **Workers Paid plan.**
   - Cloudflare dashboard → *Workers & Pages* → *Plans* → choose **Workers Paid**.
2. **Remove the old public prompt page.**
   - *Workers & Pages* → **claudewrapper-rebuild** → *Settings* → *Delete*.
3. **Anthropic API key.**
   - console.anthropic.com → *API keys* → *Create key*. Copy it.
   - Then *Billing* → *Limits* → set a monthly spend limit.
4. **GitHub token** (fine-grained).
   - github.com → *Settings* → *Developer settings* → *Fine-grained tokens* → *Generate new token*.
   - *Repository access*: **Only select repositories**. Pick the repos you want on the dashboard.
   - *Permissions*: **Contents: Read and write**, **Metadata: Read-only**. Copy the token.
5. **Cloudflare Access.** Do this **before** deploying, so the address is never open.
   - Cloudflare dashboard → *Zero Trust*. The Free plan is fine.
   - *Settings* → note your **team domain**, for example `yourteam.cloudflareaccess.com`.
   - *Access* → *Applications* → *Add an application* → **Self-hosted**.
     - Domain: `dash.claudecommandcenter.com`
     - Session duration: **8 hours**
   - Add a policy: Action **Allow**, Include **Emails** = your email address. To allow a second address, add it as another entry in the same Emails box.
   - Optional, recommended: sign in with Google or GitHub (with 2-step verification on) instead of email codes. Then add a **Require** rule for multi-factor authentication.
   - Save. Open the application and copy its **Application Audience (AUD) Tag**.

### B. In PowerShell

Run these in your claudeWrapper folder. `wrangler secret put` asks for each value; paste it and press Enter.

```powershell
cd C:\dev\claudeWrapper          # your claudeWrapper folder
git checkout main
git pull
Test-Path .\wrangler.jsonc        # must say True. If False, stop: you're in the wrong folder or branch
npm install
npx wrangler login
npx wrangler r2 bucket create claudewrapper-state
npx wrangler deploy
npx wrangler secret put ANTHROPIC_API_KEY
npx wrangler secret put GITHUB_TOKEN
npx wrangler secret put ACCESS_TEAM_DOMAIN
npx wrangler secret put ACCESS_AUD
npx wrangler secret put ALLOWED_EMAIL
```

- Run every command from the folder that holds `wrangler.jsonc` (the top of the repo). The Worker is named **claudewrapper** there.
- If wrangler shows "Detected Project Settings" or asks "What framework is your application using?", press **Ctrl+C**. It means wrangler didn't find `wrangler.jsonc`, so it's trying to make a different, static site. Go back to the first lines above.
- `npx wrangler login` opens your browser once to sign in to Cloudflare.
- `npx wrangler deploy` builds the container with Docker. The first build takes several minutes.
- For `ACCESS_TEAM_DOMAIN`, paste only the domain, for example `yourteam.cloudflareaccess.com`.
- For `ALLOWED_EMAIL`, use the same email(s) as in the Access policy. For two emails, type both on one line with a comma between them, for example `me@example.com,me@work.example`. Spaces and capital letters don't matter; no quotes.

Until all five secrets are set, the dashboard refuses every request, so it is never open in the meantime.

### C. Check it

1. Open **https://dash.claudecommandcenter.com**. You should see the Cloudflare Access sign-in. Sign in.
2. The dashboard opens with a blue note: "Hosted dashboard: …".
3. Click **Test connection**. Every line should show ✓.
4. Go to **Connectors**, pick a repo, then **Clone & add**. Click **+ New session** and send a small task.
5. After Claude answers, the chat says "Changes pushed to the cw/… branch". Check that branch on GitHub.
6. Lockdown check: open the address in a private window. You must get the Access sign-in, never the dashboard.

## PC sync (optional): show your PC's Claude Code and Cowork sessions

The hosted dashboard runs in Cloudflare, so it can't read your PC. It already shows work that reached GitHub (claude/ branches from Claude Code on the web, other pushed branches). To also see Claude Code and Cowork sessions that only live on your PC, run `cw sync` there. It sends, per session: where it came from, its title, last-activity time, folder, git branch and how it was started. **Never the conversation.** Check exactly what it sends with `--dry-run` first.

It signs in with a Cloudflare Access **service token**. The Worker lets that token do one thing only: `POST /api/outside/sync`. Everything else it tries gets 403.

### 1. In your browser (Cloudflare Zero Trust)

1. *Access* → *Service auth* → *Service Tokens* → **Create Service Token**. Name: `claudewrapper-pc-sync`. Duration: 1 year (set a reminder to renew).
2. Copy the **Client ID** (ends in `.access`) and the **Client Secret**. The secret is shown only once.
3. *Access* → *Applications* → your `dash.claudecommandcenter.com` app → *Policies* → **Add a policy**: Action **Service Auth**, Include **Service Token** = `claudewrapper-pc-sync`. Save. Keep your existing Allow policy for your email as it is.

### 2. In PowerShell (tell the Worker which token to accept)

```powershell
cd C:\Users\shock\Documents\projects\claudeWrapper
git checkout main
git pull
npm install
npx wrangler secret put SYNC_CLIENT_ID     # paste the Client ID (the one ending in .access), not the secret
npx wrangler deploy
```

`/cw-config-check` then shows `"syncClientIdSet": true`.

### 3. On the PC (set up and test)

```powershell
cd C:\Users\shock\Documents\projects\claudeWrapper
npx tsx src\cli.ts sync --setup      # address (Enter for dash.claudecommandcenter.com), Client ID, Client Secret
npx tsx src\cli.ts sync --dry-run    # prints what would be sent; sends nothing
npx tsx src\cli.ts sync              # sends once; should say "sent N sessions"
```

The settings go to `%USERPROFILE%\.claudewrapper\sync.json`, readable only by your Windows user. Open a project in the **Sessions** tab on the dashboard: *Elsewhere* now lists the PC's Claude Code and Cowork sessions for that project.

### 4. Keep it running (every 10 minutes, starts at logon)

```powershell
$dir = "C:\Users\shock\Documents\projects\claudeWrapper"
$cmd = "Set-Location '$dir'; npx tsx src\cli.ts sync --every 10 *>> `"$env:USERPROFILE\.claudewrapper\sync.log`""
$action = New-ScheduledTaskAction -Execute "powershell.exe" -Argument "-NoProfile -WindowStyle Hidden -Command $cmd"
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit 0 -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName "claudeWrapper sync" -Action $action -Trigger $trigger -Settings $settings
Start-ScheduledTask -TaskName "claudeWrapper sync"
```

Check it: `Get-Content $env:USERPROFILE\.claudewrapper\sync.log -Tail 5` should show a "sent" line within a minute. Running the `Register-ScheduledTask` line twice says the task already exists; that's fine.

### Undo

```powershell
Unregister-ScheduledTask -TaskName "claudeWrapper sync" -Confirm:$false
Remove-Item $env:USERPROFILE\.claudewrapper\sync.json
npx wrangler secret delete SYNC_CLIENT_ID
```

Then in Zero Trust delete the Service Auth policy and revoke the `claudewrapper-pc-sync` token. The last list the PC sent stays on the dashboard until the next sync would replace it; it is only titles and folders.

## Other models (optional): GPT, Gemini, Llama and more in Chat

The Chat tab's model list can include non-Claude models through OpenRouter (plain chat, no tools or files). The key stays a Worker secret: the container only gets a placeholder, and the Worker adds the real key to requests for `openrouter.ai`, the one extra host the container may reach.

1. Create a key at openrouter.ai (Keys). Set a credit limit on the key there if you want a hard cap; spend also counts toward `CW_MONTHLY_BUDGET_USD`.
2. In PowerShell, in your claudeWrapper folder:

```powershell
npx wrangler secret put OPENROUTER_API_KEY
npx wrangler deploy
```

3. Open https://dash.claudecommandcenter.com/cw-config-check: `openRouterKeySet` should be `true`. The app picks the key up the next time its container starts (after it goes to sleep, or a deploy that restarts it).

Undo: `npx wrangler secret delete OPENROUTER_API_KEY`, then `npx wrangler deploy`.

## Everyday use

| Task | Command (PowerShell, in the claudeWrapper folder) |
|---|---|
| Update after a `git pull` | `npx wrangler deploy` |
| Watch live logs | `npx wrangler tail` |
| Change the monthly cap or sleep time | Edit `vars` in `wrangler.jsonc`, then `npx wrangler deploy` |
| Replace a key or token | `npx wrangler secret put ANTHROPIC_API_KEY` (or `GITHUB_TOKEN`) |
| Go back to the previous version | `npx wrangler rollback` |
| Take it all down | `npx wrangler delete`. Then, if you want, delete the R2 bucket in the dashboard. |

## If something goes wrong

- **"Access denied: the dashboard isn't configured yet"**: the message names the secret(s) the Worker doesn't have. Check with `npx wrangler secret list` (run from the folder with `wrangler.jsonc`). It must list all five: `ACCESS_AUD`, `ACCESS_TEAM_DOMAIN`, `ALLOWED_EMAIL`, `ANTHROPIC_API_KEY`, `GITHUB_TOKEN`. Run `npx wrangler secret put <NAME>` for any that's missing. When pasting into the hidden prompt, right-click to paste, then press Enter. Nothing shows on screen while you type or paste, which is normal. Secrets take effect within a few seconds, with no redeploy needed. To see what the live Worker actually has, sign in and open **https://dash.claudecommandcenter.com/cw-config-check**. It shows each secret name as true or false (never the values) and the Worker version. If it shows false while `secret list` shows the name, run `npx wrangler whoami`: you probably have two Cloudflare accounts, and the secret went to the other one.
- **"Access denied: this account isn't allowed"**: the email you signed in with isn't in `ALLOWED_EMAIL`. Run `npx wrangler secret put ALLOWED_EMAIL` again with every address, comma separated.
- **"The dashboard is starting…"**: the container is waking up. Reload after a few seconds.
- **Chat shows TLS or certificate errors calling Anthropic or GitHub**: the container didn't trust Cloudflare's network certificate. Run `npx wrangler tail` and look for `cloudflare-containers-ca.crt not found`, then tell Claude in the project thread.
- **"blocked by the dashboard's network policy"**: Claude tried to reach a site other than Anthropic or GitHub. That is blocked on purpose.
- **Spend cap reached**: raise `CW_MONTHLY_BUDGET_USD` in `wrangler.jsonc` and run `npx wrangler deploy`.
