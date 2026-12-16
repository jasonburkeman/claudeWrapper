// claudeWrapper command center. Plain JS, no build step.
// All dynamic text goes through textContent (via h()) so model output can't inject HTML.

const TIERS = ["Haiku", "Sonnet", "Opus", "Fable"];
const S = { state: null, projectId: null, sessionId: null, session: null, view: initialView(), feed: [], chatSessions: {}, preview: null, cc: {}, found: null, account: null, pickerFocus: 0 };
const LAST_KEY = "cw.lastProjectId";
// Always open at the top of the page; the browser would otherwise restore the old scroll position on reload.
if ("scrollRestoration" in history) history.scrollRestoration = "manual";
window.scrollTo(0, 0);
// Put the page back at the top. Run again after the next frames, because the chat and the
// Claude Code sessions list can finish laying out a moment later and move the page.
function pageTop() {
  window.scrollTo(0, 0);
  requestAnimationFrame(() => { window.scrollTo(0, 0); requestAnimationFrame(() => window.scrollTo(0, 0)); });
}
// Home screen: open on Chat unless the dashboard was in use in the last 30 minutes (then reopen that tab).
function initialView() {
  try {
    const v = localStorage.getItem("cw.view");
    const at = Number(localStorage.getItem("cw.viewAt") || 0);
    return v && v !== "today" && Date.now() - at < 30 * 60_000 ? v : "chat";
  } catch { return "chat"; }
}
function touchView() { try { localStorage.setItem("cw.viewAt", String(Date.now())); } catch { /* ignore */ } }
function storedProject() { try { return localStorage.getItem(LAST_KEY); } catch { return null; } }
const ago = (ms) => { const m = Math.round((Date.now() - ms) / 60000); return m < 60 ? `${m}m ago` : m < 1440 ? `${Math.round(m / 60)}h ago` : `${Math.round(m / 1440)}d ago`; };

// ---------- helpers ----------
function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === "class") el.className = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const kid of kids.flat()) if (kid !== null && kid !== undefined && kid !== false) el.append(kid instanceof Node ? kid : String(kid));
  return el;
}
const $ = (id) => document.getElementById(id);
const usd = (n) => "$" + (n ?? 0).toFixed(n >= 1 ? 2 : 4);
const pct = (n) => Math.round((n ?? 0) * 100) + "%";
const tierChip = (t) => h("span", { class: `tier t${t}` }, TIERS[t]);

// ---------- Which model is on, and when it switches ----------
// A switch note in the chat is a thin divider: "↑ Sonnet → Opus · high · Auto: security work". Hover for the full reason.
function switchMark(m, withProject) {
  const w = m.switch;
  const dir = w.to > w.from ? "up" : w.to < w.from ? "down" : "same";
  const who = w.by === "auto" ? `Auto: ${w.why}` : w.by === "check" ? `During the turn: ${w.why}` : w.why;
  return h("div", { class: `switch-mark ${dir}`, title: m.text, role: "note" },
    h("span", { class: "sm-body" },
      withProject ? projTag(m.projectId) : null,
      h("span", { class: "sm-arrow", "aria-hidden": "true" }, dir === "up" ? "↑" : dir === "down" ? "↓" : "•"),
      h("span", { class: `tier t${w.from} sm-from` }, TIERS[w.from]), h("span", { "aria-hidden": "true" }, "→"), tierChip(w.to),
      w.toEffort ? h("span", {}, w.toEffort) : null,
      h("span", { class: "sm-why" }, who)));
}
// The model path: one bar per message, colored by model, taller for more effort. A model change shows as a color change.
const EFF_H = { low: 35, medium: 50, high: 68, xhigh: 85, max: 100 };
function modelStrip(turns, o = {}) {
  const max = o.max ?? 60;
  const shown = turns.slice(-max);
  const first = turns.length - shown.length;
  const segs = shown.map((t, i) => {
    const ext = Boolean(t.externalModel);
    return h("span", {
      class: `seg ${ext ? "ext" : `t${t.tier}`}${t.switched ? " sw" : ""}`,
      style: `height:${EFF_H[t.effort] ?? 50}%`,
      title: `Message ${first + i + 1}: ${ext ? t.externalModel : TIERS[t.tier]} · ${t.effort}${t.switched ? (t.direction === "up" ? " ↑" : t.direction === "down" ? " ↓" : "") : ""}${t.why ? ` · ${t.why}` : ""}`,
    });
  });
  const label = `Model per message: ${shown.map((t) => t.externalModel ? "other" : TIERS[t.tier]).join(", ")}`;
  return h("span", { class: `mpath${o.mini ? " mini" : ""}`, role: "img", "aria-label": label }, ...segs);
}
/** The switches in a session, newest last: turn number, from, to, effort and a short why. */
function switchesOf(s) {
  const out = [];
  s.turns.forEach((t, i) => {
    const prev = s.turns[i - 1];
    if (!prev || t.externalModel || prev.externalModel || prev.tier === t.tier) return;
    out.push({ n: i + 1, from: prev.tier, to: t.tier, effort: t.effort, why: t.why || shortReason(t.reason) });
  });
  return out;
}
// Older turns (before short whys were recorded): tidy the router's reason a little.
const shortReason = (r) => String(r || "").replace(/^(up|down): /, "").replace(/ \(.*$/, "").slice(0, 80);
function renderModelPath(s) {
  const box = $("sv-path");
  if (!s.turns.length || s.external) { box.replaceChildren(); box.classList.add("hidden"); return; }
  box.classList.remove("hidden");
  const sw = switchesOf(s);
  const list = sw.length ? h("ol", { class: "sw-list small-text" }, ...sw.slice().reverse().slice(0, 8).map((x) => h("li", {},
    h("span", { class: "muted" }, `Message ${x.n}`), " ", x.to > x.from ? "↑" : "↓", " ", tierChip(x.from), " → ", tierChip(x.to), " ", h("span", { class: "muted" }, x.effort), " · ", x.why))) : null;
  const summary = h("span", { class: "small-text" }, h("strong", {}, "Now "), tierChip(s.router.tier), " ", s.router.effort,
    h("span", { class: "muted" }, sw.length ? ` · ${sw.length} switch${sw.length === 1 ? "" : "es"} in ${s.turns.length} messages` : ` · same model for all ${s.turns.length} message${s.turns.length === 1 ? "" : "s"}`));
  box.replaceChildren(list
    ? h("details", { class: "path-details" }, h("summary", {}, modelStrip(s.turns), summary), list, sw.length > 8 ? h("div", { class: "muted small-text" }, `and ${sw.length - 8} earlier`) : null)
    : h("div", { class: "path-row" }, modelStrip(s.turns), summary));
}
// Live indicator: when the chat's model or effort changes, its dropdown glows and shows ↑/↓ for a few seconds.
// The dropdown reads "Opus · auto" (model first) so a phone's narrow dropdown still shows the model.
function noteModelChange(cs) {
  S.seenModel ??= {};
  if (!cs || cs.external) return;
  const now = { tier: cs.router.tier, effort: cs.router.effort };
  const was = S.seenModel[cs.id];
  S.seenModel[cs.id] = now;
  if (!was || !cs.turns.length) return;
  const until = Date.now() + 4000;
  if (was.tier !== now.tier) S.flashModel = { id: cs.id, dir: now.tier > was.tier ? "up" : "down", until };
  if (was.effort !== now.effort) S.flashEffort = { id: cs.id, dir: EFFORTS.indexOf(now.effort) > EFFORTS.indexOf(was.effort) ? "up" : "down", until };
}
const flashOf = (f, cs) => (f && cs && f.id === cs.id && f.until > Date.now() ? f.dir : null);
function applyFlash(sel, f, cs) {
  const dir = flashOf(f, cs);
  sel.classList.toggle("flash-up", dir === "up");
  sel.classList.toggle("flash-down", dir === "down");
  if (dir) { clearTimeout(sel._flashT); sel._flashT = setTimeout(() => { if (S.view === "chat") renderChatView(); }, f.until - Date.now() + 50); }
}
const num = (n) => (n ?? 0).toLocaleString();

async function api(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: { "content-type": "application/json", "x-cw-token": window.CW.token },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) staleTokenReload();
  if (!res.ok) throw new Error(data.error || res.statusText);
  return data;
}
// The server restarted and this page holds an old token: reload once to pick up the new one.
// At most once a minute, so a real auth problem shows its error instead of looping.
function staleTokenReload() {
  const last = Number(sessionStorage.getItem("cwTokenReload") || 0);
  if (Date.now() - last < 60_000) return;
  sessionStorage.setItem("cwTokenReload", String(Date.now()));
  location.reload();
}
function toast(msg, ms = 4000) {
  const t = $("toast");
  t.textContent = msg;
  t.classList.remove("hidden");
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => t.classList.add("hidden"), ms);
}
async function guard(fn) {
  try { await fn(); } catch (e) { toast(e.message); }
}

// ---------- data ----------
async function refresh() {
  const before = S.state;
  S.state = await api("GET", "/api/state");
  desktopNotices(before, S.state);
  if (!S.projectId || !S.state.projects.some((p) => p.id === S.projectId)) {
    const remembered = [S.state.ui?.lastProjectId, storedProject()].find((id) => id && S.state.projects.some((p) => p.id === id));
    S.projectId = remembered ?? S.state.projects[0]?.id ?? null;
  }
  if (S.sessionId) S.session = await api("GET", `/api/sessions/${S.sessionId}`).catch(() => null);
  if (S.view === "chat" || S.view === "connectors") await loadFeed();
  render();
}

function lastCacheHit(s) {
  const t = s.turns[s.turns.length - 1];
  return t ? t.cacheHit : null;
}
function sessionCacheHit(s) {
  let read = 0, all = 0;
  for (const t of s.turns) { read += t.tokens.cacheRead; all += t.tokens.input + t.tokens.cacheRead + t.tokens.cacheWrite; }
  return all ? read / all : null;
}

// ---------- render ----------
function render() {
  const st = S.state;
  if (!st) return;
  const mb = $("mode-badge");
  mb.textContent = st.mode === "demo" ? "Demo" : st.mode === "hosted" ? "Hosted" : "Live";
  mb.title = st.mode === "demo" ? "Simulated Claude: no API calls, no cost" : st.mode === "hosted" ? "Runs in the cloud on copies of your GitHub repos. Real API calls" : "Runs on this computer. Real API calls";
  mb.className = `pill ${st.mode === "hosted" ? "live" : st.mode}`;
  // The hosted explainer lives in Settings › Hosted dashboard, not as a banner over every tab.
  const hn = $("hosted-note");
  $("hosted-box").classList.toggle("hidden", st.mode !== "hosted");
  if (st.mode === "hosted" && st.hosted) {
    hn.textContent = `Hosted dashboard: Claude works on copies of your GitHub repos, cloned from Settings › GitHub, GitLab & repos. After every answer its changes are pushed to a cw/… branch on GitHub; review and merge them there. Chats, sessions and costs are saved privately in your Cloudflare account. This month: ${usd(st.hosted.monthSpend)} of the ${usd(st.hosted.monthlyBudgetUSD)} cap.`;
  }
  // Hosted: who is signed in, and a Sign out link (Cloudflare Access logout). Signing in is Access's own page.
  $("account").classList.toggle("hidden", st.mode !== "hosted");
  // Hosted runs in the cloud and can't see the user's computer: hide the controls that scan or add
  // local folders. Repos come in from Settings > Clone & add instead.
  for (const id of ["picker-new", "picker-roots", "picker-claudeai", "picker-details", "picker-rescan"]) $(id).classList.toggle("hidden", st.mode === "hosted");
  if (st.mode === "hosted") {
    $("account-email").textContent = st.hosted?.user ?? "";
    $("account-email").title = st.hosted?.user ? `Signed in as ${st.hosted.user}` : "";
  }
  $("total-spend").textContent = `${usd(st.spend.total)} spent`;
  renderWorkStatus();
  document.querySelectorAll(".tab").forEach((b) => b.classList.toggle("active", b.dataset.view === S.view));
  $("view-sessions").classList.toggle("hidden", S.view !== "sessions");
  $("view-chat").classList.toggle("hidden", S.view !== "chat");
  document.body.classList.toggle("in-chat", S.view === "chat");
  for (const v of ["chat", "sessions", "costs", "connectors"]) document.body.classList.toggle(`view-${v}`, S.view === v);
  $("view-costs").classList.toggle("hidden", S.view !== "costs");
  $("view-connectors").classList.toggle("hidden", S.view !== "connectors");
  renderProjects();
  renderPolicy();
  if (S.view === "chat") renderChatView();
  else if (S.view === "sessions") { renderSessions(); renderSession(); }
  else if (S.view === "costs") renderCosts();
  else if (S.view === "connectors") renderSettings();
}

// ---------- settings: section list on the left, the picked section on the right ----------
const SEC_KEY = "cw.settingsSec";
const SECTIONS = ["model", "project", "billing", "appearance", "github", "check"];
function settingsSec() {
  let v = null;
  try { v = localStorage.getItem(SEC_KEY); } catch { /* ignore */ }
  return SECTIONS.includes(v) ? v : "model";
}
function openSettings(sec) {
  try { localStorage.setItem(SEC_KEY, sec); } catch { /* ignore */ }
  if (S.view === "connectors") render(); else setView("connectors");
}
function renderSettings() {
  const sec = settingsSec();
  document.querySelectorAll("#settings-nav .sn-item").forEach((b) => {
    const on = b.dataset.sec === sec;
    b.classList.toggle("active", on);
    if (on) b.setAttribute("aria-current", "page"); else b.removeAttribute("aria-current");
  });
  document.querySelectorAll("#view-connectors .set-pane").forEach((el) => el.classList.toggle("hidden", el.dataset.pane !== sec));
  const p = S.state.projects.find((x) => x.id === S.projectId) ?? null;
  $("sn-project").textContent = p ? p.name : "no project";
  renderModelSettings(p, p ? chatSessionOf(p.id) : null);
  loadExt();
  if (sec === "github" && !S.connShown) { S.connShown = true; renderConnectors(); }
}
document.querySelectorAll("#settings-nav .sn-item").forEach((b) => { b.onclick = () => openSettings(b.dataset.sec); });
document.querySelectorAll("#view-connectors [data-goto]").forEach((a) => { a.onclick = (e) => { e.preventDefault(); openSettings(a.dataset.goto); }; });

// ---------- connectors ----------
// Built once per visit to the tab (not on every live update), so typing isn't interrupted.
async function renderConnectors() {
  const root = $("connectors");
  root.replaceChildren(h("p", { class: "muted" }, "Loading…"));
  let c;
  try { c = await api("GET", "/api/connectors"); } catch (e) { root.replaceChildren(h("p", {}, e.message)); return; }
  const gh = c.github;
  const card = h("section", { class: "card conn" });
  const head = h("div", { class: "row-head" },
    h("div", {}, h("h3", {}, "GitHub"), h("div", { class: "muted small-text" }, c.hosted
      ? "Lists your repos and clones one into the dashboard's workspace. Claude's changes are pushed to cw/… branches; you merge them on GitHub."
      : "Read-only: lists your repos and clones one to this computer. No pushes, no pull requests.")),
    h("span", { class: `pill ${gh.connected ? "live" : ""}` }, c.hosted ? "Token set in Cloudflare" : gh.connected ? `Connected as ${gh.login}` : "Not connected"));
  card.append(head);

  if (gh.connected && c.hosted) {
    card.append(h("div", { class: "muted small-text" }, "To change the token, run  npx wrangler secret put GITHUB_TOKEN  and deploy again."));
  }
  if (gh.connected) {
    if (!c.hosted) card.append(h("div", { class: "conn-row" },
      h("span", { class: "muted small-text" }, "Token "), h("code", {}, gh.tokenHint), h("span", { class: "muted small-text" }, ` · saved ${ago(Date.parse(gh.savedAt))}`),
      h("button", { class: "btn small danger", onclick: () => guard(async () => { await api("DELETE", "/api/connectors/github"); toast("GitHub token removed from this computer"); renderConnectors(); }) }, "Remove")));
    const search = h("input", { type: "search", placeholder: "Search your repos" });
    const list = h("ul", { class: "repo-list" }, h("li", { class: "muted" }, "Loading repos…"));
    card.append(h("h4", {}, "Your repos"), search, list);
    let repos = [];
    const draw = () => {
      const q = search.value.trim().toLowerCase();
      const shown = repos.filter((r) => !q || r.fullName.toLowerCase().includes(q) || (r.description || "").toLowerCase().includes(q));
      list.replaceChildren(...shown.slice(0, 200).map((r) => h("li", {},
        h("div", { class: "ip" },
          h("div", {}, h("strong", {}, r.fullName), " ", r.private ? h("span", { class: "tag" }, "private") : ""),
          r.description ? h("div", { class: "muted small-text" }, r.description) : "",
          h("div", { class: "muted small-text" }, `${r.defaultBranch} · updated ${ago(Date.parse(r.updatedAt))}`)),
        h("button", { class: "btn small primary", onclick: () => cloneDialog(r.fullName, c.defaultCloneDir) }, "Clone & add"))));
      if (!shown.length) list.append(h("li", { class: "muted" }, repos.length ? "No match" : "No repos visible to this token"));
    };
    search.addEventListener("input", draw);
    api("GET", "/api/connectors/github/repos").then((r) => { repos = r.repos; draw(); })
      .catch((e) => list.replaceChildren(h("li", { class: "muted" }, e.message)));
  } else {
    const tokenInput = h("input", { type: "password", autocomplete: "off", spellcheck: "false", placeholder: "github_pat_… or ghp_…" });
    card.append(
      h("ol", { class: "small-text steps" },
        h("li", {}, "Open ", h("a", { href: "https://github.com/settings/personal-access-tokens/new", target: "_blank", rel: "noopener" }, "GitHub › New fine-grained token"), "."),
        h("li", {}, "Repository access: All repositories (or pick some)."),
        h("li", {}, "Permissions › Repository › Contents: Read-only. Metadata: Read-only is added for you."),
        h("li", {}, "Generate, copy the token, and paste it here.")),
      h("div", { class: "fb-row" }, tokenInput,
        h("button", { class: "btn primary", onclick: () => guard(async () => {
          const v = tokenInput.value;
          tokenInput.value = "";
          await api("POST", "/api/connectors/github", { token: v });
          toast("GitHub connected");
          renderConnectors();
        }) }, "Connect")),
      h("p", { class: "muted small-text" }, "The token is saved only on this computer (.claudewrapper\\secrets.json in your user folder), never shown again in full, and never written into a repo's settings."));
  }

  const urlInput = h("input", { type: "text", placeholder: c.gitlab ? "https://github.com/owner/repo, https://gitlab.com/group/project, or owner/repo" : "https://github.com/owner/repo or owner/repo" });
  const pub = h("section", { class: "card conn" },
    h("h3", {}, "Clone a repo by URL"),
    h("p", { class: "muted small-text" }, c.gitlab ? "GitHub or GitLab address. Public repos need no token; private ones use the connected account. owner/repo on its own means GitHub." : "No token needed for public repos."),
    h("div", { class: "fb-row" }, urlInput, h("button", { class: "btn", onclick: () => { if (urlInput.value.trim()) cloneDialog(urlInput.value.trim(), c.defaultCloneDir); } }, "Clone & add")));
  root.replaceChildren(...[card, c.gitlab ? gitlabCard(c) : null, pub].filter(Boolean));
}

