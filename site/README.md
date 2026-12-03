# claudeWrapper rebuild page (Cloudflare Pages)

A static page that shows the rebuild prompt with a **Copy prompt** button. There's no build step: everything that gets published is in `public/`.

| File | Purpose |
|---|---|
| `public/index.html`, `app.js`, `style.css` | The page |
| `public/prompt.md` | The prompt itself. Edit this to change what the page shows. |
| `public/img/*.webp` | Screenshots from demo mode |
| `public/_headers` | Security headers (CSP and others) |
| `wrangler.toml` | Pages project name and output folder |

## Deploy from Windows (PowerShell)

Run these in the repo's `site` folder. You need Node.js 22+ and a Cloudflare account.

```powershell
cd <your claudeWrapper folder>\site
npx wrangler login                                   # opens the browser once to sign in to Cloudflare
npx wrangler pages project create claudewrapper-rebuild --production-branch main   # first time only
npx wrangler pages deploy                            # uploads ./public; prints the *.pages.dev URL
```

To preview locally first, run `npx wrangler pages dev`, then open the URL it prints.

To update the page, edit `public/prompt.md` (or any other file in `public/`) and run `npx wrangler pages deploy` again.

**Dashboard alternative:** In the Cloudflare dashboard, go to Workers & Pages → Create → Pages → Upload assets, and drag in the `public` folder. You can also connect the GitHub repo instead, with build command *(none)* and build output directory `site/public`.

## Rollback

In the dashboard, go to Pages → claudewrapper-rebuild → Deployments, find an earlier deployment, and choose **Rollback**. To take the page down, delete the Pages project.