// GitLab (PC only): gitlab.com or a self-managed server. Same rules as GitHub: the token stays on this
// computer and only a masked hint comes back.
function gitlabCard(c) {
  const gl = c.gitlab;
  const card = h("section", { class: "card conn" },
    h("div", { class: "row-head" },
      h("div", {}, h("h3", {}, "GitLab"), h("div", { class: "muted small-text" }, "Read-only: lists the projects you're a member of and clones one to this computer. No pushes, no merge requests.")),
      h("span", { class: `pill ${gl.connected ? "live" : ""}` }, gl.connected ? `Connected as ${gl.login}` : "Not connected")));
  if (gl.connected) {
    card.append(h("div", { class: "conn-row" },
      h("span", { class: "muted small-text" }, `${gl.baseUrl} · token `), h("code", {}, gl.tokenHint), h("span", { class: "muted small-text" }, ` · saved ${ago(Date.parse(gl.savedAt))}`),
      h("button", { class: "btn small danger", onclick: () => guard(async () => { await api("DELETE", "/api/connectors/gitlab"); S.account = null; toast("GitLab token removed from this computer"); renderConnectors(); }) }, "Remove")));
    const search = h("input", { type: "search", placeholder: "Search your GitLab projects" });
    const list = h("ul", { class: "repo-list" }, h("li", { class: "muted" }, "Loading projects…"));
    card.append(h("h4", {}, "Your projects"), search, list);
    let repos = [];
    const draw = () => {
      const q = search.value.trim().toLowerCase();
      const shown = repos.filter((r) => !q || r.fullName.toLowerCase().includes(q) || (r.description || "").toLowerCase().includes(q));
      list.replaceChildren(...shown.slice(0, 200).map((r) => h("li", {},
        h("div", { class: "ip" },
          h("div", {}, h("strong", {}, r.fullName), " ", r.private ? h("span", { class: "tag" }, "private") : ""),
          r.description ? h("div", { class: "muted small-text" }, r.description) : "",
          h("div", { class: "muted small-text" }, `${r.defaultBranch} · active ${ago(Date.parse(r.updatedAt))}`)),
        h("button", { class: "btn small primary", onclick: () => cloneDialog(r.fullName, c.defaultCloneDir, "gitlab") }, "Clone & add"))));
      if (!shown.length) list.append(h("li", { class: "muted" }, repos.length ? "No match" : "No projects visible to this token"));
    };
    search.addEventListener("input", draw);
    api("GET", "/api/connectors/gitlab/repos").then((r) => { repos = r.repos; draw(); })
      .catch((e) => list.replaceChildren(h("li", { class: "muted" }, e.message)));
    return card;
  }
  const baseInput = h("input", { type: "text", spellcheck: "false", value: "https://gitlab.com", placeholder: "https://gitlab.com or https://gitlab.yourcompany.com" });
  const tokenInput = h("input", { type: "password", autocomplete: "off", spellcheck: "false", placeholder: "glpat-…" });
  const tokenLink = h("a", { target: "_blank", rel: "noopener" }, "GitLab › Personal access tokens");
  const syncLink = () => { const b = baseInput.value.trim().replace(/\/+$/, "") || "https://gitlab.com"; tokenLink.href = /^https:\/\//i.test(b) ? `${b}/-/user_settings/personal_access_tokens?name=claudeWrapper&scopes=read_api,read_repository` : "https://gitlab.com/-/user_settings/personal_access_tokens?name=claudeWrapper&scopes=read_api,read_repository"; };
  baseInput.addEventListener("input", syncLink);
  syncLink();
  card.append(
    h("label", {}, "GitLab address", baseInput),
    h("ol", { class: "small-text steps" },
      h("li", {}, "Open ", tokenLink, " (for a company server, set the address above first)."),
      h("li", {}, "Scopes: read_api and read_repository. Nothing else."),
      h("li", {}, "Pick an expiry date, create it, copy the token, and paste it here.")),
    h("div", { class: "fb-row" }, tokenInput,
      h("button", { class: "btn primary", onclick: () => guard(async () => {
        const v = tokenInput.value;
        tokenInput.value = "";
        await api("POST", "/api/connectors/gitlab", { token: v, baseUrl: baseInput.value.trim() });
        S.account = null;
        toast("GitLab connected");
        renderConnectors();
      }) }, "Connect")),
    h("p", { class: "muted small-text" }, "The token is saved only on this computer, next to the GitHub one, and is sent only to the GitLab address above. A server with a self-signed or company certificate needs that certificate installed; the error will say how."));
  return card;
}

function cloneDialog(repo, defaultDir, provider) {
  const d = $("dlg");
  $("dlg-title").textContent = "Clone and add as a project";
  const repoName = repo.split("/-/")[0].split(/[?#]/)[0].replace(/\/+$/, "").replace(/\.git$/, "").split("/").pop();
  const parent = h("input", { type: "text", value: defaultDir });
  const folder = h("input", { type: "text", value: repoName });
  const { browser, browseBtn } = folderBrowser(() => parent.value.trim(), (p) => { parent.value = p; });
  $("dlg-body").replaceChildren(
    h("p", {}, h("strong", {}, repo), provider === "gitlab" ? h("span", { class: "tag" }, " GitLab") : ""),
    h("label", {}, "Clone into this folder", h("div", { class: "fb-row" }, parent, browseBtn)),
    browser,
    h("label", {}, "New folder name (must not exist yet)", folder),
    h("p", { class: "muted small-text" }, "An existing folder is never overwritten."),
  );
  d.onclose = () => {
    if (d.returnValue !== "ok") return;
    guard(async () => {
      toast("Cloning…");
      const r = await api("POST", "/api/clone", { repo, provider, parentDir: parent.value.trim(), folderName: folder.value.trim() });
      await refresh();
      S.account = null; // it's a project now; re-list without it
      chooseProject(r.project.id);
      S.view = "sessions";
      render();
      toast(`Cloned to ${r.clonedTo} and added ${r.project.name}`);
    });
  };
  d.showModal();
}

// ---------- project picker ----------
function chooseProject(id) {
  if (S.projectId !== id) { S.sessionId = null; S.session = null; S.preview = null; }
  S.projectId = id;
  try { localStorage.setItem(LAST_KEY, id); } catch { /* private window: server copy still works */ }
  api("POST", "/api/ui", { lastProjectId: id }).catch(() => undefined);
  closePicker();
  render();
  if (S.view === "chat") $("cv-msg").focus({ preventScroll: true });
}

async function loadFound(force) {
  if (S.found && !force) return;
  S.found = { loading: true, projects: [] };
  renderPickerList();
  try {
    const r = await api("GET", "/api/discover");
    S.found = { loading: false, projects: r.projects, error: r.error, report: r.report };
  } catch (e) {
    S.found = { loading: false, projects: [], error: e.message };
  }
  renderPickerList();
}

// GitHub repos that aren't projects yet. claude.ai has no API for a personal login's projects or
// cloud sessions, so the cloud work done with your Claude login shows up here, through GitHub.
async function loadAccount(force) {
  if (window.CW.mode === "hosted") return;
  if (S.account && !force) return;
  S.account = { loading: true, repos: [] };
  renderPickerList();
  try {
    const r = await api("GET", `/api/account-repos${force ? "?refresh=1" : ""}`);
    S.account = { loading: false, ...r };
  } catch (e) {
    S.account = { loading: false, connected: true, repos: [], error: e.message };
  }
  renderPickerList();
}

function pickerItems() {
  const q = $("picker-search").value.trim().toLowerCase();
  const match = (name, path) => !q || name.toLowerCase().includes(q) || (path || "").toLowerCase().includes(q);
  const added = S.state.projects.filter((p) => match(p.name, p.path)).map((p) => ({ kind: "added", id: p.id, name: p.name, path: p.path, copy: p.origin?.kind === "claude.ai", sessions: S.state.sessions.filter((s) => s.projectId === p.id).length }));
  const notAdded = (S.found?.projects ?? []).filter((f) => !f.projectId && match(f.name, f.path)).map((f) => ({ kind: "found", name: f.name, path: f.path, sessions: f.sessionCount, last: f.lastModified, exists: f.exists !== false, sources: f.sources ?? [] }));
  // A repo whose name matches a folder already listed is probably cloned there: list it last.
  const base = (p) => (p || "").split(/[\\/]/).filter(Boolean).pop()?.toLowerCase() ?? "";
  const local = new Set([...S.state.projects.map((p) => base(p.path)), ...(S.found?.projects ?? []).map((f) => base(f.path))]);
  const repos = (S.account?.repos ?? []).filter((r) => match(r.fullName, r.description || ""))
    .map((r) => ({ kind: "repo", name: r.fullName, path: r.description || "GitHub repo", fullName: r.fullName, claude: r.claudeBranches, updatedAt: r.updatedAt, local: local.has(r.fullName.split("/")[1].toLowerCase()) }));
  // With no search, keep the list short: repos with Claude cloud work, then the most recent others.
  const rank = (r) => (r.local ? 2 : r.claude ? 0 : 1);
  const shown = q ? repos.slice(0, 30) : [...repos].sort((a, b) => rank(a) - rank(b)).slice(0, 8);
  const gl = (S.account?.gitlab?.repos ?? []).filter((r) => match(r.fullName, r.description || ""))
    .map((r) => ({ kind: "repo", provider: "gitlab", name: r.fullName, path: r.description || "GitLab project", fullName: r.fullName, claude: null, updatedAt: r.updatedAt, local: local.has(r.fullName.split("/").pop().toLowerCase()) }))
    .sort((a, b) => Number(a.local) - Number(b.local));
  const glShown = q ? gl.slice(0, 30) : gl.slice(0, 8);
  return { added, notAdded, repos: shown, reposTotal: repos.length, glRepos: glShown, glTotal: gl.length };
}

function renderPickerList() {
  if ($("picker-panel").classList.contains("hidden")) return;
  const { added, notAdded, repos, reposTotal, glRepos, glTotal } = pickerItems();
  const all = [...added, ...notAdded, ...repos, ...glRepos];
  S.pickerFocus = Math.min(S.pickerFocus, Math.max(all.length - 1, 0));
  const ul = $("picker-list");
  ul.replaceChildren();
  let i = 0;
  const opt = (it) => {
    const idx = i++;
    return h("li", {
      class: `opt ${idx === S.pickerFocus ? "focus" : ""} ${it.id === S.projectId ? "current" : ""}`, role: "option",
      onmouseenter: () => { S.pickerFocus = idx; },
      onclick: () => pick(it),
    },
      h("div", { class: "p-main" }, h("div", {}, it.name), h("div", { class: "p-path" }, it.path || "no folder")),
      it.kind === "added"
        ? h("span", { class: "tag", title: it.copy ? "A local copy of a claude.ai project. Changes stay here." : "" }, `${it.copy ? "claude.ai copy · " : ""}${it.sessions} session${it.sessions === 1 ? "" : "s"}`)
        : it.kind === "repo"
          ? h("span", { class: `tag ${it.claude && !it.local ? "new" : ""}` }, it.local ? "clone · same name as a folder above" : it.provider === "gitlab" ? `clone · active ${ago(Date.parse(it.updatedAt))}` : it.claude ? `clone · ${it.claude} Claude cloud branch${it.claude === 1 ? "" : "es"}` : `clone · pushed ${ago(Date.parse(it.updatedAt))}`)
          : h("span", { class: `tag ${it.exists ? "new" : "gone"}` }, foundTag(it)),
    );
  };
  ul.append(h("li", { class: "group" }, "Your projects"));
  if (added.length) added.forEach((it) => ul.append(opt(it)));
  else ul.append(h("li", { class: "group" }, $("picker-search").value ? "No match" : "None added yet"));
  if (window.CW.mode === "hosted") {
    ul.append(h("li", { class: "muted small-text empty-help" }, "This online dashboard can't see the folders on your computer. To add a project, clone its GitHub repo."));
    ul.append(h("li", { class: "group" }, h("button", { class: "btn small primary", onclick: () => { closePicker(); openSettings("github"); } }, "Add a repo from Settings")));
    return;
  }
  const addable = notAdded.filter((it) => it.exists || window.CW.mode === "demo");
  ul.append(h("li", { class: "group group-row" }, h("span", {}, "Found on this computer"),
    addable.length > 1 ? h("button", { class: "btn small", onclick: () => addAll(addable) }, `Add all ${addable.length}`) : ""));
  if (S.found?.loading) ul.append(h("li", { class: "group" }, "Scanning…"));
  else if (S.found?.error) ul.append(h("li", { class: "group" }, `Couldn't scan: ${S.found.error}`));
  else if (notAdded.length) notAdded.forEach((it) => ul.append(opt(it)));
  else ul.append(h("li", { class: "group" }, "Nothing else found"));
  const rep = S.found?.report;
  if (rep && !S.found.loading) ul.append(h("li", { class: "group" }, `${rep.foldersFound} folder${rep.foldersFound === 1 ? "" : "s"} and ${rep.sessionsFound} session${rep.sessionsFound === 1 ? "" : "s"} found · see Scan details`));
  ul.append(h("li", { class: "group" }, "From your GitHub (incl. Claude Code on the web)"));
  if (!S.account || S.account.loading) ul.append(h("li", { class: "group" }, "Loading repos…"));
  else if (S.account.error) ul.append(h("li", { class: "group" }, `Couldn't list repos: ${S.account.error}`));
  else if (!S.account.connected) ul.append(h("li", { class: "group" }, h("button", { class: "btn small", onclick: () => { closePicker(); openSettings("github"); } }, "Connect GitHub to list your repos")));
  else if (repos.length) {
    repos.forEach((it) => ul.append(opt(it)));
    if (reposTotal > repos.length) ul.append(h("li", { class: "group" }, `${reposTotal - repos.length} more · type to search`));
  } else ul.append(h("li", { class: "group" }, $("picker-search").value ? "No match" : "All your repos are already projects"));
  // GitLab only shows once connected, so people who don't use it never see an empty section.
  const glA = S.account?.gitlab;
  if (glA?.connected) {
    ul.append(h("li", { class: "group" }, `From your GitLab${glA.baseUrl && !/^https:\/\/gitlab\.com$/i.test(glA.baseUrl) ? ` (${glA.baseUrl.replace(/^https:\/\//, "")})` : ""}`));
    if (glA.error) ul.append(h("li", { class: "group" }, `Couldn't list projects: ${glA.error}`));
    else if (glRepos.length) {
      glRepos.forEach((it) => ul.append(opt(it)));
      if (glTotal > glRepos.length) ul.append(h("li", { class: "group" }, `${glTotal - glRepos.length} more · type to search`));
    } else ul.append(h("li", { class: "group" }, $("picker-search").value ? "No match" : "All your GitLab projects are already projects here"));
  }
}

function foundTag(it) {
  if (!it.exists) return "folder missing";
  if (!it.sessions) return it.sources.includes("root") ? "not added · in projects folder" : "not added · no saved sessions";
  return `not added · ${it.sessions} Claude Code session${it.sessions === 1 ? "" : "s"}`;
}

function addAll(items) {
  guard(async () => {
    let n = 0;
    const failed = [];
    for (const it of items) {
      try { await api("POST", "/api/import", { path: it.path, name: it.name }); n++; } catch (e) { failed.push(`${it.name}: ${e.message}`); }
    }
    S.found = null;
    await refresh();
    await loadFound(true);
    toast(`Added ${n} project${n === 1 ? "" : "s"}${failed.length ? `; ${failed.length} failed (${failed[0]})` : ""}`);
  });
}

function pick(it) {
  if (it.kind === "repo") { closePicker(); return cloneDialog(it.fullName, S.account?.defaultCloneDir || "", it.provider); }
  guard(async () => {
    if (it.kind === "added") return chooseProject(it.id);
    if (it.exists === false && window.CW.mode !== "demo") throw new Error(`${it.path} no longer exists on this computer, so it can't be added.`);
    const r = await api("POST", "/api/import", { path: it.path, name: it.name });
    const f = S.found?.projects.find((x) => x.path === it.path);
    if (f) f.projectId = r.project.id;
    await refresh();
    chooseProject(r.project.id);
    toast(`Added ${r.project.name}`);
  });
}

function openPicker() {
  $("picker-panel").classList.remove("hidden");
  $("picker-btn").setAttribute("aria-expanded", "true");
  $("picker-search").value = "";
  S.pickerFocus = 0;
  renderPickerList();
  $("picker-search").focus();
  loadFound(false);
  loadAccount(false);
}
function closePicker() {
  $("picker-panel").classList.add("hidden");
  $("picker-btn").setAttribute("aria-expanded", "false");
}

$("picker-btn").onclick = (e) => { e.stopPropagation(); $("picker-panel").classList.contains("hidden") ? openPicker() : closePicker(); };
$("picker-panel").onclick = (e) => e.stopPropagation();
document.addEventListener("click", closePicker);
$("picker-search").addEventListener("input", () => { S.pickerFocus = 0; renderPickerList(); });
$("picker-search").addEventListener("keydown", (e) => {
  const { added, notAdded, repos } = pickerItems();
  const all = [...added, ...notAdded, ...repos];
  if (e.key === "ArrowDown") { e.preventDefault(); S.pickerFocus = Math.min(S.pickerFocus + 1, all.length - 1); renderPickerList(); }
  else if (e.key === "ArrowUp") { e.preventDefault(); S.pickerFocus = Math.max(S.pickerFocus - 1, 0); renderPickerList(); }
  else if (e.key === "Enter") { e.preventDefault(); if (all[S.pickerFocus]) pick(all[S.pickerFocus]); }
  else if (e.key === "Escape") { closePicker(); $("picker-btn").focus(); }
});
$("picker-rescan").onclick = () => { loadFound(true); loadAccount(true); };
$("picker-details").onclick = () => guard(async () => {
  closePicker();
  if (!S.found?.report) await loadFound(true);
  showScanDetails(S.found?.report, S.found?.error);
});

function showScanDetails(rep, error) {
  const d = $("dlg");
  $("dlg-title").textContent = "Scan details";
  $("dlg-ok").classList.add("hidden");
  d.onclose = () => $("dlg-ok").classList.remove("hidden");
  const body = [];
  if (error) body.push(h("p", {}, `The scan failed: ${error}`));
  if (!rep) {
    body.push(h("p", { class: "muted" }, "No scan details available."));
  } else {
    const kv = (k, v) => h("tr", {}, h("th", {}, k), h("td", {}, String(v)));
    body.push(h("table", { class: "scan" }, h("tbody", {},
      kv("Folders found", rep.foldersFound),
      kv("Sessions found", rep.sessionsFound),
      kv("Folders known only from .claude.json (session history cleaned up)", rep.foldersOnlyInConfig),
      kv("Folders that no longer exist on disk", rep.foldersMissingOnDisk),
      kv("Scan time", `${rep.durationMs} ms`),
    )));
    body.push(h("h4", {}, "Session folders scanned"));
    body.push(h("ul", { class: "scan-list" }, ...rep.configDirs.map((c) => h("li", {},
      h("code", {}, c.path), " ", c.exists ? h("span", { class: "muted" }, `${c.projectDirs} project folders, ${c.sessionFiles} session files`) : h("span", { class: "muted" }, "not present")))));
    body.push(h("h4", {}, "Claude Code settings files read"));
    body.push(h("ul", { class: "scan-list" }, ...rep.globalConfigs.map((c) => h("li", {},
      h("code", {}, c.path), " ", h("span", { class: "muted" }, !c.exists ? "not present" : c.error ? `couldn't read: ${c.error}` : `${c.folders} folders`)))));
    body.push(h("h4", {}, "Projects folders"));
    body.push((rep.projectRoots ?? []).length
      ? h("ul", { class: "scan-list" }, ...rep.projectRoots.map((r) => h("li", {}, h("code", {}, r.path), " ", h("span", { class: "muted" }, r.error ? r.error : `${r.subfolders} subfolders, ${r.addedByRoot} not otherwise found`))))
      : h("p", { class: "muted" }, "None set. Use \"Projects folders…\" to list every folder inside e.g. Documents\\projects."));
    body.push(h("h4", {}, "Skipped"));
    body.push(rep.skipped.length
      ? h("ul", { class: "scan-list" }, ...rep.skipped.map((x) => h("li", {}, `${x.count} × ${x.reason}`, x.examples.length ? h("div", { class: "muted small-text" }, `e.g. ${x.examples.join(", ")}`) : "")))
      : h("p", { class: "muted" }, "Nothing skipped."));
    if (rep.listSessionsError) body.push(h("p", { class: "muted" }, `Session titles unavailable: ${rep.listSessionsError}`));
  }
  body.push(h("p", { class: "muted small-text" }, "Only Claude Code on this computer can be scanned. Projects and chats on claude.ai, and Claude Code on the web, are stored in your Claude account, not on this computer. Add those folders with + Add a folder…"));
  $("dlg-body").replaceChildren(...body);
  d.showModal();
}

$("picker-roots").onclick = () => { closePicker(); rootsDialog(); };
$("picker-new").onclick = () => { closePicker(); newProject(); };
$("picker-claudeai").onclick = () => { closePicker(); claudeAiImportDialog(); };

// ---------- claude.ai import (src/claudeai.ts) ----------
// One-way: reads the zip from claude.ai > Settings > Privacy > Export data and makes new local folders.
function claudeAiImportDialog() {
  const d = $("dlg");
  $("dlg-title").textContent = "Import from claude.ai";
  $("dlg-ok").classList.add("hidden");
  d.onclose = () => { $("dlg-ok").classList.remove("hidden"); };
  const fileIn = h("input", { type: "file", accept: ".zip,application/zip" });
  const status = h("div", { class: "muted small-text" });
  const pickBox = h("div", {});
  const intro = [
    h("p", { class: "small-text" }, "1. On claude.ai open Settings > Privacy > Export data. You get an email with a download link; download the zip."),
    h("p", { class: "small-text" }, "2. Choose that zip here, pick the projects you want, and import."),
    h("p", { class: "muted small-text" }, "This makes a copy. Each project becomes a new folder: its instructions go in CLAUDE.md (Claude Code reads that file on its own) and its files in knowledge/. Nothing you do here changes your projects on claude.ai. To take changes back, use Settings > Project > Export for claude.ai and upload by hand."),
  ];
  fileIn.onchange = () => guard(async () => {
    const f = fileIn.files?.[0];
    if (!f) return;
    pickBox.replaceChildren();
    status.textContent = `Reading ${f.name} (${(f.size / 1024 / 1024).toFixed(1)} MB)…`;
    const res = await fetch("/api/claudeai/upload", { method: "POST", headers: { "x-cw-token": window.CW.token, "content-type": "application/zip" }, body: f });
    const r = await res.json().catch(() => ({}));
    if (!res.ok) { status.textContent = r.error || res.statusText; return; }
    status.textContent = "";
    renderClaudeAiPick(pickBox, r);
  });
  $("dlg-body").replaceChildren(...intro, h("label", {}, "Export zip ", fileIn), status, pickBox);
  d.showModal();
}

async function downloadClaudeAiExport(p) {
  const res = await fetch(`/api/projects/${p.id}/claudeai-export`, { headers: { "x-cw-token": window.CW.token } });
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || res.statusText);
  const url = URL.createObjectURL(await res.blob());
  const a = h("a", { href: url, download: `${p.name.replace(/[\\/:*?"<>|]+/g, " ").trim() || "project"} for claude.ai.zip` });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
  toast("Saved. Open README.txt in the zip for the steps.");
}

function renderClaudeAiPick(box, r) {
  const s = r.summary;
  const kb = (n) => n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`;
  const checks = s.projects.map((p) => {
    const cb = h("input", { type: "checkbox", checked: true, style: "width:auto", value: p.uuid });
    const bits = [p.hasInstructions ? "instructions" : "no instructions", `${p.docs} file${p.docs === 1 ? "" : "s"}${p.docs ? ` (${kb(p.docBytes)})` : ""}`];
    if (p.conversations) bits.push(`${p.conversations} chat${p.conversations === 1 ? "" : "s"}`);
    return { cb, row: h("li", {}, h("label", { class: "check-row" }, cb, " ", h("strong", {}, p.name), " ", h("span", { class: "muted small-text" }, bits.join(" · ")))) };
  });
  const loose = h("input", { type: "checkbox", checked: false, style: "width:auto" });
  const destIn = h("input", { type: "text", value: r.defaultDest });
  const { browser, browseBtn } = folderBrowser(() => destIn.value, (path) => { destIn.value = path; });
  const out = [];
  for (const w of s.warnings) out.push(h("p", { class: "small-text" }, w));
  out.push(h("h4", {}, `${s.projects.length} project${s.projects.length === 1 ? "" : "s"} found`));
  if (s.projects.length) out.push(h("ul", { class: "scan-list" }, ...checks.map((c) => c.row)));
  if (s.looseConversations) out.push(h("label", { class: "check-row small-text" }, loose, ` Also copy ${s.looseConversations === 1 ? "1 chat that isn't" : `${s.looseConversations} chats that aren't`} in a project, as Markdown, into one "claude.ai chats" folder`));
  out.push(h("details", { class: "small-text" }, h("summary", {}, `What's in the zip (${s.files.length} file${s.files.length === 1 ? "" : "s"})`),
    h("ul", { class: "scan-list" }, ...s.files.map((f) => h("li", {}, h("code", {}, f.name), " ", h("span", { class: "muted" }, `${f.kind === "other" ? "not used" : f.kind}${f.note ? ` · ${f.note}` : ""}`))))));
  out.push(h("label", {}, "Put the new folders in ", h("div", { class: "row-actions" }, destIn, browseBtn)), browser);
  out.push(h("p", { class: "muted small-text" }, "Existing folders are never overwritten: a name already taken gets (2)."));
  out.push(h("div", { class: "row-actions" }, h("button", { type: "button", class: "btn primary", onclick: () => guard(async () => {
    const projects = checks.filter((c) => c.cb.checked).map((c) => c.cb.value);
    const res = await api("POST", "/api/claudeai/import", { uploadId: r.uploadId, projects, looseChats: loose.checked, dest: destIn.value.trim() });
    $("dlg").close();
    S.found = null;
    await refresh();
    if (res.added[0]) chooseProject(res.added[0].id);
    toast(`Imported ${res.added.length} project${res.added.length === 1 ? "" : "s"} into ${res.dest}`);
  }) }, "Import selected")));
  box.replaceChildren(...out);
}

function renderPickerLabel() {
  const p = S.state.projects.find((x) => x.id === S.projectId);
  $("picker-label").textContent = p ? p.name : "Choose a project";
  $("picker-btn").title = p ? p.path : "";
}

function renderProjects() {
  renderPickerLabel();
}

function renderPolicy() {
  const box = $("policy");
  const p = S.state.projects.find((x) => x.id === S.projectId);
  $("policy-none").classList.toggle("hidden", Boolean(p));
  if (!p) { box.classList.add("hidden"); return; }
  box.classList.remove("hidden");
  const field = (label, input) => h("label", {}, label, input);
  const marginIn = h("input", { type: "number", step: "0.1", min: "0", value: p.policy.margin });
  const turnsIn = h("input", { type: "number", step: "1", min: "0", value: p.policy.minTurnsBetweenSwitches });
  const budgetIn = h("input", { type: "number", step: "1", min: "0", value: p.policy.budgetUSD });
  const turnCapIn = h("input", { type: "number", step: "0.5", min: "0", value: p.policy.turnCapUSD ?? 0 });
  const maxSel = h("select", {}, TIERS.map((t, i) => h("option", { value: i, selected: i === p.policy.maxTier }, t)));
  const pathIn = h("input", { type: "text", value: p.path });
  const logIn = h("input", { type: "checkbox", checked: p.logTranscripts, style: "width:auto" });
  const smartIn = h("input", { type: "checkbox", checked: p.policy.smartAuto !== false, style: "width:auto", title: "When the quick rules aren't sure how hard a message is, Haiku takes a look first (a fraction of a cent)." });
  const trimIn = h("input", { type: "checkbox", checked: p.policy.trimContext !== false, style: "width:auto", title: "Long chats: older turns are summarized so each new turn sends fewer tokens. Claude Code does it for Claude (not during security or schema work); Haiku does it for other models." });
  const trimAtIn = h("input", { type: "number", step: "10000", min: "100000", value: p.policy.trimAtTokens ?? 120000, title: "Claude: summarize older turns once the conversation nears this many tokens (100,000 or more)." });
  const learnBox = h("div", { class: "muted small-text" });
  api("GET", `/api/projects/${p.id}/learning`).then((l) => {
    const results = l.outcomes ? ` Results so far (cheapest model that keeps passing gets used): ${l.results.join("; ")}.` : "";
    if (!l.corrections && !l.outcomes) { learnBox.textContent = "Auto learns from your manual switches, pins and \"that's wrong\" replies, and from which model gets each kind of task right. Nothing learned yet."; return; }
    learnBox.replaceChildren(
      l.corrections ? `Auto has learned from ${l.corrections} correction${l.corrections === 1 ? "" : "s"}${l.adjustments.length ? ": " + l.adjustments.join("; ") : " (not enough in one direction to change anything yet)"}.` : "",
      results, " ",
      h("a", { href: "#", onclick: (e) => { e.preventDefault(); guard(async () => {
        if (!window.confirm(`Forget what Auto learned in ${p.name}?`)) return;
        await api("DELETE", `/api/projects/${p.id}/learning`);
        toast("Auto's learning reset");
        renderPolicy();
      }); } }, "Reset"),
    );
  }).catch(() => { /* older server */ });
  const det = h("div", { class: "set-form" });
  box.replaceChildren(det);
  // Each setting gets one plain line of help under it.
  const setting = (label, input, help) => h("div", { class: "setting" }, h("label", {}, label, input), h("div", { class: "help" }, help));
  const adv = h("details", { class: "advanced" }, h("summary", { class: "small-text" }, "Advanced"),
    setting("Down-switch margin", marginIn, "Auto moves to a cheaper model only when the saving beats the cost of re-reading the chat by this much. Higher means fewer switches."),
    setting("Turns between switches", turnsIn, "Auto waits at least this many messages between model changes, so the cache isn't thrown away."),
    setting("Haiku checks hard messages", smartIn, "When unsure how hard a message is, Haiku takes a quick look first (a fraction of a cent)."),
    setting("Trim long chats", trimIn, "Summarize old turns in long chats so each new message costs less."),
    setting("Trim Claude at (tokens)", trimAtIn, "When a chat gets this long, older turns are summarized. 100,000 or more."),
    setting("Save transcripts", logIn, "Keep a copy of each chat on disk for your own records."),
    learnBox);
  const cai = h("div", { class: "setting" },
    h("label", {}, "claude.ai", h("button", { type: "button", class: "btn small",
      title: "Zip of CLAUDE.md (as instructions.txt) and the knowledge/ folder, with steps for adding them to a claude.ai project",
      onclick: () => guard(() => downloadClaudeAiExport(p)) }, "Export for claude.ai")),
    h("div", { class: "help" }, p.origin?.kind === "claude.ai"
      ? `A local copy of the claude.ai project "${p.origin.name}", imported ${p.origin.importedAt.slice(0, 10)}. Changes stay here; export to take them back by hand.`
      : "Downloads CLAUDE.md as instructions plus the files in knowledge/, to paste and upload into a claude.ai project by hand."));
  det.append(
    setting("Working folder", pathIn, "Where Claude reads and edits files for this project."),
    cai,
    setting("Budget (USD)", budgetIn, "Monthly cap for this project; 0 means no cap. You get a warning at 80%, new messages stop at 100%, and a turn that would go past it is stopped."),
    setting("Most per message (USD)", turnCapIn, "Stops any single Claude turn that spends more than this; 0 means no limit."),
    setting("Highest auto model", maxSel, "The most expensive model Auto may pick. Security and schema work still gets Opus or higher."),
    adv,
    h("div", { class: "row-actions set-actions" },
    h("button", { class: "btn primary", onclick: () => guard(async () => {
      await api("PATCH", `/api/projects/${p.id}`, {
        path: pathIn.value, logTranscripts: logIn.checked,
        policy: { margin: Number(marginIn.value), minTurnsBetweenSwitches: Number(turnsIn.value), budgetUSD: Number(budgetIn.value), turnCapUSD: Number(turnCapIn.value), maxTier: Number(maxSel.value), smartAuto: smartIn.checked, trimContext: trimIn.checked, trimAtTokens: Number(trimAtIn.value) },
      });
      toast("Settings saved");
      await refresh();
    }) }, "Save"),
    h("button", { class: "btn danger", title: "Takes the project off this dashboard. Nothing on GitHub changes.", onclick: () => guard(async () => {
      const where = window.CW.mode === "hosted" ? "Its copy on the dashboard is deleted; anything Claude did is already on its cw/… branches on GitHub." : "The folder on this computer is not touched.";
      if (!window.confirm(`Remove ${p.name} from the dashboard, with its sessions? ${where}`)) return;
      await api("DELETE", `/api/projects/${p.id}`);
      if (S.projectId === p.id) S.projectId = null;
      toast(`Removed ${p.name}`);
      await refresh();
    }) }, "Remove project")),
  );
}

function renderSessions() {
  const p = S.state.projects.find((x) => x.id === S.projectId);
  const np = $("new-session-pin");
  if (document.activeElement !== np) {
    const keep = np.value;
    np.replaceChildren(
      h("optgroup", { label: "Claude" },
        h("option", { value: "" }, defaultLabel() ? `Your default (${defaultLabel()})` : "Auto (router decides)"),
        defaultLabel() ? h("option", { value: "off" }, "Auto (router decides)") : null,
        ...TIERS.map((t, i) => h("option", { value: String(i) }, `Pin to ${t}`))),
      ...extGroup(null));
    np.value = [...np.options].some((o) => o.value === keep) ? keep : "";
  }
  loadExt();
  $("sessions-title").textContent = p ? `Sessions · ${p.name}` : "Sessions";
  $("no-project-hint").classList.toggle("hidden", Boolean(p));
  renderFirstRun(p);
  const tb = $("session-rows");
  tb.replaceChildren();
  // Pinned sessions first; otherwise the server's order (newest first).
  const rows = S.state.sessions.filter((s) => s.projectId === S.projectId && !s.compare).sort((a, b) => Number(Boolean(b.starred)) - Number(Boolean(a.starred)));
  for (const s of rows) {
    const hit = sessionCacheHit(s);
    tb.append(h("tr", { class: `${s.id === S.sessionId ? "active" : ""}${s.starred ? " starred" : ""}`, onclick: () => openSession(s.id) },
      h("td", {}, starButton(s), s.title, s.status !== "idle" ? h("span", { class: `muted small-text status-${s.status}` }, s.status === "running" ? "  · working…" : `  · ${s.status}`) : null),
      h("td", { title: [s.lastReason && `Why: ${s.lastReason}`, hit === null ? "" : `Cache hit ${pct(hit)}`].filter(Boolean).join(" · ") },
        s.external ? h("span", { class: "tier ext" }, s.external.label) : tierChip(s.router.tier), " ", s.external ? null : h("span", { class: "muted small-text" }, s.router.effort),
        s.router.pinned !== null ? h("span", { class: "pill", style: "margin-left:4px" }, "pinned") : null,
        s.turns?.some((t, i) => i > 0 && t.tier !== s.turns[i - 1].tier) ? modelStrip(s.turns, { mini: true, max: 24 }) : null),
      h("td", {}, usd(s.costUSD)),
    ));
  }
  if (!rows.length) tb.append(h("tr", {}, h("td", { colspan: 3, class: "muted" }, p ? `No sessions in ${p.name} yet. Click the blue + New session to start one.` : "No project chosen yet. Click Project ▾ at the top to pick one.")));
  renderClaudeCode(p);
  renderOutsideProject(p);
}

// Pin a session to the top of the list (a star, so it isn't confused with pinning a model).
function starButton(s) {
  return h("button", {
    type: "button", class: `star${s.starred ? " on" : ""}`, "aria-pressed": String(Boolean(s.starred)),
    title: s.starred ? "Pinned to the top. Click to unpin" : "Pin to the top of the list",
    "aria-label": s.starred ? `Unpin ${s.title}` : `Pin ${s.title}`,
    onclick: (e) => { e.stopPropagation(); guard(async () => { await api("POST", `/api/sessions/${s.id}/star`, { on: !s.starred }); await refresh(); if (S.search?.q) runSearch(); }); },
  }, s.starred ? "★" : "☆");
}

// ---------- chat search (src/search.ts) ----------
let searchTimer = null;
function runSearch() {
  const q = $("chat-search").value.trim();
  const here = $("chat-search-here").checked;
  S.search = { q, here, results: S.search?.q === q && S.search?.here === here ? S.search.results : null };
  if (!q) { renderSearch(); return; }
  const mine = S.search;
  api("GET", `/api/search?q=${encodeURIComponent(q)}${here && S.projectId ? `&projectId=${encodeURIComponent(S.projectId)}` : ""}`)
    .then((r) => { if (S.search === mine) { mine.results = r.results; renderSearch(); } })
    .catch((e) => toast(e.message));
  renderSearch();
}
function renderSearch() {
  const box = $("search-results");
  const st = S.search;
  if (!st?.q) { box.classList.add("hidden"); box.replaceChildren(); return; }
  box.classList.remove("hidden");
  if (!st.results) { box.replaceChildren(h("div", { class: "muted small-text" }, "Searching…")); return; }
  const head = h("div", { class: "muted small-text" }, st.results.length ? `${st.results.length}${st.results.length >= 50 ? "+" : ""} chat${st.results.length === 1 ? "" : "s"} match “${st.q}”` : `No chats match “${st.q}”.`);
  const unsaved = st.results.length === 0 ? h("div", { class: "muted small-text" }, "Messages in projects that don't save transcripts are only searchable until the app restarts (Project › Save transcripts).") : "";
  box.replaceChildren(head, unsaved, h("ul", { class: "search-list" }, ...st.results.map((r) => h("li", {},
    h("button", { type: "button", class: "search-hit", onclick: () => guard(async () => {
      if (r.projectId !== S.projectId) chooseProject(r.projectId);
      S.view = "sessions";
      await openSession(r.sessionId);
      pageTop();
    }) },
      h("div", { class: "search-title" }, r.starred ? "★ " : "", projTag(r.projectId), " ", r.title, h("span", { class: "muted small-text" }, ` · ${ago(Date.parse(r.lastAt))}${r.matches > 1 ? ` · ${r.matches} messages` : ""}`)),
      r.snippet ? h("div", { class: "search-snip small-text" }, h("strong", {}, { user: "You: ", assistant: "Claude: ", system: "Note: " }[r.snippet.role]), r.snippet.text)
        : h("div", { class: "search-snip muted small-text" }, r.transcriptsSaved ? "Title match" : "Title match (this project doesn't save transcripts, so older messages may not be searchable)"))))));
}
$("chat-search").addEventListener("input", () => { clearTimeout(searchTimer); searchTimer = setTimeout(runSearch, 200); });
$("chat-search").addEventListener("keydown", (e) => { if (e.key === "Escape") { e.target.value = ""; runSearch(); } });
$("chat-search-here").onchange = runSearch;

function renderClaudeCode(p) {
  const box = $("cc-sessions");
  if (!p || !p.path) { box.classList.add("hidden"); return; }
  const entry = S.cc[p.id];
  if (!entry) {
    S.cc[p.id] = { loading: true, sessions: [] };
    api("GET", `/api/discover?dir=${encodeURIComponent(p.path)}`)
      .then((d) => { S.cc[p.id] = { loading: false, sessions: d.projects.flatMap((x) => x.sessions), error: d.error }; renderClaudeCode(p); })
      .catch((e) => { S.cc[p.id] = { loading: false, sessions: [], error: e.message }; renderClaudeCode(p); });
    return;
  }
  box.classList.toggle("hidden", !entry.loading && entry.sessions.length === 0 && !entry.error);
  $("cc-count").textContent = entry.loading ? "(looking…)" : `(${entry.sessions.length})`;
  const tb = $("cc-rows");
  tb.replaceChildren(...entry.sessions.map((x) => h("tr", {},
    h("td", { class: "title" }, x.title),
    h("td", { class: "muted" }, x.gitBranch ?? ""),
    h("td", { class: "muted" }, ago(x.lastModified)),
    h("td", {}, x.continuedIn
      ? h("button", { class: "btn small", title: "Open the dashboard session that continues this one. Anything added in Claude Code since is pulled in.", onclick: () => guard(async () => { await openSession(x.continuedIn); pageTop(); }) }, "Open here")
      : x.continued
        ? h("span", { class: "muted" }, "continued here (copy)")
        : h("button", { class: "btn small", title: CONTINUE_TIP, onclick: () => guard(async () => {
            const s = await api("POST", "/api/sessions", { projectId: p.id, resumeFrom: x.sessionId, title: x.title.slice(0, 60) });
            x.continued = true;
            x.continuedIn = s.id;
            await refresh();
            await openSession(s.id);
            $("msg").focus({ preventScroll: true }); // focus the box without jumping the page
            pageTop(); // a new session always opens at the top of the page
          }) }, "Continue here")),
  )));
  if (entry.error) tb.append(h("tr", {}, h("td", { colspan: 4, class: "muted" }, `Couldn't read Claude Code sessions: ${entry.error}`)));
}

function renderSession() {
  const box = $("session-view");
  const s = S.session;
  if (!s || s.projectId !== S.projectId) { box.classList.add("hidden"); return; }
  box.classList.remove("hidden");
  $("sv-title").textContent = s.title;
  const r = s.router;
  const floorActive = r.floor !== null && !r.floorOverride;
  $("sv-badges").replaceChildren(...[
    s.external ? h("span", { class: "tier ext" }, s.external.label) : tierChip(r.tier),
    h("span", { class: "pill" }, `effort ${r.effort}`),
    h("span", { class: `pill status-${s.status}` }, s.status),
    r.pinned !== null ? h("span", { class: "pill" }, `pinned ${TIERS[r.pinned]}`) : h("span", { class: "pill" }, "auto-routing"),
    floorActive ? h("span", { class: "pill" }, `floor ${TIERS[r.floor]} (security/schema)`) : null,
    r.floorOverride ? h("span", { class: "pill red" }, "FLOOR OVERRIDDEN") : null,
    h("span", { class: "pill" }, `context ${num(r.contextTokens)} tok`),
    h("span", { class: "pill" }, `cost ${usd(s.costUSD)}`),
    s.parentId ? h("span", { class: "pill" }, "sub-session") : null,
  ].filter(Boolean));
  $("sv-reason").textContent = `Last decision: ${s.lastReason}`;
  renderModelPath(s);
  $("btn-stop").disabled = s.status !== "running";
  $("btn-export-md").href = exportUrl(s.id, "md");
  $("btn-export-json").href = exportUrl(s.id, "json");
  $("btn-floor").textContent = r.floorOverride ? "Restore floor" : "Override floor";
  $("btn-floor").disabled = r.floor === null;
  fillTierSelect($("sel-switch"), r.tier, false);
  fillTierSelect($("sel-pin"), s.external ? `ext:${s.external.model}` : r.pinned, true, s.external);
  $("msg").disabled = s.status === "running";
  $("msg").placeholder = `Message this session in ${S.state.projects.find((x) => x.id === s.projectId)?.name ?? "this project"}. Type @ and a project name to send it to another project instead.`;
  renderPreview();
  renderChat(s);
  renderTurns(s);
}

function fillTierSelect(sel, current, withOff, external) {
  const keep = sel.value;
  sel.replaceChildren(
    ...(withOff ? [h("option", { value: "off" }, "No pin")] : []),
    ...TIERS.map((t, i) => h("option", { value: String(i) }, t)),
    ...(withOff ? extGroup(external ?? null) : []),
  );
  sel.value = keep && [...sel.options].some((o) => o.value === keep) ? keep : current === null ? "off" : String(current);
}

const PHASES = {
  sending: "Sending…",
  waiting: "Waiting for you: answer the question above…",
  cloning: "Copying the repo from GitHub…",
  starting: "Starting Claude Code… (the first message in a session can take 10–30 seconds)",
  thinking: "Claude is thinking…",
  tool: "Claude is working",
  writing: "Claude is writing…",
};
function progressText(p) {
  if (!p) return "";
  const base = p.phase === "tool" && p.detail ? `${p.detail}…` : (PHASES[p.phase] || "Working…");
  const t = Date.parse(p.since || "");
  return Number.isFinite(t) ? `${base} ${Math.max(0, Math.round((Date.now() - t) / 1000))}s` : base;
}
setInterval(() => { const el = document.getElementById("progress-line"); if (el && S.session?.progress) el.lastChild.textContent = progressText(S.session.progress); }, 1000);

function renderChat(s) {
  const chat = $("chat");
  const atBottom = chat.scrollHeight - chat.scrollTop - chat.clientHeight < 40;
  const lastAssistant = [...s.messages].reverse().find((m) => m.role === "assistant");
  // While a reply is still empty, the progress line stands in for it (no empty bubble).
  const shown = s.messages.filter((m) => !(m.role === "assistant" && !m.text && s.status === "running" && m === lastAssistant));
  const stepsOf = (m) => (m.steps?.length ? h("details", { class: "steps", open: s.status === "running" && m === lastAssistant ? "" : null },
    h("summary", {}, `${m.steps.length} step${m.steps.length === 1 ? "" : "s"}`),
    h("ol", {}, ...m.steps.map((t) => h("li", {}, t)))) : null);
  // While a reply has steps but no text yet, still show the steps (only an empty bubble is hidden).
  const shown2 = s.messages.filter((m) => shown.includes(m) || (m === lastAssistant && m.steps?.length));
  chat.replaceChildren(...shown2.map((m) => m.ask ? h("div", { class: "msg system ask" }, askCard(m, s.id)) : m.switch ? switchMark(m, false) : h("div", { class: `msg ${m.role}${m.pending ? " pending" : ""}` },
    m.role === "assistant" ? h("div", { class: "meta" }, m.model ? h("span", { class: "tier ext" }, m.model) : m.tier !== undefined ? tierChip(m.tier) : null, m.effort ? h("span", {}, m.effort) : null) : null,
    m.role === "assistant" ? stepsOf(m) : null,
    m.text || (m.role === "assistant" ? (s.status === "running" && m === lastAssistant ? "" : (m.steps?.length ? "" : "(no reply)")) : ""),
    m.attachments?.length ? attachmentList(m.attachments) : null,
  )));
  if (s.status === "running" || s.progress) {
    chat.append(h("div", { class: "progress-line", id: "progress-line" }, h("span", { class: "spinner", "aria-hidden": "true" }), progressText(s.progress || { phase: "thinking", since: s.updatedAt })));
  }
  if (!s.messages.length) chat.append(h("div", { class: "muted" }, S.state.mode === "demo" ? "Demo mode: replies are simulated. Try a security question, then a simple rename, and watch the model badge." : "Send a message to start."));
  if (atBottom) chat.scrollTop = chat.scrollHeight;
}

function renderTurns(s) {
  const tb = $("turn-rows");
  // Click a turn to see why it got its model: every stage that touched the pick (src/trace.ts).
  const STAGE = { rules: "Rules", haiku: "Haiku check", corrections: "Your corrections", outcomes: "Past results", pin: "Your pin", router: "Router", cap: "Project cap", spendcap: "Spend cap", effort: "Effort" };
  const label = (tier) => S.state.models.find((m) => m.tier === tier)?.label ?? `T${tier}`;
  const why = (t) => {
    let prev = null;
    return h("ol", { class: "small-text trace" }, ...t.trace.map((x) => {
      const moved = prev !== null && x.tier !== prev ? (x.tier > prev ? " ↑" : " ↓") : "";
      prev = x.tier;
      return h("li", {}, h("strong", {}, `${STAGE[x.stage] ?? x.stage} → ${label(x.tier)}${moved}`), `: ${x.note}`);
    }));
  };
  S.openTurns ??= new Set();
  tb.replaceChildren(...s.turns.flatMap((t, i) => {
    const key = `${s.id}:${i}`;
    const open = t.trace?.length && S.openTurns.has(key);
    const row = h("tr", { title: t.trace?.length ? `${t.reason}\n(click for why)` : t.reason, ...(t.trace?.length ? { class: "clickable", onclick: () => { open ? S.openTurns.delete(key) : S.openTurns.add(key); renderTurns(s); } } : {}) },
      h("td", {}, i + 1, t.switched ? (t.direction === "up" ? " ↑" : " ↓") : ""),
      h("td", {}, tierChip(t.tier)),
      h("td", {}, t.effort),
      h("td", {}, num(t.tokens.input + t.tokens.cacheRead + t.tokens.cacheWrite)),
      h("td", {}, pct(t.cacheHit)),
      h("td", {}, num(t.tokens.output)),
      h("td", {}, usd(t.costUSD)),
    );
    return open ? [row, h("tr", {}, h("td", { colspan: 7 }, why(t)))] : [row];
  }));
  if (!s.turns.length) tb.append(h("tr", {}, h("td", { colspan: 7, class: "muted" }, "No turns yet.")));
}

function renderPreview() {
  const box = $("switch-preview");
  const pv = S.preview;
  if (!pv || !S.session || pv.sessionId !== S.session.id) { box.classList.add("hidden"); return; }
  box.classList.remove("hidden");
  const doSwitch = (mode) => guard(async () => {
    await api("POST", `/api/sessions/${S.session.id}/switch`, { tier: pv.tier, mode });
    S.preview = null;
    toast(`Switched to ${TIERS[pv.tier]} (${mode})`);
    await refresh();
  });
  box.replaceChildren(
    h("strong", {}, `Switch to ${TIERS[pv.tier]}`),
    h("div", { class: "small-text" },
      `Context is ${num(pv.contextTokens)} tokens. The new model starts with a cold cache. `,
      `Full history ≈ ${usd(pv.fullCost)}`,
      pv.summaryCost !== null ? `; summary handoff ≈ ${usd(pv.summaryCost)} (cheaper, but drops detail)` : "",
      S.session.status === "running" ? ". The running turn will be force stopped first." : ".",
    ),
    pv.blockedByFloor
      ? h("div", { class: "small-text", style: "color:var(--danger)" }, `Blocked: this session has a ${TIERS[pv.floor]} floor for security/schema work. Override the floor first.`)
      : h("div", { class: "opts" },
          h("button", { class: `btn ${pv.recommended === "full" ? "primary" : ""}`, onclick: () => doSwitch("full") }, `Switch with full history (${usd(pv.fullCost)})`),
          pv.summaryCost !== null ? h("button", { class: `btn ${pv.recommended === "summary" ? "primary" : ""}`, onclick: () => doSwitch("summary") }, `Switch with summary (${usd(pv.summaryCost)})`) : null,
          h("button", { class: "btn", onclick: () => { S.preview = null; renderPreview(); } }, "Cancel"),
        ),
  );
}

// Cost dashboard: spend per project, model, kind of work and day, and what the same tokens would
// have cost on the top model (Fable). Loaded on open; the totals elsewhere come from /api/state.
async function loadCosts() {
  if (S.costsLoading) return;
  S.costsLoading = true;
  try {
    const [costs, al] = await Promise.all([api("GET", `/api/costs?tz=${tzOffset()}&days=${S.costDays || 30}`), api("GET", "/api/alerts").catch(() => ({ alerts: [] }))]);
    S.costs = costs;
    S.alerts = al.alerts;
    S.costsAt = Date.now();
  } finally { S.costsLoading = false; }
  if (S.view === "costs") renderCosts();
}

function renderCosts() {
  const box = $("costs");
  const st = S.state, c = S.costs;
  // Fetch when missing or more than 15 seconds old; live updates redraw this view often.
  if (!c || Date.now() - (S.costsAt || 0) > 15_000) loadCosts().catch((e) => toast(e.message));
  if (!c) { box.replaceChildren(h("p", { class: "muted" }, "Loading…")); return; }
  const cacheShare = (b) => (b.promptTokens > 0 ? `${Math.round((b.cacheReadTokens / b.promptTokens) * 100)}%` : "–");
  const pct = (b) => (b.topUSD > 0 ? ` (${Math.round((b.savedUSD / b.topUSD) * 100)}%)` : "");
  const tile = (label, value, note) => h("div", { class: "card cost-tile" }, h("div", { class: "muted small-text" }, label), h("div", { class: "big" }, value), note ? h("div", { class: "muted small-text" }, note) : "");
  const t = c.totals;
  const tiles = h("div", { class: "cost-tiles" },
    tile("Today", usd(t.todayUSD)),
    tile("This month", usd(t.monthUSD), `${usd(t.spentUSD)} all time`),
    tile("Saved by Auto", usd(t.savedUSD) + pct(t), `vs. always using ${c.topModel}`));

  // Spend per day: one series, so one color and no legend; hover a bar for the numbers.
  const max = Math.max(...c.byDay.map((d) => d.spentUSD), 0);
  const fmtDay = (d) => new Date(d + "T12:00:00Z").toLocaleDateString(undefined, { month: "short", day: "numeric", timeZone: "UTC" });
  const tip = (d) => `${fmtDay(d.day)}: ${usd(d.spentUSD)} · ${d.turns} turns` + (d.turns ? ` · saved ${usd(d.savedUSD)}` : "") +
    Object.entries(d.byModel).sort((a, b) => b[1] - a[1]).map(([m, v]) => `\n  ${m}: ${usd(v)}`).join("");
  const chart = h("div", { class: "card" },
    h("div", { class: "row-head" }, h("h3", {}, "Spend per day"),
      h("select", { onchange: (e) => { S.costDays = Number(e.target.value); S.costs = null; render(); } },
        ...[7, 30, 90].map((n) => h("option", { value: String(n), ...(n === (S.costDays || 30) ? { selected: "" } : {}) }, `Last ${n} days`)))),
    max > 0
      ? h("div", { class: "day-chart", role: "img", "aria-label": `Spend per day, highest ${usd(max)}` },
        ...c.byDay.map((d) => h("div", { class: "day-col", title: tip(d) },
          h("div", { class: "day-bar", style: `height:${d.spentUSD > 0 ? Math.max(2, (d.spentUSD / max) * 100).toFixed(1) : 0}%` }))))
      : h("p", { class: "muted" }, "No spend in this range."),
    max > 0 ? h("div", { class: "day-axis muted small-text" }, h("span", {}, fmtDay(c.byDay[0].day)), h("span", {}, `max ${usd(max)}`), h("span", {}, fmtDay(c.byDay[c.byDay.length - 1].day))) : "");

  const table = (title, first, rows) => h("div", { class: "card" }, h("h3", {}, title),
    h("table", { class: "cost-table" },
      h("thead", {}, h("tr", {}, h("th", {}, first), h("th", {}, "Spend"), h("th", {}, "Turns"), h("th", { title: "Share of prompt tokens read from the prompt cache" }, "Cached"), h("th", {}, `On ${c.topModel}`), h("th", {}, "Saved"))),
      h("tbody", {}, ...rows.sort((a, b) => b[1].spentUSD - a[1].spentUSD).map(([name, b, onclick]) => h("tr", onclick ? { onclick, class: "clickable" } : {},
        h("td", {}, name), h("td", {}, usd(b.spentUSD)), h("td", {}, String(b.turns)), h("td", { class: "muted" }, cacheShare(b)), h("td", { class: "muted" }, usd(b.topUSD)), h("td", {}, usd(b.savedUSD) + pct(b)))))));
  const projName = (id) => st.projects.find((p) => p.id === id)?.name ?? "(removed project)";
  // Is Auto paying off: switch payback and $ per completed task (src/payback.ts).
  const ro = c.routing;
  const rate = (b) => (b.passRate === null ? "no judged turns yet" : `${Math.round(b.passRate * 100)}% of ${b.judged} judged turns passed`);
  const signed = (n) => (n >= 0 ? usd(n) : `−${usd(-n)}`);
  const payback = ro ? h("div", { class: "card" }, h("h3", {}, "Is Auto paying off?"),
    h("table", { class: "cost-table" }, h("tbody", {},
      h("tr", {}, h("td", {}, "Down switches"), h("td", {}, ro.down.count ? `${ro.down.good} of ${ro.down.count} paid back · net ${signed(ro.down.netUSD)}` : "none yet")),
      h("tr", {}, h("td", {}, "Up switches"), h("td", {}, ro.up.count ? `${usd(ro.up.netUSD)} extra · ${ro.up.good} of ${ro.up.count} then passed` : "none yet")),
      h("tr", {}, h("td", {}, "Auto, per completed task"), h("td", {}, ro.auto.completed ? `${usd(ro.auto.perTaskUSD)} over ${ro.auto.completed} tasks (${usd(ro.auto.onOpusUSD / ro.auto.completed)} on Opus) · ${rate(ro.auto)}` : `no completed tasks yet · ${rate(ro.auto)}`)),
      h("tr", {}, h("td", {}, "Model you picked, per task"), h("td", {}, ro.picked.completed ? `${usd(ro.picked.perTaskUSD)} over ${ro.picked.completed} tasks · ${rate(ro.picked)}` : `no completed tasks yet · ${rate(ro.picked)}`))))) : "";
  const notes = [
    `Prompt cache saved ${usd(t.cacheSavedUSD)} (${cacheShare(t)} of prompt tokens read from cache) over ${t.turns} turns.`,
    `"Saved" re-prices each turn's own tokens at ${c.topModel}'s list price (prices ${st.priceTable}). It assumes ${c.topModel} would have used the same tokens, so it's an estimate.`,
    c.claudeBilled ? "Claude is billed to an API key here, so Claude costs are real charges." : "Claude runs on your plan sign-in here, so Claude costs are list-price value, not charges. Other models (OpenRouter) are real charges.",
    "Prompt cache: Claude Code caches Claude's prompts itself. For other models the app keeps each chat on one OpenRouter provider and keeps the start of the history steady, so the provider's cache gets hits.",
    "Down switches: the turns after each automatic down switch are re-priced on the model it left, with its cache warm; a switch paid back when staying would have cost more than switching did, rebuild included. A task is the turns up to one that passed (finished, tests green, and your next message wasn't \"that's wrong\"). \"On Opus\" assumes the same tokens, so it's an estimate.",
    t.turnsWithoutTokens ? `${t.turnsWithoutTokens} agent-mode turns have no token counts and are left out of the savings.` : "",
  ].filter(Boolean);
  // Caps at 80% or more (agent mode per chat and per day, project budgets, the hosted monthly cap).
  const alerts = S.alerts?.length ? h("ul", { class: "spend-alerts" },
    ...S.alerts.map((a) => h("li", { class: `spend-alert ${a.level}` }, h("strong", {}, a.level === "over" ? "Cap reached" : "80%+"), " ", a.text.replace(/^(Heads-up|Spending cap reached): /, "")))) : "";
  // The price table is checked by hand; say so once it's old, since every number here depends on it.
  const stale = st.priceTableAgeDays > st.priceTableMaxAgeDays ? h("ul", { class: "spend-alerts" }, h("li", { class: "spend-alert warn" }, h("strong", {}, "Prices may be out of date"), ` The price table was last checked ${st.priceTableAgeDays} days ago (${st.priceTable}). Costs, caps and savings are worked out from it, so re-check src/models.ts against Anthropic's pricing page.`)) : "";
  box.replaceChildren(h("div", { class: "costs-view" },
    stale, alerts, tiles, payback, chart,
    table("By model", "Model", Object.entries(c.byModel).map(([m, b]) => [m, b])),
    h("details", { class: "card more" }, h("summary", {}, "More: by project, by kind of work"),
      h("div", { class: "cost-tables" },
        table("By project", "Project", Object.entries(c.byProject).map(([id, b]) => [projName(id), b, () => { S.view = "sessions"; S.projectId = id; render(); }])),
        table("By kind of work", "Kind", Object.entries(c.byTaskType).map(([k, b]) => [k, b])))),
    h("details", { class: "more" }, h("summary", { class: "muted small-text" }, "How these numbers are worked out"),
      ...notes.map((n) => h("p", { class: "muted small-text" }, n)))));
}

// ---------- actions ----------
async function openSession(id) {
  if (S.sessionId !== id) api("POST", `/api/sessions/${id}/chat`).catch(() => undefined); // the Chat tab continues this one
  markSeen(id);
  S.sessionId = id;
  S.preview = null;
  S.session = await api("GET", `/api/sessions/${id}`);
  render();
}

function dialog(title, fields) {
  return new Promise((resolve) => {
    const d = $("dlg");
    $("dlg-title").textContent = title;
    const inputs = {};
    $("dlg-body").replaceChildren(...fields.map((f) => {
      const input = f.type === "select"
        ? h("select", {}, f.options.map(([v, l]) => h("option", { value: v, selected: v === f.value }, l)))
        : f.type === "textarea" ? h("textarea", { rows: 4 }) : h("input", { type: "text", value: f.value ?? "", placeholder: f.placeholder ?? "" });
      inputs[f.name] = input;
      return h("label", {}, f.label, input);
    }));
    d.onclose = () => resolve(d.returnValue === "ok" ? Object.fromEntries(Object.entries(inputs).map(([k, v]) => [k, v.value])) : null);
    d.showModal();
  });
}

const newProject = () => guard(async () => {
  const v = await projectDialog();
  if (!v) return;
  const p = await api("POST", "/api/projects", v);
  await refresh();
  chooseProject(p.id);
});

/** Inline folder browser (drives → subfolders) backed by /api/folders. */
function folderBrowser(getStart, onPick) {
  const browser = h("div", { class: "fb hidden" });
  const browseBtn = h("button", { type: "button", class: "btn", onclick: () => {
    browser.classList.remove("hidden");
    browse(getStart() || null);
  } }, "Browse…");
  async function browse(target) {
    browser.replaceChildren(h("div", { class: "muted small-text" }, "Loading…"));
    let r;
    try { r = await api("GET", `/api/folders${target ? `?path=${encodeURIComponent(target)}` : ""}`); }
    catch (e) { browser.replaceChildren(h("div", { class: "muted" }, e.message)); return; }
    if (r.error && target) { r = { ...(await api("GET", "/api/folders")), error: `${target}: ${r.error}` }; }
    const head = h("div", { class: "fb-head" },
      h("button", { type: "button", class: "btn small", disabled: !r.path, onclick: () => browse(r.parent) }, "↑ Up"),
      h("code", { class: "fb-path" }, r.path ?? "This computer"),
      r.path ? h("button", { type: "button", class: "btn small primary", onclick: () => { onPick(r.path); browser.classList.add("hidden"); } }, "Use this folder") : "",
    );
    const places = h("div", { class: "fb-places" }, ...r.places.map((p) => h("button", { type: "button", class: "btn small", title: p.path, onclick: () => browse(p.path) }, p.label)));
    const list = h("ul", { class: "fb-list" },
      ...(r.path ? r.folders : []).map((f) => h("li", { tabindex: 0, title: f.path, onclick: () => browse(f.path), onkeydown: (e) => { if (e.key === "Enter") { e.preventDefault(); browse(f.path); } } }, "📁 ", f.name)),
    );
    if (r.path && !r.folders.length) list.append(h("li", { class: "muted" }, "No subfolders"));
    if (!r.path) list.append(h("li", { class: "muted" }, "Pick a starting place above."));
    if (r.truncated) list.append(h("li", { class: "muted" }, "Showing the first 500 folders. Type the path to go further."));
    browser.replaceChildren(head, places, r.error ? h("div", { class: "muted small-text" }, r.error) : "", list);
  }
  return { browser, browseBtn };
}

/** Projects folders: every subfolder of each one is offered in the picker. */
function rootsDialog() {
  const d = $("dlg");
  $("dlg-title").textContent = "Projects folders";
  $("dlg-ok").classList.add("hidden");
  d.onclose = () => { $("dlg-ok").classList.remove("hidden"); };
  let roots = [...(S.state.ui.projectRoots ?? [])];
  const list = h("ul", { class: "scan-list" });
  const save = (next) => guard(async () => {
    const ui = await api("POST", "/api/ui", { projectRoots: next });
    S.state.ui = ui;
    roots = [...ui.projectRoots];
    S.found = null;
    draw();
  });
  const input = h("input", { type: "text", placeholder: "C:\\Users\\you\\Documents\\projects" });
  const { browser, browseBtn } = folderBrowser(() => input.value.trim(), (p) => { input.value = p; });
  const addBtn = h("button", { type: "button", class: "btn primary", onclick: () => { if (input.value.trim()) { save([...roots, input.value.trim()]); input.value = ""; } } }, "Add");
  function draw() {
    list.replaceChildren(...(roots.length ? roots.map((r) => h("li", {}, h("code", {}, r), " ",
      h("button", { type: "button", class: "btn small", onclick: () => save(roots.filter((x) => x !== r)) }, "Remove")))
      : [h("li", { class: "muted" }, "None yet.")]));
  }
  draw();
  $("dlg-body").replaceChildren(
    h("p", { class: "muted small-text" }, "Every folder inside a projects folder shows in the Project dropdown, even if you've never used Claude Code there."),
    list,
    h("label", {}, "Add a projects folder", h("div", { class: "fb-row" }, input, browseBtn, addBtn)),
    browser,
  );
  d.showModal();
}

/** Add-project dialog: pick a folder Claude Code has used, browse for one, or type the path. */
function projectDialog() {
  return new Promise((resolve) => {
    const d = $("dlg");
    $("dlg-title").textContent = "Add a project";
    let nameTouched = false;
    const name = h("input", { type: "text", placeholder: "Defaults to the folder name", oninput: () => { nameTouched = true; } });
    const path = h("input", { type: "text", placeholder: "C:\\dev\\my-project", oninput: () => autoName() });
    const autoName = () => { if (!nameTouched) name.value = path.value.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || ""; };
    const setPath = (p) => { path.value = p; autoName(); };

    const found = h("select", { onchange: () => { if (found.value) setPath(found.value); } }, h("option", { value: "" }, "Looking for folders…"));
    api("GET", "/api/discover").then((r) => {
      const added = new Set(S.state.projects.map((p) => (p.path || "").toLowerCase()));
      const opts = r.projects.filter((p) => p.exists !== false && !p.projectId && !added.has(p.path.toLowerCase()));
      found.replaceChildren(
        h("option", { value: "" }, opts.length ? `Choose one (${opts.length})…` : "None found that aren't already added"),
        ...opts.map((p) => h("option", { value: p.path }, `${p.name} — ${p.path}`)),
      );
    }).catch(() => found.replaceChildren(h("option", { value: "" }, "Couldn't scan")));

    const { browser, browseBtn } = folderBrowser(() => path.value.trim(), setPath);

    $("dlg-body").replaceChildren(
      h("label", {}, "Folder Claude Code has used", found),
      h("label", {}, window.CW.mode !== "demo" ? "Working folder (must exist; sessions run here)" : "Working folder (sessions run here)",
        h("div", { class: "fb-row" }, path, browseBtn)),
      browser,
      h("label", {}, "Name", name),
    );
    d.onclose = () => resolve(d.returnValue === "ok" ? { name: name.value.trim() || path.value.trim().replace(/[\\/]+$/, "").split(/[\\/]/).pop() || "", path: path.value.trim() } : null);
    d.showModal();
  });
}

const FR_KEY = "cw.firstRunHidden";
function renderFirstRun(p) {
  let hidden = false;
  try { hidden = localStorage.getItem(FR_KEY) === "1"; } catch { /* ignore */ }
  const hasSessions = S.state.sessions.some((s) => s.projectId === S.projectId);
  $("first-run").classList.toggle("hidden", hidden || hasSessions);
  $("fr-1").classList.toggle("done", Boolean(p));
}
$("first-run-hide").onclick = () => { try { localStorage.setItem(FR_KEY, "1"); } catch { /* ignore */ } $("first-run").classList.add("hidden"); };

$("new-session").onclick = () => guard(async () => {
  if (!S.projectId) {
    S.view = "sessions";
    render();
    toast("Choose a project first, then click + New session again");
    setTimeout(openPicker, 0); // after this click finishes bubbling, or the outside-click handler closes it
    return;
  }
  S.view = "sessions";
  const pin = $("new-session-pin").value;
  const ext = pin.startsWith("ext:");
  // No pin: the server applies the global default. "off": Auto whatever the default.
  const s = await api("POST", "/api/sessions", pin === "" ? { projectId: S.projectId } : { projectId: S.projectId, pin: pin === "off" || ext ? null : Number(pin) });
  $("new-session-pin").value = ""; // back to Auto for the next one
  if (pin === "ext:pick") await openModelPicker(s);
  else if (ext) await setSessionModel(s, pin);
  await refresh();
  await openSession(s.id);
  $("msg").focus({ preventScroll: true }); // focus the box without jumping the page
  pageTop(); // a new session always opens at the top of the page
});

/** Does the text name a project with "@"? Same rules as the server (src/mention.ts): exact name or repo, else a unique prefix. */
function mentionsProject(text) {
  for (const m of text.matchAll(/(^|[\s(\[{,;])@([A-Za-z0-9][\w.-]*)/g)) {
    const w = m[2].toLowerCase().replace(/[.:,;!?]+$/, "");
    const keys = (p) => [p.name.toLowerCase(), (p.repo || "").split("/").pop().toLowerCase()].filter(Boolean);
    const exact = S.state.projects.filter((p) => keys(p).includes(w));
    const hits = exact.length ? exact : S.state.projects.filter((p) => keys(p).some((k) => k.startsWith(w)));
    if (hits.length) return true;
  }
  return false;
}

$("composer").onsubmit = (e) => {
  e.preventDefault();
  const text = $("msg").value.trim();
  if (!text) return;
  // "@project" typed here: send it through the Chat tab, which routes it to that project.
  if (mentionsProject(text)) {
    $("msg").value = "";
    setView("chat");
    $("cv-msg").value = text;
    $("cv-composer").requestSubmit();
    return;
  }
  if (!S.session) return;
  const errBox = $("send-error");
  errBox.classList.add("hidden");
  const optimistic = { role: "user", text, pending: true, at: new Date().toISOString() };
  S.session.messages.push(optimistic);
  S.session.progress = { phase: "sending", since: new Date().toISOString() };
  $("msg").value = "";
  renderChat(S.session);
  api("POST", `/api/sessions/${S.session.id}/send`, { text })
    .then(() => { /* the server's copy replaces the optimistic one on the next update */ })
    .catch((err) => {
      S.session.messages = S.session.messages.filter((m) => m !== optimistic);
      S.session.progress = null;
      $("msg").value = text;
      renderChat(S.session);
      // Keep the message in the box and say why it wasn't sent, right where the user is looking.
      errBox.replaceChildren(h("strong", {}, "Not sent: "), err.message, " ",
        h("button", { class: "btn small", type: "button", onclick: () => testConnection() }, "Test connection"));
      errBox.classList.remove("hidden");
    });
};

/** Run the step-by-step connection check and show the result in a dialog. */
function testConnection() {
  const d = $("dlg");
  $("dlg-title").textContent = "Test connection";
  $("dlg-ok").classList.add("hidden");
  d.onclose = () => $("dlg-ok").classList.remove("hidden");
  const list = h("ul", { class: "check-list" }, h("li", { class: "muted" }, "Checking… this sends one tiny test message to Claude (Haiku, costs a fraction of a cent) and can take up to a minute."));
  $("dlg-body").replaceChildren(list);
  if (!d.open) d.showModal();
  api("POST", "/api/selfcheck", { projectId: S.projectId || undefined })
    .then((r) => {
      list.replaceChildren(...r.steps.map((st) => h("li", { class: st.ok ? "ok" : "bad" },
        h("span", { class: "mark" }, st.ok ? "✓" : "✗"), " ", h("strong", {}, st.name), h("div", { class: "small-text" }, st.detail))));
      list.append(h("li", { class: "muted" }, r.ok ? "Everything works. If a session still seems stuck, click Force stop and send again." : "Fix the first ✗ above, then run this again."));
    })
    .catch((e) => list.replaceChildren(h("li", { class: "bad" }, `Couldn't run the check: ${e.message}`)));
}
$("test-conn").onclick = () => testConnection();
$("msg").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); $("composer").requestSubmit(); }
});

$("btn-stop").onclick = () => guard(async () => { await api("POST", `/api/sessions/${S.session.id}/stop`); await refresh(); });

$("btn-switch").onclick = () => guard(async () => {
  const tier = Number($("sel-switch").value);
  const pv = await api("GET", `/api/sessions/${S.session.id}/preview?tier=${tier}`);
  S.preview = { ...pv, sessionId: S.session.id };
  renderPreview();
});

$("btn-pin").onclick = () => guard(async () => {
  const v = $("sel-pin").value;
  if (v === "ext:pick") return openModelPicker(S.session);
  await setSessionModel(S.session, v);
  await refresh();
});

$("btn-floor").onclick = () => guard(async () => {
  const on = !S.session.router.floorOverride;
  if (on && !confirm("Lift the security/schema floor for this session? The router may then use cheaper models for security or schema work. This is logged.")) return;
  await api("POST", `/api/sessions/${S.session.id}/override-floor`, { on });
  await refresh();
});

$("btn-handoff").onclick = () => guard(async () => {
  const v = await dialog("Sub-session", [
    { name: "tier", label: "Model for the sub-task", type: "select", value: "0", options: TIERS.map((t, i) => [String(i), t]) },
    { name: "task", label: "Task (runs separately; the result is posted back here)", type: "textarea" },
  ]);
  if (!v || !v.task.trim()) return;
  await api("POST", `/api/sessions/${S.session.id}/handoff`, { tier: Number(v.tier), task: v.task });
  toast("Sub-session started");
  await refresh();
});

function setView(v) {
  S.view = v;
  S.connShown = false;
  try { localStorage.setItem("cw.view", v); } catch { /* ignore */ }
  touchView();
  if (v === "chat") { loadFeed().then(render).catch((e) => toast(e.message)); scrollFeed(true); }
  if (v === "connectors") loadFeed().then(render).catch((e) => toast(e.message));
  if (v === "sessions" && !S.outside) loadOutside(false);
  render();
}
document.querySelectorAll(".tab").forEach((b) => { b.onclick = () => setView(b.dataset.view); });

// ---------- transcript export (src/export.ts) ----------
const exportUrl = (id, format) => `/api/sessions/${id}/export?format=${format}&token=${encodeURIComponent(window.CW.token)}`;
$("cv-export").onclick = () => guard(async () => {
  if (!S.projectId) return toast("Choose a project first.");
  const cs = await ensureChatSession(); // the chat this project continues (its latest session)
  const d = $("dlg");
  $("dlg-title").textContent = `Export “${cs.title}”`;
  $("dlg-body").replaceChildren(
    h("p", { class: "muted small-text" }, "Markdown is for reading or pasting into a PR or doc. JSON has everything kept about the chat: turns, tokens, routing and costs."),
    h("div", { class: "row-actions" },
      h("a", { class: "btn primary", href: exportUrl(cs.id, "md"), download: "", onclick: () => setTimeout(() => d.close(), 0) }, "Markdown (.md)"),
      h("a", { class: "btn", href: exportUrl(cs.id, "json"), download: "", onclick: () => setTimeout(() => d.close(), 0) }, "JSON (.json)")));
  d.showModal();
});

// ---------- side-by-side compare (manager.compare) ----------
// Same prompt to 2 or 3 models at once, read-only, answers in columns. Each run's cost counts like any other.
function cmpModelSelect(value) {
  const sel = h("select", { class: "cmp-model" },
    h("option", { value: "" }, "(none)"),
    h("optgroup", { label: "Claude" }, ...TIERS.map((t, i) => h("option", { value: String(i) }, t))),
    h("option", { value: "ext:pick" }, "Other model…"));
  sel.value = value;
  sel.onchange = () => {
    if (sel.value !== "ext:pick") return;
    sel.value = "";
    openModelPicker(null, async (m) => {
      sel.append(h("option", { value: `ext:${m.id}` }, m.name));
      sel.value = `ext:${m.id}`;
    }).catch((e) => toast(e.message));
  };
  return sel;
}
function openCompare() {
  if (!S.projectId) return toast("Choose a project first.");
  const d = $("cmp");
  const prompt = h("textarea", { rows: 3, placeholder: "What should the models answer?" });
  prompt.value = $("cv-msg").value.trim();
  const sels = [cmpModelSelect("1"), cmpModelSelect("2"), cmpModelSelect("")];
  const effort = h("select", {}, ...EFFORTS.map((e) => h("option", { value: e, selected: e === "medium" }, e)));
  const ctx = h("input", { type: "checkbox", checked: true });
  const out = h("div", { class: "cmp-cols" });
  const run = h("button", { type: "button", class: "btn primary" }, "Run");
  run.onclick = () => guard(async () => {
    const models = sels.map((x) => x.value).filter(Boolean);
    if (models.length < 2) throw new Error("Pick at least 2 models.");
    if (new Set(models).size !== models.length) throw new Error("Pick different models.");
    const cs = await ensureChatSession();
    run.disabled = true;
    try {
      const r = await api("POST", `/api/sessions/${cs.id}/compare`, { text: prompt.value, models, effort: effort.value, context: ctx.checked });
      await pollCompare(r.group, out, cs);
    } finally { run.disabled = false; }
  });
  $("cmp-body").replaceChildren(
    h("label", { class: "cmp-label" }, "Prompt", prompt),
    h("div", { class: "cmp-opts" },
      ...sels.map((x, i) => h("label", {}, `Model ${"ABC"[i]}`, x)),
      h("label", {}, "Effort (Claude)", effort),
      h("label", { class: "cmp-ctx" }, ctx, " include this chat's recent messages"),
      run),
    h("p", { class: "muted small-text" }, "Runs read-only: Claude can read the project but not change it; other models have no tools. Each answer's cost counts toward your spend and caps."),
    out);
  d.showModal();
  prompt.focus();
}
async function pollCompare(group, out, cs) {
  const md = (t) => h("div", { class: "cmp-text" }, t);
  for (let i = 0; i < 1200; i++) {
    const g = await api("GET", `/api/compare/${group}`);
    out.replaceChildren(...g.columns.map((c) => h("div", { class: "cmp-col" },
      h("div", { class: "cmp-col-head" }, h("strong", {}, c.label),
        h("span", { class: "muted small-text" }, c.status === "running" ? " · working…" : ` · ${c.seconds ?? "?"}s · ${usd(c.costUSD)}`)),
      c.error ? h("div", { class: "send-error" }, c.error) : null,
      md(c.text || (c.status === "running" ? "" : "(no answer)")),
      c.status === "running" ? null : h("button", { type: "button", class: "btn small", onclick: () => guard(async () => {
        if (c.external) await api("POST", `/api/sessions/${cs.id}/external`, { model: c.model });
        else await api("POST", `/api/sessions/${cs.id}/pin`, { tier: c.tier });
        $("cmp").close();
        toast(`This chat now uses ${c.label}. Set the model back to Auto to let the router choose again.`);
        await refresh();
      }) }, `Use ${c.label} for this chat`))));
    if (g.done) { await refresh(); return; }
    await new Promise((r) => setTimeout(r, 800));
  }
}
$("cv-compare").onclick = openCompare;
$("cmp-close").onclick = () => $("cmp").close();

// ---------- desktop notifications (desktop/shell.cjs) ----------
// Only in the desktop app, and only while its window isn't in front: a reply finished, a turn
// stopped, or a question card is waiting. Each one once. Spend-cap alerts come from the "alert" event.
const noticed = new Set();
function desktopNotices(before, now) {
  if (!window.cwDesktop?.notify || !before) return; // the first load only sets the baseline
  const away = document.hidden || !document.hasFocus();
  const was = new Map(before.sessions.map((x) => [x.id, x]));
  for (const s of now.sessions) {
    const prev = was.get(s.id);
    const items = [];
    if (s.asking && !prev?.asking) items.push([`ask:${s.id}:${s.turns.length}`, `Claude is waiting for you in ${projName(s.projectId)}`, `${s.title}: a question needs an answer.`]);
    const a = s.attention;
    if (a && (!prev?.attention || prev.attention.at !== a.at)) {
      items.push([`att:${s.id}:${a.at}`, a.kind === "stopped" ? `Stopped in ${projName(s.projectId)}` : `Claude finished in ${projName(s.projectId)}`, `${s.title}: ${a.preview || ""}`]);
    }
    for (const [key, title, body] of items) {
      if (noticed.has(key)) continue;
      noticed.add(key);
      if (away) window.cwDesktop.notify({ title, body, sessionId: s.id, projectId: s.projectId });
    }
  }
}
if (window.cwDesktop?.onFocusComposer) {
  window.cwDesktop.onFocusComposer(() => { if (S.view !== "chat") setView("chat"); requestAnimationFrame(() => $("cv-msg").focus()); });
  window.cwDesktop.onOpenSession(({ sessionId, projectId }) => guard(async () => {
    if (projectId && projectId !== S.projectId) chooseProject(projectId);
    await api("POST", `/api/sessions/${sessionId}/chat`);
    S.chatSessions[projectId ?? S.projectId] = sessionId;
    setView("chat");
    await refresh();
    scrollFeed(true);
  }));
}

// ---------- unified chat ----------
// One chat for every project. "@name" in a message sends it to that project; with no @ it goes to
// the project chosen last (S.projectId). Each project keeps its own Claude session underneath.
async function loadFeed() {
  const f = await api("GET", "/api/feed");
  S.feed = f.messages;
  S.chatSessions = f.chatSessions;
}
const projName = (id) => S.state?.projects.find((p) => p.id === id)?.name ?? "removed project";
function projHue(id) { let x = 0; for (const c of String(id)) x = (x * 31 + c.charCodeAt(0)) % 360; return x; }
const projTag = (id) => !id ? null : h("span", { class: "ptag", style: `--h:${projHue(id)}` }, projName(id));
const chatSessionOf = (projectId) => S.state?.sessions.find((x) => x.id === S.chatSessions[projectId]) ?? null;

function scrollFeed(force) {
  const f = $("feed");
  const atBottom = f.scrollHeight - f.scrollTop - f.clientHeight < 60;
  if (force || atBottom) requestAnimationFrame(() => { f.scrollTop = f.scrollHeight; });
}

function renderChatView() {
  const st = S.state;
  const p = st.projects.find((x) => x.id === S.projectId) ?? null;
  const cs = p ? chatSessionOf(p.id) : null;
  $("cv-project").replaceChildren(p ? projTag(p.id) : h("span", { class: "muted" }, "Choose a project"), h("span", { "aria-hidden": "true" }, " ▾"));
  $("cv-session").textContent = cs ? `· ${cs.title}` : p ? (st.sessions.some((x) => x.projectId === p.id && !x.parentId) ? "· continues your latest conversation" : "· new conversation") : "";
  $("cv-session").title = cs ? `Last routing decision: ${cs.lastReason}` : "";
  $("cv-new").disabled = !p;
  const running = cs?.status === "running";
  noteModelChange(cs);
  fillModelSelect($("cv-model"), cs, p);
  fillEffortSelect($("cv-effort"), cs, p);
  applyFlash($("cv-model"), S.flashModel, cs);
  applyFlash($("cv-effort"), S.flashEffort, cs);
  $("cv-model").dataset.tier = cs && !cs.external && cs.turns.length ? String(cs.router.tier) : "";
  $("cv-cost").textContent = p ? usd(cs?.costUSD ?? 0) : "";
  renderPlanChip();
  renderCapsChip(cs);
  loadExt();
  renderFeed();
  markChatSeen();
  const n = st.projects.length;
  $("cv-hint").textContent = !n ? "Add a project first (Settings › GitHub, GitLab & repos › Clone & add, or + Add a folder in the project menu at the top)."
    : p ? `To ${p.name}${running ? " (busy: @ another project to use it meanwhile)" : ""} · type @ to switch project`
    : "Start with @ and a project name, e.g. @" + st.projects[0].name + " what changed this week?";
}

// Claude plan usage (Max/Pro sign-in): the window closest to its limit, from Claude Code's own reports.
// Hidden until Claude has reported some (API keys never do). Read-only: Auto doesn't act on it yet.
const PLAN_WINDOWS = { five_hour: "5-hour window", seven_day: "Weekly", seven_day_opus: "Weekly, Opus", seven_day_sonnet: "Weekly, Sonnet", seven_day_overage_included: "Weekly, with extra usage", overage: "Extra usage", plan: "Plan" };
function planLevel(w) {
  if (w.status === "rejected") return "bad";
  return w.status === "allowed_warning" || (w.pct ?? 0) >= 70 ? "warn" : "ok";
}
function planWindowText(w) {
  const used = w.status === "rejected" ? "limit reached" : w.pct != null ? `${Math.round(w.pct)}% used` : w.status === "allowed_warning" ? "near its limit" : "OK";
  const reset = w.resetsAt ? `, resets ${new Date(w.resetsAt).toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" })}` : "";
  return `${PLAN_WINDOWS[w.kind] ?? w.kind}: ${used}${reset}`;
}
function renderPlanChip() {
  const el = $("cv-plan");
  const plan = S.state?.plan;
  if (!plan) { el.classList.add("hidden"); return; }
  const t = plan.tightest;
  const value = t.status === "rejected" ? "limit" : t.pct != null ? `${Math.round(t.pct)}%` : t.status === "allowed_warning" ? "near limit" : "OK";
  el.replaceChildren(h("span", { class: "plan-word" }, "plan "), value); // the word drops on phones
  el.className = `cv-plan small-text plan-${planLevel(t)}`;
  el.title = `Claude plan usage, as Claude Code last reported it:\n${plan.windows.map(planWindowText).join("\n")}`;
  el.onclick = () => toast(el.title.replace(/:\n/, ": ").replace(/\n/g, " · "), 8_000); // phones have no hover
}

// Spend caps (src/caps.ts): one chip with the fuller of today's and this chat's meters. Hidden when no cap is set.
const usd2 = (n) => "$" + (n ?? 0).toFixed(2);
function capMeters(cs) {
  const c = S.state?.caps;
  if (!c) return [];
  const out = [];
  if (c.daily) out.push({ name: "Today", spent: c.daily.spentUSD, cap: c.daily.capUSD });
  const per = c.caps.sessionUSD;
  if (per > 0 && cs) out.push({ name: "This chat", spent: cs.costUSD ?? 0, cap: per });
  return out.map((m) => ({ ...m, f: m.spent / m.cap }));
}
function renderCapsChip(cs) {
  const el = $("cv-caps");
  const ms = capMeters(cs);
  if (!ms.length) { el.classList.add("hidden"); return; }
  const top = ms.reduce((a, b) => (b.f > a.f ? b : a));
  const level = top.f >= 1 ? "bad" : top.f >= 0.8 ? "warn" : "ok";
  el.replaceChildren(h("span", { class: "plan-word" }, `${top.name.toLowerCase()} `), `${usd2(top.spent)} / ${usd2(top.cap)}`);
  el.className = `cv-plan cv-caps small-text plan-${level}`;
  const what = S.state.caps.caps.onHit === "cheaper" ? "Auto moves to Haiku" : "new messages pause";
  el.title = `Spend caps (at 100% ${what}):\n${ms.map((m) => `${m.name}: ${usd2(m.spent)} of ${usd2(m.cap)} (${Math.round(m.f * 100)}%)`).join("\n")}\nChange them under Settings › Model & effort.`;
  el.onclick = () => toast(el.title.replace(/:\n/, ": ").replace(/\n/g, " · "), 8_000);
}
function fillCapInputs() {
  const c = S.state?.ui?.caps;
  if (!c) return;
  for (const [id, v] of [["cap-daily", c.dailyUSD], ["cap-session", c.sessionUSD], ["cap-onhit", c.onHit]]) if (document.activeElement !== $(id)) $(id).value = String(v);
}
async function saveCaps() {
  const num = (id) => Math.max(0, Number($(id).value) || 0);
  await api("POST", "/api/ui", { caps: { dailyUSD: num("cap-daily"), sessionUSD: num("cap-session"), onHit: $("cap-onhit").value } });
  await refresh();
  const c = S.state.ui.caps;
  toast(c.dailyUSD || c.sessionUSD ? `Spend caps: ${c.dailyUSD ? `${usd2(c.dailyUSD)} a day` : "no daily cap"}, ${c.sessionUSD ? `${usd2(c.sessionUSD)} a chat` : "no per-chat cap"}; at the cap ${c.onHit === "cheaper" ? "Auto uses Haiku" : "messages pause"}` : "Spend caps off");
}
for (const id of ["cap-daily", "cap-session", "cap-onhit"]) $(id).onchange = () => guard(saveCaps);

// Settings › Model & effort: the pickers and the spend line for the project's chat.
function renderModelSettings(p, cs) {
  const st = S.state;
  fillModelSelect($("set-model"), cs, p);
  fillEffortSelect($("set-effort"), cs, p);
  fillDefaultSelects();
  fillCapInputs();
  const spent = p ? st.spend.byProject[p.id]?.total ?? 0 : 0;
  const budget = p?.policy.budgetUSD;
  const row = (label, value, note) => h("div", { class: "bill-row" }, h("span", {}, label), h("strong", {}, value), note ? h("span", { class: "muted small-text" }, note) : h("span"));
  $("cv-costs").replaceChildren(
    p ? row("This chat", usd(cs?.costUSD ?? 0), cs?.external ? `now on ${cs.external.label}${cs.external.agent ? " (agent)" : " (chat only)"}` : cs && cs.status !== "running" && cs.turns.length ? `now on ${TIERS[cs.router.tier]} ${cs.router.effort}` : "") : "",
    p ? row(`${p.name}, all time`, usd(spent), budget ? `budget ${usd(budget)} a month` : "no budget cap") : "",
    row("All projects, all time", usd(st.spend.total), ""),
    st.hosted ? row("This month (hosted)", usd(st.hosted.monthSpend), `cap ${usd(st.hosted.monthlyBudgetUSD)}`) : "");
}

// ---------- Model and effort dropdowns: above the chat, in Settings › Model & effort, and in Sessions ----------
// Both chat pickers act on the project's chat session. "Other models" come from OpenRouter, behind one entry
// that opens the searchable picker.
const EFFORTS = ["low", "medium", "high", "xhigh", "max"];
function loadExt() {
  if (S.ext || S.extLoading) return;
  S.extLoading = true;
  api("GET", "/api/models/external")
    .then((r) => { S.ext = r; render(); })
    .catch(() => { S.ext = { configured: false, models: [] }; })
    .finally(() => { S.extLoading = false; });
}
// Other models stay collapsed: one "Other models…" entry opens the searchable picker. The model in use, if it is
// one of them, is listed too so the dropdown can show it. Returns options, not a group, so no header shows.
function extGroup(current) {
  const opts = [];
  if (current) opts.push(h("option", { value: `ext:${current.model}` }, current.label));
  opts.push(h("option", { value: "ext:pick" }, S.ext && !S.ext.configured ? "Set up other models…" : "Other models…"));
  return opts;
}
function fillModelSelect(sel, cs, p) {
  sel.disabled = !p;
  if (document.activeElement === sel) return;
  const arrow = sel.id === "cv-model" ? ({ up: "↑ ", down: "↓ " }[flashOf(S.flashModel, cs)] ?? "") : "";
  const auto = !cs?.external && cs?.router.pinned == null && cs?.turns.length ? `${arrow}${TIERS[cs.router.tier]} · auto` : "Auto";
  sel.replaceChildren(
    h("optgroup", { label: "Claude" }, h("option", { value: "off" }, auto), ...TIERS.map((t, i) => h("option", { value: String(i) }, t))),
    ...extGroup(cs?.external));
  sel.value = cs?.external ? `ext:${cs.external.model}` : cs?.router.pinned == null ? "off" : String(cs.router.pinned);
}
function fillEffortSelect(sel, cs, p) {
  sel.disabled = !p || Boolean(cs?.external);
  if (document.activeElement === sel) return;
  const arrow = sel.id === "cv-effort" ? ({ up: "↑ ", down: "↓ " }[flashOf(S.flashEffort, cs)] ?? "") : "";
  const auto = !cs?.effortPin && cs?.turns.length && !cs.external ? `${arrow}${cs.router.effort} · auto` : "Auto effort";
  sel.replaceChildren(h("option", { value: "auto" }, auto), ...EFFORTS.map((e) => h("option", { value: e }, e)));
  sel.value = cs?.effortPin ?? "auto";
}
async function chooseChatModel(sel) {
  const v = sel.value;
  sel.blur();
  const cs = await ensureChatSession();
  if (v === "ext:pick") { render(); return openModelPicker(cs); }
  await setSessionModel(cs, v);
  toast(v === "off" ? "Model: Auto (the router picks per message)" : v.startsWith("ext:") ? `${projName(S.projectId)} chat: ${sel.selectedOptions[0]?.textContent}. Pick Auto to go back to Claude.` : `Model: ${TIERS[Number(v)]} for ${projName(S.projectId)} until you set Auto`);
  await refresh();
}
/** v: "off" (Auto), "0".."3" (pin a Claude tier) or "ext:<openrouter id>". */
async function setSessionModel(s, v) {
  if (v.startsWith("ext:")) return api("POST", `/api/sessions/${s.id}/external`, { model: v.slice(4) });
  if (s.external) await api("POST", `/api/sessions/${s.id}/external`, { model: null });
  await api("POST", `/api/sessions/${s.id}/pin`, { tier: v === "off" ? null : Number(v) });
}
async function chooseChatEffort(sel) {
  const v = sel.value;
  sel.blur();
  const cs = await ensureChatSession();
  await api("POST", `/api/sessions/${cs.id}/effort`, { effort: v });
  toast(v === "auto" ? "Effort: Auto" : `Effort: ${v} for ${projName(S.projectId)} until you set Auto`);
  await refresh();
}
// Global default for new chats (all projects): stored on the server, applied when a session is created.
const defaults = () => S.state?.ui?.defaults ?? { tier: null, effort: null, external: null };
function defaultLabel() {
  const d = defaults();
  if (d.external) return d.external.label;
  if (d.tier === null && !d.effort) return null;
  return [d.tier === null ? "Auto" : TIERS[d.tier], d.effort ? `${d.effort} effort` : null].filter(Boolean).join(", ");
}
function fillDefaultSelects() {
  const d = defaults();
  const ms = $("def-model"), ef = $("def-effort");
  if (document.activeElement !== ms) {
    ms.replaceChildren(
      h("optgroup", { label: "Claude" }, h("option", { value: "off" }, "Auto"), ...TIERS.map((t, i) => h("option", { value: String(i) }, t))),
      ...extGroup(d.external ? { model: d.external.model, label: d.external.label } : null));
    ms.value = d.external ? `ext:${d.external.model}` : d.tier === null ? "off" : String(d.tier);
  }
  ef.disabled = Boolean(d.external);
  if (document.activeElement !== ef) {
    ef.replaceChildren(h("option", { value: "auto" }, "Auto effort"), ...EFFORTS.map((e) => h("option", { value: e }, e)));
    ef.value = d.effort ?? "auto";
  }
}
async function saveDefaults(changed) {
  const ms = $("def-model");
  changed.blur();
  if (ms.value === "ext:pick") {
    fillDefaultSelects();
    return openModelPicker(null, async (m) => { await api("POST", "/api/ui", { defaults: { model: `ext:${m.id}`, effort: "auto" } }); toast(`Default for new chats: ${m.name}`); await refresh(); });
  }
  await api("POST", "/api/ui", { defaults: { model: ms.value, effort: $("def-effort").value } });
  await refresh();
  toast(defaultLabel() ? `New chats in every project start on ${defaultLabel()}` : "New chats start on Auto");
}
for (const id of ["def-model", "def-effort"]) $(id).onchange = (e) => guard(() => saveDefaults(e.target));
for (const id of ["cv-model", "set-model"]) $(id).onchange = (e) => guard(() => chooseChatModel(e.target));
for (const id of ["cv-effort", "set-effort"]) $(id).onchange = (e) => guard(() => chooseChatEffort(e.target));

// Question cards from agent mode: spend, run a command, apply changes. One press answers it.
function askCard(m, sessionId) {
  const a = m.ask;
  const done = a.answer ? h("div", { class: "muted small-text" }, a.answer === "expired" ? "No longer waiting (the turn ended or the app restarted)." : `You chose: ${a.options.find((o) => o.id === a.answer)?.label ?? a.answer}`) : null;
  const buttons = a.answer ? null : h("div", { class: "opts" }, ...a.options.map((o, i) => h("button", {
    class: `btn${i === 0 ? " primary" : ""}`,
    onclick: (ev) => guard(async () => {
      ev.target.disabled = true;
      await api("POST", `/api/sessions/${sessionId}/answer`, { askId: a.id, option: o.id });
      await refresh();
    }),
  }, o.label)));
  return h("div", { class: `ask-card ask-${a.kind}${a.answer ? " answered" : ""}` }, h("div", { class: "ask-text" }, m.text), buttons, done);
}

function renderFeed() {
  const feed = $("feed");
  const atBottom = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 60;
  const running = new Map(S.state.sessions.filter((x) => x.status === "running").map((x) => [x.id, x]));
  const kids = [];
  let lastProject = null;
  // The reply that is still streaming for each running session (hide it while empty; the progress line stands in).
  const live = new Set();
  for (const sid of running.keys()) { const m = [...S.feed].reverse().find((x) => x.sessionId === sid && x.role === "assistant"); if (m) live.add(m); }
  for (const m of S.feed) {
    if (m.role === "user" && m.projectId !== lastProject) kids.push(h("div", { class: "proj-divider" }, h("span", {}, lastProject ? "now in " : "", projTag(m.projectId))));
    if (m.role === "user") lastProject = m.projectId;
    if (m.role === "system" && m.ask) { kids.push(h("div", { class: "msg system ask" }, projTag(m.projectId), " ", askCard(m, m.sessionId))); continue; }
    if (m.role === "system" && m.switch) { kids.push(switchMark(m, true)); continue; }
    if (m.role === "system") { kids.push(h("div", { class: "msg system" }, projTag(m.projectId), " ", m.text)); continue; }
    const streaming = live.has(m);
    if (m.role === "assistant" && !m.text && !m.steps?.length && streaming) continue;
    const meta = m.role === "assistant"
      ? h("div", { class: "meta" }, projTag(m.projectId),
          m.model ? h("span", { class: "tier ext" }, m.model) : m.tier !== undefined ? h("span", { class: `tier t${m.tier}` }, TIERS[m.tier]) : null,
          m.effort ? h("span", {}, m.effort) : null,
          typeof m.costUSD === "number" ? h("span", {}, usd(m.costUSD)) : null)
      : null;
    kids.push(h("div", { class: `msg ${m.role}${m.pending ? " pending" : ""}` }, meta,
      m.role === "assistant" && m.steps?.length ? h("details", { class: "steps", open: streaming ? "" : null },
        h("summary", {}, `${m.steps.length} step${m.steps.length === 1 ? "" : "s"}`), h("ol", {}, ...m.steps.map((t) => h("li", {}, t)))) : null,
      m.text || (m.role === "assistant" && !streaming && !m.steps?.length ? "(no reply)" : ""),
      m.attachments?.length ? attachmentList(m.attachments) : null));
  }
  if (!S.feed.length) kids.push(h("div", { class: "muted empty-help" }, S.state.mode === "demo"
    ? "Demo mode: replies are simulated. Try \"@payments-api rotate the JWT keys\", then \"@marketing-site fix a typo\", and watch the model and cost on each reply."
    : "One chat for all your projects. Start a message with @ and a project name; the next messages stay on that project until you @ another one."));
  feed.replaceChildren(...kids);
  if (atBottom) feed.scrollTop = feed.scrollHeight;
}

// ---------- "Claude is working" status ----------
// Always on screen while anything runs: a pill in the top bar (every tab), the browser tab title,
// and a bar above the chat box with the current step, time and Stop for each running chat.
const runningSessions = () => (S.state?.sessions ?? []).filter((x) => x.status === "running" && !x.parentId);
const progressOf = (s) => S.feedProgress?.[s.id] || s.progress || { phase: "thinking", since: s.updatedAt };
function lastStepOf(s) {
  const m = [...S.feed].reverse().find((x) => x.sessionId === s.id && x.role === "assistant");
  return m?.steps?.length ? { n: m.steps.length, text: m.steps[m.steps.length - 1] } : null;
}
function renderWorkStatus() {
  const run = runningSessions();
  const pill = $("work-status");
  pill.classList.toggle("hidden", !run.length);
  if (run.length) {
    pill.replaceChildren(h("span", { class: "spinner", "aria-hidden": "true" }),
      run.length === 1 ? ` Working in ${projName(run[0].projectId)}` : ` ${run.length} working`);
  }
  document.title = run.length ? `● Working · claudeWrapper` : "claudeWrapper";
  const bar = $("cv-status");
  if (S.view !== "chat") return;
  bar.classList.toggle("hidden", !run.length);
  bar.replaceChildren(...run.map((s) => {
    const step = lastStepOf(s);
    return h("div", { class: "cv-status-row" },
      h("span", { class: "spinner", "aria-hidden": "true" }),
      projTag(s.projectId),
      h("span", { class: "ptext" }, progressText(progressOf(s))),
      step ? h("span", { class: "muted small-text pstep", title: step.text }, `Step ${step.n}: ${step.text}`) : null,
      h("button", { class: "btn small danger", type: "button", title: "Stop this turn. Nothing already done is undone", onclick: () => guard(async () => {
        await api("POST", `/api/sessions/${s.id}/stop`);
        await refresh();
      }) }, "Stop"));
  }));
}
$("work-status").onclick = () => {
  const s = runningSessions()[0];
  if (s && S.projectId !== s.projectId && runningSessions().every((x) => x.projectId !== S.projectId)) chooseProject(s.projectId);
  if (S.view !== "chat") setView("chat"); else scrollFeed(true);
};
setInterval(() => {
  document.querySelectorAll("#cv-status .cv-status-row").forEach((el, i) => {
    const s = runningSessions()[i];
    if (s) el.querySelector(".ptext").textContent = progressText(progressOf(s));
  });
}, 1000);

function feedAppend(sessionId, fn) {
  if (S.view !== "chat" || !Object.values(S.chatSessions).includes(sessionId)) return;
  const m = [...S.feed].reverse().find((x) => x.sessionId === sessionId && x.role === "assistant");
  if (m) { fn(m); renderFeed(); }
}
function feedProgress(d) {
  (S.feedProgress ??= {})[d.sessionId] = d;
  const s = S.state?.sessions.find((x) => x.id === d.sessionId);
  if (s && s.status !== "running") { s.status = "running"; if (S.view === "chat") renderChatView(); }
  renderWorkStatus();
}

$("cv-project").onclick = (e) => { e.stopPropagation(); openPicker(); };
$("cv-new").onclick = () => guard(async () => {
  if (!S.projectId) return;
  await api("POST", "/api/chat/session", { projectId: S.projectId, fresh: true });
  toast(`New chat in ${projName(S.projectId)}. The old one is under Sessions.`);
  await refresh();
  $("cv-msg").focus();
});
async function ensureChatSession() {
  let cs = chatSessionOf(S.projectId);
  if (!cs) { cs = await api("POST", "/api/chat/session", { projectId: S.projectId }); S.chatSessions[S.projectId] = cs.id; }
  return cs;
}
// Venice-style picker for non-Claude models: search, grouped by company, price per 1M tokens.
async function openModelPicker(cs, onPick) {
  const r = await api("GET", "/api/models/external");
  const d = $("dlg");
  $("dlg-title").textContent = "Other models";
  if (!r.configured) {
    $("dlg-body").replaceChildren(
      h("p", {}, "Other models (GPT, Gemini, Llama, Grok, DeepSeek and more) come through OpenRouter, and need an OpenRouter key."),
      window.CW.mode === "hosted"
        ? h("p", {}, "Hosted: in PowerShell, in the claudeWrapper folder, run ", h("code", {}, "npx wrangler secret put OPENROUTER_API_KEY"), ", paste the key, then reload this page in a minute.")
        : h("p", {}, "On this PC: in PowerShell run ", h("code", {}, '[Environment]::SetEnvironmentVariable("OPENROUTER_API_KEY", "<key>", "User")'), ", then restart the app."),
      h("p", { class: "muted small-text" }, "The app never saves the key or passes it to Claude. Chats with other models have no tools: they can't see or change your files."));
    return d.showModal();
  }
  const search = h("input", { type: "search", placeholder: "Search models, e.g. gpt, gemini, llama", autocomplete: "off" });
  const list = h("div", { class: "model-list" });
  const price = (n) => (n === 0 ? "free" : `$${n < 1 ? n.toFixed(2) : n.toFixed(n < 10 ? 2 : 0)}`);
  const ctx = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1).replace(/\.0$/, "")}M` : `${Math.round(n / 1000)}K`);
  const draw = () => {
    const q = search.value.trim().toLowerCase();
    const ms = r.models.filter((m) => (q ? `${m.name} ${m.id}`.toLowerCase().includes(q) : m.featured)).slice(0, 150);
    const groups = new Map();
    for (const m of ms) { if (!groups.has(m.provider)) groups.set(m.provider, []); groups.get(m.provider).push(m); }
    list.replaceChildren(...(ms.length ? [...groups].flatMap(([prov, rows]) => [
      h("div", { class: "model-group" }, prov),
      ...rows.map((m) => h("button", { type: "button", class: `model-row${cs?.external?.model === m.id ? " current" : ""}`, onclick: () => guard(async () => {
        if (onPick) { d.close(); return onPick(m); }
        await api("POST", `/api/sessions/${cs.id}/external`, { model: m.id });
        d.close();
        toast(S.state.agent && m.supportsTools ? `${projName(cs.projectId)}: ${m.name} in agent mode. It asks before commands and spending.` : `${projName(cs.projectId)} chat: ${m.name} (chat only, no tools). Pick Auto to go back to Claude.`);
        await refresh();
      }) }, h("span", { class: "model-name" }, m.name, S.state.agent && m.supportsTools ? h("span", { class: "badge agent", title: "Can work on files in a scratch copy, with your permission" }, " agent") : null), h("span", { class: "muted small-text" }, `${price(m.inPerM)} in · ${price(m.outPerM)} out per 1M · ${ctx(m.contextLength)} context`))),
    ]) : [h("p", { class: "muted" }, q ? "No model matches." : "No models listed.")]));
  };
  search.addEventListener("input", draw);
  draw();
  $("dlg-body").replaceChildren(search, list,
    r.error ? h("p", { class: "send-error" }, r.error) : "",
    h("p", { class: "muted small-text" }, S.state.agent
      ? `Models marked agent work on a scratch copy of the project: they read and edit files, ask before running commands, and ask before spending (caps ${usd(S.state.agent.caps.perSessionUSD)} per chat, ${usd(S.state.agent.caps.perDayUSD)} per day; ${usd(S.state.agent.spentToday)} spent today). You press Apply to bring changes into your folder. Security and schema work stays with Claude. Others are chat only.`
      : "Chat only: no tools, no files, no Auto or security floor. Claude is told what was said here when you switch back. Costs count toward your budgets."));
  d.showModal();
  search.focus();
}

$("cv-composer").onsubmit = (e) => {
  e.preventDefault();
  const box = $("cv-msg");
  const text = box.value.trim();
  if (S.uploading) { toast("Still uploading an attachment…"); return; }
  const files = S.pendingFiles ?? [];
  if (!text && !files.length) return;
  const err = $("cv-error");
  err.classList.add("hidden");
  closeMention();
  box.value = "";
  const optimistic = { role: "user", text, pending: true, at: new Date().toISOString(), projectId: S.projectId ?? "", attachments: files };
  S.pendingFiles = [];
  renderPendingFiles();
  S.feed.push(optimistic);
  renderFeed();
  scrollFeed(true);
  api("POST", "/api/chat/send", { text, projectId: S.projectId, attachments: files.map((f) => f.id) })
    .then((r) => {
      if (r.switched) {
        S.feed = S.feed.filter((m) => m !== optimistic);
        if (r.projectId !== S.projectId) chooseProject(r.projectId);
        S.chatSessions[r.projectId] = r.sessionId;
        toast(`Now talking to ${projName(r.projectId)}`);
        scheduleRefresh();
        return;
      }
      optimistic.projectId = r.projectId;
      optimistic.text = r.text;
      if (r.projectId !== S.projectId) chooseProject(r.projectId); // @mention moved the chat
      S.chatSessions[r.projectId] = r.sessionId;
      scheduleRefresh();
    })
    .catch((x) => {
      S.feed = S.feed.filter((m) => m !== optimistic);
      box.value = text;
      S.pendingFiles = files; // keep them for the retry
      renderPendingFiles();
      renderFeed();
      err.replaceChildren(h("strong", {}, "Not sent: "), x.message);
      err.classList.remove("hidden");
      scheduleRefresh(); // a spend cap may be why: bring the meter up to date
    });
};

// ---------- attachments (src/attachments.ts) ----------
// Upload each file as soon as it's picked, pasted or dropped; the message then carries their ids.
const fileUrl = (a) => `/api/attachments/${a.id}?token=${encodeURIComponent(window.CW.token)}`;
const kb = (n) => n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`;
function attachmentList(list) {
  return h("div", { class: "att-list" }, ...list.map((a) => a.kind === "image"
    ? h("a", { class: "att-thumb", href: fileUrl(a), target: "_blank", rel: "noopener", title: `${a.name} (${kb(a.size)})` }, h("img", { src: fileUrl(a), alt: a.name, loading: "lazy" }))
    : h("a", { class: "att-chip", href: fileUrl(a), title: `Download ${a.name}` }, a.kind === "pdf" ? "📄 " : "📝 ", a.name, h("span", { class: "muted" }, ` ${kb(a.size)}`))));
}
function renderPendingFiles() {
  const box = $("cv-files");
  const list = S.pendingFiles ?? [];
  box.classList.toggle("hidden", !list.length && !S.uploading);
  box.replaceChildren(...list.map((a) => h("span", { class: "att-chip" },
    a.kind === "image" ? h("img", { src: fileUrl(a), alt: "" }) : a.kind === "pdf" ? "📄 " : "📝 ", a.name,
    h("button", { type: "button", class: "att-x", "aria-label": `Remove ${a.name}`, title: "Remove", onclick: () => { S.pendingFiles = list.filter((x) => x !== a); renderPendingFiles(); } }, "×"))),
    S.uploading ? h("span", { class: "muted small-text" }, `Uploading ${S.uploading}…`) : "");
}
async function uploadFiles(fileList) {
  const files = [...fileList];
  if (!files.length) return;
  for (const f of files) {
    if ((S.pendingFiles ?? []).length >= 10) { toast("At most 10 attachments per message."); break; }
    S.uploading = f.name || "pasted image";
    renderPendingFiles();
    try {
      const res = await fetch("/api/attachments", { method: "POST", headers: { "x-cw-token": window.CW.token, "x-filename": encodeURIComponent(f.name || "pasted.png"), "content-type": "application/octet-stream" }, body: f });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || res.statusText);
      S.pendingFiles = [...(S.pendingFiles ?? []), data];
    } catch (e) {
      toast(e.message, 8_000);
    } finally {
      S.uploading = null;
      renderPendingFiles();
    }
  }
  $("cv-msg").focus();
}
$("cv-attach").onclick = () => $("cv-file").click();
$("cv-file").onchange = (e) => { void uploadFiles(e.target.files); e.target.value = ""; };
$("cv-msg").addEventListener("paste", (e) => {
  const files = [...(e.clipboardData?.files ?? [])];
  if (files.length) { e.preventDefault(); void uploadFiles(files); }
});
$("cv-composer").addEventListener("dragover", (e) => { if (e.dataTransfer?.types?.includes("Files")) { e.preventDefault(); $("cv-composer").classList.add("drop"); } });
$("cv-composer").addEventListener("dragleave", () => $("cv-composer").classList.remove("drop"));
$("cv-composer").addEventListener("drop", (e) => { $("cv-composer").classList.remove("drop"); if (e.dataTransfer?.files?.length) { e.preventDefault(); void uploadFiles(e.dataTransfer.files); } });

// "@" autocomplete: type @ and part of a name, pick with arrows + Enter/Tab, or click.
function mentionQuery() {
  const box = $("cv-msg");
  const before = box.value.slice(0, box.selectionStart);
  const m = before.match(/(^|[\s(\[{,;])@([\w.-]*)$/);
  return m ? { q: m[2].toLowerCase(), start: before.length - m[2].length - 1 } : null;
}
function closeMention() { $("mention-pop").classList.add("hidden"); S.mention = null; }
function renderMention() {
  const mq = mentionQuery();
  const pop = $("mention-pop");
  if (!mq || !S.state) return closeMention();
  const items = S.state.projects.filter((p) => !mq.q || p.name.toLowerCase().includes(mq.q) || (p.repo || "").toLowerCase().includes(mq.q))
    .sort((a, b) => Number(!a.name.toLowerCase().startsWith(mq.q)) - Number(!b.name.toLowerCase().startsWith(mq.q))).slice(0, 8);
  if (!items.length) return closeMention();
  S.mention = { ...mq, items, focus: Math.min(S.mention?.focus ?? 0, items.length - 1) };
  pop.replaceChildren(...items.map((p, i) => {
    const busy = S.state.sessions.some((x) => x.projectId === p.id && x.status === "running");
    return h("li", { role: "option", class: i === S.mention.focus ? "focus" : "", onmousedown: (e) => { e.preventDefault(); insertMention(p); } },
      projTag(p.id), busy ? h("span", { class: "muted small-text" }, " working…") : "", h("span", { class: "muted small-text" }, ` ${usd(S.state.spend.byProject[p.id]?.total ?? 0)}`));
  }));
  pop.classList.remove("hidden");
}
function insertMention(p) {
  const box = $("cv-msg");
  const { start } = S.mention;
  const end = box.selectionStart;
  box.value = `${box.value.slice(0, start)}@${p.name} ${box.value.slice(end)}`;
  const caret = start + p.name.length + 2;
  box.setSelectionRange(caret, caret);
  closeMention();
  box.focus();
}
$("cv-msg").addEventListener("input", renderMention);
$("cv-msg").addEventListener("blur", () => setTimeout(closeMention, 100));
$("cv-msg").addEventListener("keydown", (e) => {
  if (S.mention) {
    if (e.key === "ArrowDown") { e.preventDefault(); S.mention.focus = (S.mention.focus + 1) % S.mention.items.length; renderMention(); return; }
    if (e.key === "ArrowUp") { e.preventDefault(); S.mention.focus = (S.mention.focus - 1 + S.mention.items.length) % S.mention.items.length; renderMention(); return; }
    if (e.key === "Enter" || e.key === "Tab") { e.preventDefault(); insertMention(S.mention.items[S.mention.focus]); return; }
    if (e.key === "Escape") { e.preventDefault(); closeMention(); return; }
  }
  if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); $("cv-composer").requestSubmit(); }
});
// Ctrl+K (Cmd+K): jump to a project from anywhere.
document.addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") { e.preventDefault(); e.stopPropagation(); openPicker(); }
  if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === "f") { e.preventDefault(); setView("sessions"); requestAnimationFrame(() => { $("chat-search").focus(); $("chat-search").select(); }); }
});


// ---------- Outside the wrapper ----------
// Sessions run directly in Claude Code, Claude Code on the web or Cowork, and branches pushed to
// GitHub by them. Read-only: each row links to where the work lives (GitHub), or, for a Claude Code
// session on this computer, offers "Continue here" (same conversation, with its history) like the Sessions tab does.
const SRC = {
  "claude-web": ["Claude Code on the web", "A claude/ branch: Claude Code on the web or a project thread pushed it"],
  pushed: ["Pushed branch", "A branch pushed to GitHub from a computer (Claude Code in a terminal or the desktop app, or by hand)"],
  "claude-code": ["Claude Code", "A Claude Code session on your PC (terminal, desktop app or IDE)"],
  cowork: ["Cowork", "A Cowork task in the Claude desktop app on your PC"],
};
const CONTINUE_TIP = "Continue this session in the dashboard with model routing. Its earlier messages are shown, and it stays the same conversation: what you send here also shows in Claude Code (claude --resume), and what you add there shows here. Don't send from both at once.";
const VIA = { cli: "terminal", "claude-desktop": "desktop app", "claude-vscode": "VS Code", "sdk-ts": "SDK", "sdk-py": "SDK" };
async function loadOutside(fresh) {
  if (S.outsideLoading) return;
  S.outsideLoading = true;
  S.outsideError = null;
  try { S.outside = await api("GET", `/api/outside${fresh ? "?fresh=1" : ""}`); }
  catch (e) { S.outsideError = e.message; }
  finally { S.outsideLoading = false; }
  if (S.view === "sessions") { const p = S.state?.projects.find((x) => x.id === S.projectId); if (p) renderOutsideProject(p); }
}
function srcChip(src) { const [label, title] = SRC[src] ?? [src, ""]; return h("span", { class: `src src-${src}`, title }, label); }
function outsideRow(x, showProject) {
  const meta = [
    x.branch ? h("code", {}, x.branch) : null,
    x.aheadBy ? `${x.aheadBy} commit${x.aheadBy === 1 ? "" : "s"} ahead` : null,
    x.pr ? `PR #${x.pr.number}${x.pr.draft ? " (draft)" : ""}` : (x.source === "claude-web" || x.source === "pushed") ? "no PR yet" : null,
    x.via ? (VIA[x.via] ?? x.via) : null,
    ago(Date.parse(x.at)),
  ].filter(Boolean);
  const metaKids = meta.flatMap((m, i) => (i ? [" · ", m] : [m]));
  const actions = [];
  if (x.url) actions.push(h("a", { class: "btn small", href: x.url, target: "_blank", rel: "noopener noreferrer" }, x.pr ? "Open PR on GitHub" : "Compare on GitHub"));
  const hostedMode = S.state?.mode === "hosted";
  if (x.source === "claude-code" && x.sessionId && x.projectId && !hostedMode) {
    if (x.continuedIn) {
      actions.push(h("button", { class: "btn small", title: "Open the dashboard session that continues this one. Anything added in Claude Code since is pulled in.", onclick: () => guard(() => openInChat(x.projectId, x.continuedIn)) }, "Open here"));
    } else if (!x.continued) {
      actions.push(h("button", { class: "btn small", title: CONTINUE_TIP, onclick: () => guard(async () => {
        const s = await api("POST", "/api/sessions", { projectId: x.projectId, resumeFrom: x.sessionId, title: x.title.slice(0, 60) });
        x.continued = true;
        x.continuedIn = s.id;
        await refresh();
        await openInChat(x.projectId, s.id);
      }) }, "Continue here"));
    } else {
      actions.push(h("span", { class: "muted small-text" }, "continued here (copy)"));
    }
  }
  if (x.source === "claude-code" && x.sessionId && !x.projectId && !hostedMode) actions.push(h("span", { class: "muted small-text" }, "Add its folder as a project to continue it here"));
  // The hosted dashboard only has titles from cw sync; the conversation itself stays on the PC.
  if (hostedMode && (x.source === "claude-code" || x.source === "cowork")) actions.push(h("span", { class: "muted small-text", title: "Only titles, folders and times are sent from your PC. The conversation stays there, so continuing it needs the PC version of the dashboard." }, "To continue it, open the dashboard on your PC"));
  if (!hostedMode && x.source === "cowork") actions.push(h("span", { class: "muted small-text", title: "Cowork keeps its conversation inside the Claude desktop app's sandbox, where the dashboard can't resume it." }, "Continue it in the Claude desktop app"));
  return h("div", { class: "today-item" },
    h("div", { class: "ti-head" }, srcChip(x.source), showProject ? (x.projectId ? projTag(x.projectId) : h("span", { class: "muted small-text" }, "no project")) : null, h("span", { class: "ti-title" }, x.title)),
    x.detail ? h("div", { class: "ti-preview small-text" }, x.detail) : null,
    h("div", { class: "muted small-text" }, ...metaKids),
    actions.length ? h("div", { class: "row-actions" }, ...actions) : null);
}
function renderOutsideProject(p) {
  const box = $("outside-sessions");
  if (!p || !S.outside) { box.classList.add("hidden"); return; }
  // Claude Code sessions on this computer already have their own list above (with Continue).
  const local = S.state?.mode !== "hosted";
  const items = S.outside.items.filter((x) => x.projectId === p.id && !(local && x.source === "claude-code"));
  box.classList.toggle("hidden", items.length === 0);
  $("outside-proj-count").textContent = `(${items.length})`;
  $("outside-proj").replaceChildren(...items.slice(0, 50).map((x) => outsideRow(x, false)));
}

// Read state: a reply counts as read once you open it in the Chat tab (while the page is on screen)
// or in the Sessions tab.
function tzOffset() { return new Date().getTimezoneOffset(); }
const seenPosted = new Map(); // sessionId -> seenUpTo we already asked for, so re-renders don't repeat it
function markSeen(id) {
  const s = S.state?.sessions.find((x) => x.id === id);
  if (s && !s.attention) return;
  if (s) s.attention = null;
  api("POST", `/api/sessions/${id}/seen`).catch(() => undefined);
}
function markChatSeen() {
  if (document.visibilityState !== "visible" || S.view !== "chat") return;
  for (const sid of Object.values(S.chatSessions || {})) {
    const s = S.state?.sessions.find((x) => x.id === sid);
    const key = `${s?.attention?.kind}|${s?.attention?.at}`;
    if (!s?.attention || seenPosted.get(sid) === key) continue;
    seenPosted.set(sid, key);
    markSeen(sid);
  }
}
document.addEventListener("visibilitychange", () => { if (S.state) { markChatSeen(); if (document.visibilityState === "visible") touchView(); } });
async function openInChat(projectId, sessionId) {
  await api("POST", `/api/sessions/${sessionId}/chat`);
  markSeen(sessionId);
  chooseProject(projectId);
  setView("chat");
  await refresh();
  scrollFeed(true);
}
// ---------- live updates ----------
let pending = false;
function scheduleRefresh() {
  if (pending) return;
  pending = true;
  setTimeout(() => { pending = false; refresh().catch((e) => toast(e.message)); }, 150);
}
// ---------- sign-in status (live mode) ----------
async function checkAuth(fresh) {
  if (window.CW.mode !== "live") return;
  const pill = $("auth-pill");
  const banner = $("auth-banner");
  let a;
  try { a = await api("GET", `/api/auth${fresh ? "?fresh=1" : ""}`); }
  catch (e) { pill.className = "pill red"; pill.textContent = "Sign-in: couldn't check"; pill.title = e.message; return; }
  pill.classList.remove("hidden");
  if (a.loggedIn) {
    const viaKey = a.kind === "api-key" || a.kind === "auth-token";
    pill.className = `pill ${viaKey ? "demo" : "live"}`;
    pill.textContent = viaKey ? "Using API key" : a.kind === "subscription" ? "Signed in · Claude account" : "Signed in";
    pill.title = `Live sessions use ${a.using}.`;
  } else {
    pill.className = "pill red";
    pill.textContent = a.checked ? "Not signed in" : "Sign-in: couldn't check";
    pill.title = a.error || a.using;
  }
  const show = !a.loggedIn || a.fix.length > 0;
  banner.classList.toggle("hidden", !show);
  if (!show) return;
  const cmd = h("code", { class: "auth-cmd" }, a.loginCommand);
  banner.className = `auth-banner ${a.loggedIn ? "warn" : "bad"}`;
  banner.replaceChildren(
    h("div", { class: "auth-head" },
      h("strong", {}, a.loggedIn ? `Live sessions use ${a.using}.` : "Claude Code isn't signed in, so live sessions can't reach Claude."),
      h("span", { class: "row-actions" },
        // Desktop app (desktop/preload.cjs): open the sign-in window directly instead of a command to copy.
        !a.loggedIn && window.cwDesktop
          ? h("button", { class: "btn small", onclick: () => { window.cwDesktop.signIn(); toast("Sign-in window opened"); } }, "Sign in now")
          : h("button", { class: "btn small", onclick: () => guard(async () => { await navigator.clipboard.writeText(a.loginCommand); toast("Sign-in command copied"); }) }, "Copy sign-in command"),
        h("button", { class: "btn small primary", onclick: () => checkAuth(true) }, "Check again"))),
    a.error ? h("div", { class: "small-text" }, a.error) : "",
    h("ol", { class: "small-text" }, ...a.fix.map((f) => h("li", {}, f.includes(a.loginCommand) ? [f.split(a.loginCommand)[0], cmd, f.split(a.loginCommand)[1]] : f))),
    h("div", { class: "muted small-text" }, "This app uses the same sign-in as Claude Code. Signing in to the Claude website or desktop app alone isn't enough."),
  );
}

function connect() {
  const es = new EventSource(`/api/events?token=${encodeURIComponent(window.CW.token)}`);
  es.addEventListener("update", scheduleRefresh);
  es.addEventListener("auth", () => checkAuth(true));
  es.addEventListener("outside", () => loadOutside(false)); // the PC just sent its session list
  // A cap passed 80% or 100%: the chat gets a note too; this makes sure it's seen from any tab.
  es.addEventListener("alert", (e) => {
    const d = JSON.parse(e.data);
    toast(d.text, 10_000);
    if (window.cwDesktop?.notify && (document.hidden || !document.hasFocus())) window.cwDesktop.notify({ title: d.level === "over" ? "Spending cap reached" : "Spending heads-up", body: d.text.replace(/^(Heads-up|Spending cap reached): /, ""), sessionId: d.sessionId, projectId: d.projectId });
    if (S.view === "costs") loadCosts().catch(() => undefined);
  });
  es.addEventListener("plan", (e) => {
    if (!S.state) return;
    S.state.plan = JSON.parse(e.data);
    renderPlanChip();
  });
  es.addEventListener("progress", (e) => {
    const d = JSON.parse(e.data);
    feedProgress(d);
    if (S.session && d.sessionId === S.session.id) { S.session.progress = d; S.session.status = "running"; renderChat(S.session); }
  });
  es.addEventListener("delta", (e) => {
    const d = JSON.parse(e.data);
    feedAppend(d.sessionId, (m) => { m.text += d.text; });
    if (S.session && d.sessionId === S.session.id) {
      const last = [...S.session.messages].reverse().find((m) => m.role === "assistant");
      if (last) { last.text += d.text; renderChat(S.session); }
    }
  });
  es.addEventListener("step", (e) => {
    const d = JSON.parse(e.data);
    feedAppend(d.sessionId, (m) => { (m.steps ??= []).push(d.text); });
    renderWorkStatus();
    if (S.session && d.sessionId === S.session.id) {
      const last = [...S.session.messages].reverse().find((m) => m.role === "assistant");
      if (last) { (last.steps ??= []).push(d.text); renderChat(S.session); }
    }
  });
  // Updates sent while the connection was down (server restart, deploy, laptop asleep) are lost,
  // so fetch the real state every time it (re)connects instead of showing a stale "working…" forever.
  es.onopen = () => scheduleRefresh();
  es.onerror = () => { es.close(); setTimeout(connect, 2000); };
}

refresh().then(() => { connect(); loadOutside(false); }).catch((e) => toast(e.message));
touchView();
// Safety net: while anything shows as running, re-check with the server every 15 s.
setInterval(() => {
  if (document.hidden || !S.state) return;
  if (S.state.sessions.some((x) => x.status === "running") || S.session?.progress) scheduleRefresh();
}, 15_000);
checkAuth(false);
$("msg").addEventListener("keydown", (e) => { if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); $("composer").requestSubmit(); } });

// The per-message model and cost table is hidden by default so the chat gets the full width.
const TURNS_KEY = "cw.showTurns";
function applyTurnsPanel() {
  let show = false;
  try { show = localStorage.getItem(TURNS_KEY) === "1"; } catch { /* ignore */ }
  $("sv-body").classList.toggle("turns-open", show);
  $("toggle-turns").setAttribute("aria-expanded", String(show));
  $("toggle-turns").textContent = show ? "Hide model & cost per message" : "Show model & cost per message";
}
$("toggle-turns").onclick = () => {
  const show = !$("sv-body").classList.contains("turns-open");
  try { localStorage.setItem(TURNS_KEY, show ? "1" : "0"); } catch { /* ignore */ }
  applyTurnsPanel();
};
applyTurnsPanel();

// Remember whether the "Claude Code sessions in this folder" list is open (it sits under the chat).
(function () {
  const box = $("cc-sessions");
  try { const v = localStorage.getItem("cw.ccOpen"); if (v !== null) box.open = v === "1"; } catch { /* ignore */ }
  box.addEventListener("toggle", () => { try { localStorage.setItem("cw.ccOpen", box.open ? "1" : "0"); } catch { /* ignore */ } });
})();

// ---------- theme: ☾/☀ button at the top right flips light and dark; Settings › Appearance adds System ----------
function renderTheme() {
  const T = window.CWTheme;
  if (!T) return;
  const pref = T.pref(), cur = T.effective(), next = cur === "dark" ? "light" : "dark";
  const btn = $("theme-btn");
  btn.textContent = cur === "dark" ? "☀" : "☾";
  const tip = `Switch to ${next} theme. Settings › Appearance has Light, Dark and System`;
  btn.title = tip;
  btn.setAttribute("aria-label", `Switch to ${next} theme`);
  document.querySelectorAll("#theme-choice [data-theme-pick]").forEach((b) => b.setAttribute("aria-checked", String(b.dataset.themePick === pref)));
}
$("theme-btn").onclick = () => { const T = window.CWTheme; if (T) T.set(T.effective() === "dark" ? "light" : "dark"); };
document.querySelectorAll("#theme-choice [data-theme-pick]").forEach((b) => { b.onclick = () => window.CWTheme && window.CWTheme.set(b.dataset.themePick); });
document.addEventListener("cw:theme", renderTheme);
renderTheme();
