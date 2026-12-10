// claudeWrapper command center. Plain JS, no build step.
// All dynamic text goes through textContent (via h()) so model output can't inject HTML.

const TIERS = ["Haiku", "Sonnet", "Opus", "Fable"];
const S = { state: null, projectId: null, sessionId: null, session: null, view: initialView(), feed: [], chatSessions: {}, preview: null, cc: {}, found: null, pickerFocus: 0 };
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
// Home screen: open on Command (IT news, vulnerabilities, alerts) unless the dashboard was in use in the last 30 minutes (then reopen that tab).
function initialView() {
  try {
    const v = localStorage.getItem("cw.view");
    const at = Number(localStorage.getItem("cw.viewAt") || 0);
    return v && Date.now() - at < 30 * 60_000 ? v : "command";
  } catch { return "command"; }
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
  const wasRunning = new Set((S.state?.sessions ?? []).filter((x) => x.status === "running").map((x) => x.id));
  S.state = await api("GET", "/api/state");
  // A turn just finished: on the hosted dashboard it may have pushed a cw/ branch, so check GitHub again.
  if (S.view === "today" && S.state.mode === "hosted" && S.state.sessions.some((x) => wasRunning.has(x.id) && x.status !== "running")) loadBranches(true);
  if (!S.projectId || !S.state.projects.some((p) => p.id === S.projectId)) {
    const remembered = [S.state.ui?.lastProjectId, storedProject()].find((id) => id && S.state.projects.some((p) => p.id === id));
    S.projectId = remembered ?? S.state.projects[0]?.id ?? null;
  }
  if (S.sessionId) S.session = await api("GET", `/api/sessions/${S.sessionId}`).catch(() => null);
  if (S.view === "chat") await loadFeed();
  if (S.view === "today" || S.view === "command") await loadToday();
  if (S.view === "command" && !S.intel) loadIntel(false);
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
  const hn = $("hosted-note");
  hn.classList.toggle("hidden", st.mode !== "hosted");
  if (st.mode === "hosted" && st.hosted) {
    hn.textContent = `Hosted dashboard: Claude works on copies of your GitHub repos, cloned from the Settings tab. After every answer its changes are pushed to a cw/… branch on GitHub; review and merge them there. Chats, sessions and costs are saved privately in your Cloudflare account. This month: ${usd(st.hosted.monthSpend)} of the ${usd(st.hosted.monthlyBudgetUSD)} cap.`;
  }
  // Hosted: who is signed in, and a Sign out link (Cloudflare Access logout). Signing in is Access's own page.
  $("account").classList.toggle("hidden", st.mode !== "hosted");
  // Hosted runs in the cloud and can't see the user's computer: hide the controls that scan or add
  // local folders. Repos come in from Settings > Clone & add instead.
  for (const id of ["import-projects", "new-project", "picker-new", "picker-roots", "picker-details", "picker-rescan"]) $(id).classList.toggle("hidden", st.mode === "hosted");
  if (st.mode === "hosted") {
    $("account-email").textContent = st.hosted?.user ?? "";
    $("account-email").title = st.hosted?.user ? `Signed in as ${st.hosted.user}` : "";
  }
  $("total-spend").textContent = `${usd(st.spend.total)} spent`;
  renderWorkStatus();
  document.querySelectorAll(".tab").forEach((b) => b.classList.toggle("active", b.dataset.view === S.view));
  $("view-today").classList.toggle("hidden", S.view !== "today");
  $("view-command").classList.toggle("hidden", S.view !== "command");
  $("view-ops").classList.toggle("hidden", S.view !== "ops");
  renderTodayCount();
  $("view-sessions").classList.toggle("hidden", S.view !== "sessions");
  $("view-chat").classList.toggle("hidden", S.view !== "chat");
  document.body.classList.toggle("in-chat", S.view === "chat");
  for (const v of ["command", "ops", "today", "chat", "sessions", "costs", "connectors"]) document.body.classList.toggle(`view-${v}`, S.view === v);
  $("view-costs").classList.toggle("hidden", S.view !== "costs");
  $("view-connectors").classList.toggle("hidden", S.view !== "connectors");
  renderProjects();
  renderPolicy();
  if (S.view === "chat") renderChatView();
  else if (S.view === "today") renderToday();
  else if (S.view === "command") renderCommand();
  else if (S.view === "ops") renderOps();
  else if (S.view === "sessions") { renderSessions(); renderSession(); }
  else if (S.view === "costs") renderCosts();
  else if (S.view === "connectors" && !S.connShown) { S.connShown = true; renderConnectors(); }
}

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
    card.append(h("div", { class: "muted small-text" }, "To change the token, run  npx wrangler secret put GITHUB_TOKEN, then reload this page (no deploy needed)."));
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
    const seen = h("div", { class: "muted small-text" });
    if (c.hosted) card.append(seen, h("details", { class: "small-text" },
      h("summary", {}, "A repo is missing?"),
      h("p", {}, "This list shows only the repos the GitHub token is allowed to see. To add one, open ",
        h("a", { href: "https://github.com/settings/personal-access-tokens", target: "_blank", rel: "noopener" }, "GitHub › Fine-grained tokens"),
        ", click your token, then Edit › Repository access › add the repo › Update. Editing keeps the same token, so nothing changes in Cloudflare; just reload this page."),
      h("p", {}, "A fine-grained token covers one owner (your account or one organization). For repos owned by an organization, create the token with that organization as Resource owner and set it with  npx wrangler secret put GITHUB_TOKEN.")));
    api("GET", "/api/connectors/github/repos").then((r) => {
      repos = r.repos;
      const owners = [...new Set(repos.map((x) => x.owner))];
      seen.textContent = `The token can see ${repos.length} repo${repos.length === 1 ? "" : "s"}${owners.length ? ` (owner${owners.length === 1 ? "" : "s"}: ${owners.join(", ")})` : ""}.`;
      draw();
    })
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

  const urlInput = h("input", { type: "text", placeholder: "https://github.com/owner/repo or owner/repo" });
  const pub = h("section", { class: "card conn" },
    h("h3", {}, c.hosted ? "Clone a repo by name" : "Clone a public repo by URL"),
    h("p", { class: "muted small-text" }, c.hosted ? "Public repos, or private ones the token can see." : "No token needed for public repos."),
    h("div", { class: "fb-row" }, urlInput, h("button", { class: "btn", onclick: () => { if (urlInput.value.trim()) cloneDialog(urlInput.value.trim(), c.defaultCloneDir); } }, "Clone & add")));
  root.replaceChildren(card, pub);
}

function cloneDialog(repo, defaultDir) {
  const d = $("dlg");
  $("dlg-title").textContent = "Clone and add as a project";
  const repoName = repo.replace(/\.git$/, "").replace(/\/+$/, "").split("/").pop();
  const parent = h("input", { type: "text", value: defaultDir });
  const folder = h("input", { type: "text", value: repoName });
  const { browser, browseBtn } = folderBrowser(() => parent.value.trim(), (p) => { parent.value = p; });
  $("dlg-body").replaceChildren(
    h("p", {}, h("strong", {}, repo)),
    h("label", {}, "Clone into this folder", h("div", { class: "fb-row" }, parent, browseBtn)),
    browser,
    h("label", {}, "New folder name (must not exist yet)", folder),
    h("p", { class: "muted small-text" }, "An existing folder is never overwritten."),
  );
  d.onclose = () => {
    if (d.returnValue !== "ok") return;
    guard(async () => {
      toast("Cloning…");
      const r = await api("POST", "/api/clone", { repo, parentDir: parent.value.trim(), folderName: folder.value.trim() });
      await refresh();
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

function pickerItems() {
  const q = $("picker-search").value.trim().toLowerCase();
  const match = (name, path) => !q || name.toLowerCase().includes(q) || (path || "").toLowerCase().includes(q);
  const added = S.state.projects.filter((p) => match(p.name, p.path)).map((p) => ({ kind: "added", id: p.id, name: p.name, path: p.path, sessions: S.state.sessions.filter((s) => s.projectId === p.id).length }));
  const notAdded = (S.found?.projects ?? []).filter((f) => !f.projectId && match(f.name, f.path)).map((f) => ({ kind: "found", name: f.name, path: f.path, sessions: f.sessionCount, last: f.lastModified, exists: f.exists !== false, sources: f.sources ?? [] }));
  return { added, notAdded };
}

function renderPickerList() {
  if ($("picker-panel").classList.contains("hidden")) return;
  const { added, notAdded } = pickerItems();
  const all = [...added, ...notAdded];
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
        ? h("span", { class: "tag" }, `${it.sessions} session${it.sessions === 1 ? "" : "s"}`)
        : h("span", { class: `tag ${it.exists ? "new" : "gone"}` }, foundTag(it)),
    );
  };
  ul.append(h("li", { class: "group" }, "Your projects"));
  if (added.length) added.forEach((it) => ul.append(opt(it)));
  else ul.append(h("li", { class: "group" }, $("picker-search").value ? "No match" : "None added yet"));
  if (window.CW.mode === "hosted") {
    ul.append(h("li", { class: "muted small-text empty-help" }, "This online dashboard can't see the folders on your computer. To add a project, clone its GitHub repo."));
    ul.append(h("li", { class: "group" }, h("button", { class: "btn small primary", onclick: () => { closePicker(); S.view = "connectors"; S.connShown = false; render(); } }, "Add a repo from Settings")));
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
  const { added, notAdded } = pickerItems();
  const all = [...added, ...notAdded];
  if (e.key === "ArrowDown") { e.preventDefault(); S.pickerFocus = Math.min(S.pickerFocus + 1, all.length - 1); renderPickerList(); }
  else if (e.key === "ArrowUp") { e.preventDefault(); S.pickerFocus = Math.max(S.pickerFocus - 1, 0); renderPickerList(); }
  else if (e.key === "Enter") { e.preventDefault(); if (all[S.pickerFocus]) pick(all[S.pickerFocus]); }
  else if (e.key === "Escape") { closePicker(); $("picker-btn").focus(); }
});
$("picker-rescan").onclick = () => loadFound(true);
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
$("picker-new").onclick = () => { closePicker(); $("new-project").click(); };

function renderPickerLabel() {
  const p = S.state.projects.find((x) => x.id === S.projectId);
  $("picker-label").textContent = p ? p.name : "Choose a project";
  $("picker-btn").title = p ? p.path : "";
}

function renderProjects() {
  renderPickerLabel();
  const ul = $("project-list");
  ul.replaceChildren();
  for (const p of S.state.projects) {
    const sp = S.state.spend.byProject[p.id]?.total ?? 0;
    const budget = p.policy.budgetUSD;
    const ratio = budget ? Math.min(sp / budget, 1) : 0;
    const running = S.state.sessions.some((x) => x.projectId === p.id && x.status === "running");
    ul.append(h("li", { class: p.id === S.projectId ? "active" : "", onclick: () => chooseProject(p.id) },
      h("div", { class: "pname" }, h("span", { class: `pdot ${running ? "running" : ""}`, title: running ? "Claude is working here" : "" }), p.name),
      h("div", { class: "muted small-text" }, `${usd(sp)}${budget ? ` of ${usd(budget)} budget` : ""} · ${p.path || "no path"}`),
      budget ? h("div", { class: `bar ${sp > budget ? "over" : ""}` }, h("span", { style: `width:${ratio * 100}%` })) : null,
    ));
  }
  if (!S.state.projects.length) ul.append(h("li", { class: "muted empty-help" }, window.CW.mode === "hosted"
    ? "No projects yet. Open Settings and click Clone & add on a repo."
    : "No projects yet. Click Import to bring in folders you've used with Claude Code, or + New to add a folder."));
}

function renderPolicy() {
  const box = $("policy");
  const p = S.state.projects.find((x) => x.id === S.projectId);
  if (!p) { box.classList.add("hidden"); return; }
  box.classList.remove("hidden");
  const field = (label, input) => h("label", {}, label, input);
  const marginIn = h("input", { type: "number", step: "0.1", min: "0", value: p.policy.margin });
  const turnsIn = h("input", { type: "number", step: "1", min: "0", value: p.policy.minTurnsBetweenSwitches });
  const budgetIn = h("input", { type: "number", step: "1", min: "0", value: p.policy.budgetUSD });
  const maxSel = h("select", {}, TIERS.map((t, i) => h("option", { value: i, selected: i === p.policy.maxTier }, t)));
  const pathIn = h("input", { type: "text", value: p.path, style: "width:140px" });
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
  let open = false;
  try { open = localStorage.getItem("cw.policyOpen") === "1"; } catch { /* ignore */ }
  const det = h("details", { open: open ? "" : null, ontoggle: (e) => { try { localStorage.setItem("cw.policyOpen", e.target.open ? "1" : "0"); } catch { /* ignore */ } } },
    h("summary", { title: `Settings for ${p.name}` }, h("h4", { class: "inline" }, "Project settings")));
  box.replaceChildren(det);
  // Each setting gets one plain line of help under it.
  const setting = (label, input, help) => h("div", { class: "setting" }, h("label", {}, label, input), h("div", { class: "help" }, help));
  const adv = h("details", { class: "advanced" }, h("summary", { class: "small-text" }, "Advanced"),
    setting("Down-switch margin", marginIn, "Auto moves to a cheaper model only when the saving beats the cost of re-reading the chat by this much. Higher means fewer switches."),
    setting("Turns between switches", turnsIn, "Auto waits at least this many messages between model changes, so the cache isn't thrown away."),
    setting("Trim Claude at (tokens)", trimAtIn, "When a chat gets this long, older turns are summarized. 100,000 or more."),
    setting("Save transcripts", logIn, "Keep a copy of each chat on disk for your own records."));
  det.append(
    setting("Working folder", pathIn, "Where Claude reads and edits files for this project."),
    setting("Budget (USD)", budgetIn, "Monthly cap for this project; 0 means no cap. You get a warning at 80% and new messages stop at 100%."),
    setting("Highest auto model", maxSel, "The most expensive model Auto may pick. Security and schema work still gets Opus or higher."),
    setting("Haiku checks hard messages", smartIn, "When unsure how hard a message is, Haiku takes a quick look first (a fraction of a cent)."),
    setting("Trim long chats", trimIn, "Summarize old turns in long chats so each new message costs less."),
    adv,
    learnBox,
    h("button", { class: "btn small", onclick: () => guard(async () => {
      await api("PATCH", `/api/projects/${p.id}`, {
        path: pathIn.value, logTranscripts: logIn.checked,
        policy: { margin: Number(marginIn.value), minTurnsBetweenSwitches: Number(turnsIn.value), budgetUSD: Number(budgetIn.value), maxTier: Number(maxSel.value), smartAuto: smartIn.checked, trimContext: trimIn.checked, trimAtTokens: Number(trimAtIn.value) },
      });
      toast("Settings saved");
      await refresh();
    }) }, "Save"),
    h("button", { class: "btn small danger", title: "Takes the project off this dashboard. Nothing on GitHub changes.", onclick: () => guard(async () => {
      const where = window.CW.mode === "hosted" ? "Its copy on the dashboard is deleted; anything Claude did is already on its cw/… branches on GitHub." : "The folder on this computer is not touched.";
      if (!window.confirm(`Remove ${p.name} from the dashboard, with its sessions? ${where}`)) return;
      await api("DELETE", `/api/projects/${p.id}`);
      if (S.projectId === p.id) S.projectId = null;
      toast(`Removed ${p.name}`);
      await refresh();
    }) }, "Remove project"),
  );
}

function renderSessions() {
  const p = S.state.projects.find((x) => x.id === S.projectId);
  $("sessions-title").textContent = p ? `Sessions · ${p.name}` : "Sessions";
  $("no-project-hint").classList.toggle("hidden", Boolean(p));
  renderFirstRun(p);
  const tb = $("session-rows");
  tb.replaceChildren();
  const rows = S.state.sessions.filter((s) => s.projectId === S.projectId);
  for (const s of rows) {
    const hit = sessionCacheHit(s);
    tb.append(h("tr", { class: s.id === S.sessionId ? "active" : "", onclick: () => openSession(s.id) },
      h("td", {}, s.title),
      h("td", {}, tierChip(s.router.tier), s.router.pinned !== null ? h("span", { class: "pill", style: "margin-left:4px" }, "pinned") : null),
      h("td", {}, s.router.effort),
      h("td", { class: `status-${s.status}` }, s.status),
      h("td", {}, hit === null ? "–" : pct(hit)),
      h("td", {}, usd(s.costUSD)),
      h("td", { class: "reason" }, s.lastReason),
    ));
  }
  if (!rows.length) tb.append(h("tr", {}, h("td", { colspan: 7, class: "muted" }, p ? `No sessions in ${p.name} yet. Click the blue + New session to start one.` : "No project chosen yet. Click Project ▾ at the top to pick one.")));
  renderClaudeCode(p);
  renderOutsideProject(p);
}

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
    tierChip(r.tier),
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
  $("btn-stop").disabled = s.status !== "running";
  $("btn-floor").textContent = r.floorOverride ? "Restore floor" : "Override floor";
  $("btn-floor").disabled = r.floor === null;
  fillTierSelect($("sel-switch"), r.tier, false);
  fillTierSelect($("sel-pin"), r.pinned, true);
  $("msg").disabled = s.status === "running";
  $("msg").placeholder = `Message this session in ${S.state.projects.find((x) => x.id === s.projectId)?.name ?? "this project"}. Type @ and a project name to send it to another project instead.`;
  renderPreview();
  renderChat(s);
  renderTurns(s);
}

function fillTierSelect(sel, current, withOff) {
  const keep = sel.value;
  sel.replaceChildren(
    ...(withOff ? [h("option", { value: "off" }, "No pin")] : []),
    ...TIERS.map((t, i) => h("option", { value: String(i) }, t)),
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
  chat.replaceChildren(...shown2.map((m) => m.ask ? h("div", { class: "msg system ask" }, askCard(m, s.id)) : h("div", { class: `msg ${m.role}${m.pending ? " pending" : ""}` },
    m.role === "assistant" ? h("div", { class: "meta" }, m.tier !== undefined ? TIERS[m.tier] : "") : null,
    m.role === "assistant" ? stepsOf(m) : null,
    m.text || (m.role === "assistant" ? (s.status === "running" && m === lastAssistant ? "" : (m.steps?.length ? "" : "(no reply)")) : ""),
  )));
  if (s.status === "running" || s.progress) {
    chat.append(h("div", { class: "progress-line", id: "progress-line" }, h("span", { class: "spinner", "aria-hidden": "true" }), progressText(s.progress || { phase: "thinking", since: s.updatedAt })));
  }
  if (!s.messages.length) chat.append(h("div", { class: "muted" }, S.state.mode === "demo" ? "Demo mode: replies are simulated. Try a security question, then a simple rename, and watch the model badge." : "Send a message to start."));
  if (atBottom) chat.scrollTop = chat.scrollHeight;
}

function renderTurns(s) {
  const tb = $("turn-rows");
  tb.replaceChildren(...s.turns.map((t, i) => h("tr", { title: t.reason },
    h("td", {}, i + 1, t.switched ? (t.direction === "up" ? " ↑" : " ↓") : ""),
    h("td", {}, tierChip(t.tier)),
    h("td", {}, t.effort),
    h("td", {}, num(t.tokens.input + t.tokens.cacheRead + t.tokens.cacheWrite)),
    h("td", {}, pct(t.cacheHit)),
    h("td", {}, num(t.tokens.output)),
    h("td", {}, usd(t.costUSD)),
  )));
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
    S.costs = await api("GET", `/api/costs?tz=${tzOffset()}&days=${S.costDays || 30}`);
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
    tile("This month", usd(t.monthUSD), "calendar month, UTC"),
    tile("All time", usd(t.spentUSD), `${t.turns} turns`),
    tile(`Saved vs ${c.topModel}`, usd(t.savedUSD) + pct(t), `all on ${c.topModel}: ${usd(t.topUSD)}`),
    tile("Saved by prompt cache", usd(t.cacheSavedUSD), `${cacheShare(t)} of prompt tokens read from cache`));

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
  const notes = [
    `"Saved" re-prices each turn's own tokens at ${c.topModel}'s list price (prices ${st.priceTable}). It assumes ${c.topModel} would have used the same tokens, so it's an estimate.`,
    c.claudeBilled ? "Claude is billed to an API key here, so Claude costs are real charges." : "Claude runs on your plan sign-in here, so Claude costs are list-price value, not charges. Other models (OpenRouter) are real charges.",
    "Prompt cache: Claude Code caches Claude's prompts itself. For other models the app keeps each chat on one OpenRouter provider and keeps the start of the history steady, so the provider's cache gets hits.",
    t.turnsWithoutTokens ? `${t.turnsWithoutTokens} agent-mode turns have no token counts and are left out of the savings.` : "",
  ].filter(Boolean);
  box.replaceChildren(h("div", { class: "costs-view" },
    tiles, chart,
    h("div", { class: "cost-tables" },
      table("By project", "Project", Object.entries(c.byProject).map(([id, b]) => [projName(id), b, () => { S.view = "sessions"; S.projectId = id; render(); }])),
      table("By model", "Model", Object.entries(c.byModel).map(([m, b]) => [m, b])),
      table("By kind of work", "Kind", Object.entries(c.byTaskType).map(([k, b]) => [k, b]))),
    ...notes.map((n) => h("p", { class: "muted small-text" }, n))));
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

$("import-projects").onclick = () => guard(async () => {
  const d = $("dlg");
  $("dlg-title").textContent = "Import from Claude Code";
  $("dlg-ok").classList.add("hidden");
  const list = h("ul", { class: "import-list" }, h("li", { class: "muted" }, "Looking for Claude Code projects on this computer…"));
  $("dlg-body").replaceChildren(h("p", { class: "muted small-text" }, "Folders where you've used Claude Code. Adding one doesn't change anything in Claude Code."), list);
  d.onclose = () => { $("dlg-ok").classList.remove("hidden"); refresh(); };
  d.showModal();
  const r = await api("GET", "/api/discover");
  list.replaceChildren();
  if (r.error) list.append(h("li", { class: "muted" }, `Couldn't read Claude Code sessions: ${r.error}`));
  if (!r.projects.length && !r.error) list.append(h("li", { class: "muted" }, "No Claude Code sessions found in your user folder (.claude\\projects). Use + New to add a folder instead."));
  list.after(h("p", { class: "small-text" }, h("button", { class: "btn small", onclick: () => { d.close(); showScanDetails(r.report, r.error); } }, "Scan details")));
  for (const p of r.projects) {
    const gone = p.exists === false;
    const btn = p.projectId
      ? h("button", { class: "btn small", onclick: () => { d.close(); chooseProject(p.projectId); } }, "Open")
      : h("button", { class: "btn small primary", onclick: () => guard(async () => {
          const res = await api("POST", "/api/import", { path: p.path, name: p.name });
          p.projectId = res.project.id;
          S.found = null;
          chooseProject(res.project.id);
          btn.textContent = "Added ✓";
          btn.disabled = true;
        }) }, "Add");
    if (gone && !p.projectId && window.CW.mode !== "demo") { btn.disabled = true; btn.title = "Folder no longer exists"; }
    list.append(h("li", {},
      h("div", { class: "ip" }, h("div", { class: "pname" }, p.name), h("div", { class: "muted small-text" }, p.path), h("div", { class: "muted small-text" }, gone ? "Folder no longer exists on this computer" : p.sessionCount ? `${p.sessionCount} session${p.sessionCount === 1 ? "" : "s"} · last used ${ago(p.lastModified)}` : "Opened in Claude Code; no saved sessions left")),
      btn,
    ));
  }
});

$("new-project").onclick = () => guard(async () => {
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
  const s = await api("POST", "/api/sessions", { projectId: S.projectId, pin: pin === "" ? null : Number(pin) });
  $("new-session-pin").value = ""; // back to Auto for the next one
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
  await api("POST", `/api/sessions/${S.session.id}/pin`, { tier: v === "off" ? null : Number(v) });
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
  if (v === "command") { loadToday().then(render).catch(() => undefined); loadIntel(false); }
  if (v === "ops") loadOps();
  if (v === "today") { loadToday().then(render).catch((e) => toast(e.message)); loadBranches(false); }
  if (v === "sessions" && !S.outside) loadOutside(false);
  render();
}
document.querySelectorAll(".tab").forEach((b) => { b.onclick = () => setView(b.dataset.view); });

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
  const ms = $("cv-model"), ef = $("cv-effort");
  const extGroup = $("cv-model-ext");
  extGroup.replaceChildren(
    ...(cs?.external ? [h("option", { value: `ext:${cs.external.model}` }, cs.external.label)] : []),
    h("option", { value: "ext:pick" }, "Choose another model…"));
  if (document.activeElement !== ms) ms.value = cs?.external ? `ext:${cs.external.model}` : cs?.router.pinned == null ? "off" : String(cs.router.pinned);
  if (document.activeElement !== ef) ef.value = cs?.effortPin ?? "auto";
  ms.disabled = !p;
  ef.disabled = !p || Boolean(cs?.external);
  const spent = p ? st.spend.byProject[p.id]?.total ?? 0 : 0;
  const budget = p?.policy.budgetUSD;
  $("cv-costs").replaceChildren(
    p ? h("span", {}, h("strong", {}, usd(cs?.costUSD ?? 0)), " this chat · ", h("strong", {}, usd(spent)), ` ${p.name}${budget ? ` of ${usd(budget)}` : ""}`) : "",
    p ? " · " : "", h("span", {}, h("strong", {}, usd(st.spend.total)), " all projects"),
    st.hosted ? h("span", {}, ` · month ${usd(st.hosted.monthSpend)} of ${usd(st.hosted.monthlyBudgetUSD)}`) : "",
    cs?.external ? h("span", { class: "muted" }, " · now on ", h("span", { class: "tier ext" }, cs.external.label), cs.external.agent ? " (agent)" : " (chat only)")
      : cs && cs.status !== "running" && cs.turns.length ? h("span", { class: "muted" }, " · now on ", tierChip(cs.router.tier), ` ${cs.router.effort}`) : "");
  renderRouteChip(p, cs);
  renderFeed();
  markChatSeen();
  const n = st.projects.length;
  $("cv-hint").textContent = !n ? "Add a project first (Settings › Clone & add, or + New on the left)."
    : p ? `To ${p.name}${running ? " (busy: @ another project to use it meanwhile)" : ""} · type @ to switch project`
    : "Start with @ and a project name, e.g. @" + st.projects[0].name + " what changed this week?";
}

// The chip above the chat: "Auto · Sonnet medium · $0.04". Tapping it shows the model and effort
// pickers and the cost breakdown, so they're one tap away without filling the screen.
const ROUTE_KEY = "cw.routeOpen";
function routeOpen() { try { return localStorage.getItem(ROUTE_KEY) === "1"; } catch { return false; } }
function renderRouteChip(p, cs) {
  const chip = $("cv-route");
  const open = routeOpen();
  $("cv-details").classList.toggle("hidden", !open);
  chip.setAttribute("aria-expanded", String(open));
  chip.disabled = !p;
  const mode = cs?.external ? cs.external.label : cs?.router.pinned != null ? TIERS[cs.router.pinned] : "Auto";
  const now = cs?.external ? null : cs?.turns.length ? cs.router.tier : null;
  const effort = cs?.external ? null : cs?.effortPin ?? (cs?.turns.length ? cs.router.effort : null);
  chip.replaceChildren(...[
    h("span", { class: "rc-mode" }, mode),
    mode === "Auto" && now !== null ? h("span", { class: `rc-tier tc${now}` }, TIERS[now]) : null,
    effort ? h("span", { class: "rc-dim" }, effort) : null,
    h("span", { class: "rc-cost" }, usd(cs?.costUSD ?? 0)),
    h("span", { class: "rc-caret", "aria-hidden": "true" }, open ? "▴" : "▾")].filter(Boolean));
}
$("cv-route").onclick = () => {
  try { localStorage.setItem(ROUTE_KEY, routeOpen() ? "0" : "1"); } catch { /* ignore */ }
  renderChatView();
};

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
      m.text || (m.role === "assistant" && !streaming && !m.steps?.length ? "(no reply)" : "")));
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
$("cv-model").onchange = () => guard(async () => {
  const v = $("cv-model").value;
  const cs = await ensureChatSession();
  if (v === "ext:pick") { $("cv-model").blur(); renderChatView(); return openModelPicker(cs); }
  if (v.startsWith("ext:")) return;
  if (cs.external) await api("POST", `/api/sessions/${cs.id}/external`, { model: null });
  await api("POST", `/api/sessions/${cs.id}/pin`, { tier: v === "off" ? null : Number(v) });
  toast(v === "off" ? "Model: Auto (the router picks per message)" : `Model: ${TIERS[Number(v)]} for ${projName(S.projectId)} until you set Auto`);
  $("cv-model").blur();
  await refresh();
});
// Venice-style picker for non-Claude models: search, grouped by company, price per 1M tokens.
async function openModelPicker(cs) {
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
      ...rows.map((m) => h("button", { type: "button", class: `model-row${cs.external?.model === m.id ? " current" : ""}`, onclick: () => guard(async () => {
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

$("cv-effort").onchange = () => guard(async () => {
  const v = $("cv-effort").value;
  const cs = await ensureChatSession();
  await api("POST", `/api/sessions/${cs.id}/effort`, { effort: v });
  toast(v === "auto" ? "Effort: Auto" : `Effort: ${v} for ${projName(S.projectId)} until you set Auto`);
  $("cv-effort").blur();
  await refresh();
});

$("cv-composer").onsubmit = (e) => {
  e.preventDefault();
  const box = $("cv-msg");
  const text = box.value.trim();
  if (!text) return;
  const err = $("cv-error");
  err.classList.add("hidden");
  closeMention();
  box.value = "";
  const optimistic = { role: "user", text, pending: true, at: new Date().toISOString(), projectId: S.projectId ?? "" };
  S.feed.push(optimistic);
  renderFeed();
  scrollFeed(true);
  api("POST", "/api/chat/send", { text, projectId: S.projectId })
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
      renderFeed();
      err.replaceChildren(h("strong", {}, "Not sent: "), x.message);
      err.classList.remove("hidden");
    });
};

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
  if (S.view === "today") renderToday();
  else if (S.view === "sessions") { const p = S.state?.projects.find((x) => x.id === S.projectId); if (p) renderOutsideProject(p); }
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
function outsideNote(o) {
  const parts = [];
  if (o.pc.mode === "synced") parts.push(`PC sessions from ${o.pc.device}, sent ${ago(Date.parse(o.pc.syncedAt))}.`);
  else if (o.pc.mode === "none") parts.push("Claude Code and Cowork sessions on your PC show here once  cw sync  runs on it (see Help › PC sync).");
  else if (o.pc.coworkFound === false) parts.push("No Cowork sessions folder found on this computer.");
  if (o.pc.error) parts.push(`Couldn't read Claude Code sessions: ${o.pc.error}.`);
  for (const e of o.github.errors) parts.push(`${projName(e.projectId)}: ${e.error}.`);
  if (!o.github.prsKnown) parts.push("PR status needs the token's Pull requests: Read permission.");
  parts.push(`GitHub checked ${ago(Date.parse(o.checkedAt))}.`);
  return h("p", { class: "muted small-text" }, parts.join(" "));
}
function renderTodayOutside(projectIds) {
  const box = $("today-outside");
  if (!S.outside) { box.replaceChildren(h("p", { class: "today-empty" }, S.outsideError ? `Couldn't check: ${S.outsideError}` : "Checking GitHub and this computer…")); $("outside-count").textContent = ""; return; }
  const week = Date.now() - 7 * 86_400_000;
  const all = S.outside.items.filter((x) => (!x.projectId || projectIds.has(x.projectId)) && (x.url || Date.parse(x.at) >= week));
  const f = S.outsideFilter ?? "all";
  const shown = all.filter((x) => f === "all" || (f === "github" ? x.url : f === "unmatched" ? !x.projectId : x.source === f));
  $("outside-count").textContent = all.length ? `(${all.length})` : "";
  const counts = { all: all.length, "claude-code": 0, cowork: 0, github: 0, unmatched: 0 };
  for (const x of all) { if (x.url) counts.github++; else counts[x.source] = (counts[x.source] ?? 0) + 1; if (!x.projectId) counts.unmatched++; }
  const filters = [["all", "All"], ["github", "GitHub branches"], ["claude-code", "Claude Code"], ["cowork", "Cowork"], ["unmatched", "No project"]]
    .filter(([k]) => k === "all" || counts[k])
    .map(([k, label]) => h("button", { class: `btn small${f === k ? " active" : ""}`, onclick: () => { S.outsideFilter = k; renderToday(); } }, `${label} ${counts[k]}`));
  const LIMIT = S.outsideMore ? 200 : 12;
  box.replaceChildren(
    all.length > 3 ? h("div", { class: "outside-filter" }, ...filters) : "",
    ...(shown.length ? shown.slice(0, LIMIT).map((x) => outsideRow(x, true)) : [h("p", { class: "today-empty" }, "Nothing outside the dashboard in the last week.")]),
    shown.length > LIMIT ? h("button", { class: "btn small", onclick: () => { S.outsideMore = true; renderToday(); } }, `Show all ${shown.length}`) : "",
    outsideNote(S.outside),
    S.outsideLoading ? h("p", { class: "muted small-text" }, "Checking again…") : "");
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

// ---------- Today (home screen) ----------
// What needs you across every project: replies you haven't read, sessions that stopped, cw/ branches
// on GitHub waiting to be merged, and spend. A reply counts as read once you open it here, in the
// Chat tab (while the page is on screen) or in the Sessions tab, or press Done.
function tzOffset() { return new Date().getTimezoneOffset(); }
async function loadToday() {
  const [today, al] = await Promise.all([api("GET", `/api/today?tz=${tzOffset()}`), api("GET", "/api/alerts").catch(() => ({ alerts: [] }))]);
  S.today = today;
  S.alerts = al.alerts;
}
async function loadBranches(fresh) {
  loadOutside(fresh);
  if (S.branchesLoading) return;
  S.branchesLoading = true;
  S.branchesError = null;
  if (S.view === "today") renderToday();
  try { S.branches = await api("GET", `/api/today/branches${fresh ? "?fresh=1" : ""}`); }
  catch (e) { S.branchesError = e.message; }
  finally { S.branchesLoading = false; }
  render();
}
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
function waitingCount() { return S.state ? S.state.sessions.filter((x) => x.attention && !x.parentId).length : 0; }
function branchCount() { return S.branches ? S.branches.projects.reduce((n, p) => n + p.branches.length, 0) : 0; }
function renderTodayCount() {
  const n = waitingCount();
  const el = $("today-count");
  el.textContent = String(n);
  el.title = `${n} repl${n === 1 ? "y" : "ies"} or notice${n === 1 ? "" : "s"} waiting for you`;
  el.classList.toggle("hidden", n === 0);
}
async function openInChat(projectId, sessionId) {
  await api("POST", `/api/sessions/${sessionId}/chat`);
  markSeen(sessionId);
  chooseProject(projectId);
  setView("chat");
  await refresh();
  scrollFeed(true);
}
function renderToday() {
  const st = S.state, t = S.today;
  if (!st) return;
  const projectIds = new Set(st.projects.map((p) => p.id));
  const items = (t?.items ?? []).filter((x) => projectIds.has(x.projectId));
  // The state (pushed live) is fresher than /api/today: drop items it says were read or finished.
  const live = new Map(st.sessions.map((x) => [x.id, x]));
  const waiting = items.filter((x) => x.kind !== "running" && live.get(x.sessionId)?.attention);
  const running = st.sessions.filter((x) => x.status === "running" && !x.parentId);
  const nBranches = branchCount();
  $("today-title").textContent = `Today · ${new Date().toLocaleDateString(undefined, { weekday: "long", month: "short", day: "numeric" })}`;
  const spendToday = t?.spend.today ?? 0;
  $("today-summary").textContent = [
    waiting.length ? `${waiting.length} need${waiting.length === 1 ? "s" : ""} you` : "Nothing waiting on you",
    S.branches ? `${nBranches} branch${nBranches === 1 ? "" : "es"} to merge` : null,
    running.length ? `${running.length} running` : null,
    `${usd(spendToday)} spent today`,
  ].filter(Boolean).join(" · ");

  // Needs you
  $("today-waiting").replaceChildren(...(waiting.length ? waiting.map((x) => h("div", { class: `today-item ${x.kind}` },
    h("div", { class: "ti-head" }, projTag(x.projectId), h("span", { class: "ti-title" }, x.title),
      h("span", { class: "muted small-text" }, `${x.kind === "stopped" ? "stopped" : "replied"} ${ago(Date.parse(x.at))}`)),
    h("div", { class: "ti-preview small-text" }, x.preview || "(no text)"),
    h("div", { class: "row-actions" },
      h("button", { class: "btn small primary", onclick: () => guard(() => openInChat(x.projectId, x.sessionId)) }, "Open in chat"),
      h("button", { class: "btn small", title: "Mark as read without opening it", onclick: () => { markSeen(x.sessionId); renderToday(); renderTodayCount(); } }, "Done")),
  )) : [h("p", { class: "today-empty" }, st.projects.length ? "All caught up. New replies show up here until you read them." : "No projects yet. Add one from Settings or the Projects list.")]));

  // Working now
  $("today-running").closest("section").classList.toggle("hidden", !running.length); // only shown while something runs
  $("today-running").replaceChildren(...(running.length ? running.map((s) => h("div", { class: "today-item" },
    h("div", { class: "ti-head" }, h("span", { class: "spinner", "aria-hidden": "true" }), projTag(s.projectId), h("span", { class: "ti-title" }, s.title)),
    h("div", { class: "ti-preview small-text today-progress", "data-sid": s.id }, progressText(S.feedProgress?.[s.id] || s.progress || { phase: "thinking" })),
    h("div", { class: "row-actions" }, h("button", { class: "btn small", onclick: () => guard(() => openInChat(s.projectId, s.id)) }, "Watch in chat")),
  )) : [h("p", { class: "today-empty" }, "Nothing running.")]));

  // Branches to merge
  const bx = $("today-branches");
  if (!S.branches) {
    bx.replaceChildren(h("p", { class: "today-empty" }, S.branchesError ? `Couldn't check GitHub: ${S.branchesError}` : "Checking GitHub…"));
  } else {
    const rows = [];
    const unlinked = [];
    for (const pb of S.branches.projects) {
      if (!projectIds.has(pb.projectId)) continue;
      if (!pb.repo) { unlinked.push(projName(pb.projectId)); continue; }
      if (pb.error) { rows.push(h("div", { class: "branch-proj" }, projTag(pb.projectId), " ", h("span", { class: "small-text", style: "color:var(--warn)" }, pb.error))); continue; }
      if (!pb.branches.length) continue;
      rows.push(h("div", { class: "branch-proj" },
        h("div", { class: "ti-head" }, projTag(pb.projectId), h("span", { class: "muted small-text" }, `${pb.repo} → ${pb.defaultBranch}`)),
        ...pb.branches.map((b) => h("div", { class: "today-item" },
          h("div", { class: "ti-head" }, h("code", {}, b.name), b.sessionTitle ? h("span", {}, b.sessionTitle) : null),
          h("div", { class: "muted small-text" },
            `${b.aheadBy} commit${b.aheadBy === 1 ? "" : "s"} ahead`, b.behindBy ? `, ${b.behindBy} behind` : "",
            b.lastCommitAt ? ` · last ${ago(Date.parse(b.lastCommitAt))}` : "",
            b.pr ? ` · PR #${b.pr.number}${b.pr.draft ? " (draft)" : ""}` : pb.prsKnown ? " · no PR yet" : ""),
          h("div", { class: "row-actions" },
            h("a", { class: "btn small primary", href: b.url, target: "_blank", rel: "noopener noreferrer" }, b.pr ? "Review & merge on GitHub" : "Create PR on GitHub"),
            b.sessionId ? h("button", { class: "btn small", onclick: () => guard(() => openInChat(pb.projectId, b.sessionId)) }, "Open chat") : null)))));
    }
    if (!rows.length) rows.push(h("p", { class: "today-empty" }, "No cw/ branches waiting. Everything Claude pushed is merged."));
    rows.push(h("p", { class: "muted small-text" }, `Checked ${ago(Date.parse(S.branches.checkedAt))}.`,
      unlinked.length ? ` Not linked to a GitHub repo: ${unlinked.join(", ")}.` : "",
      S.branches.projects.some((p) => p.repo && !p.prsKnown) ? " PR status needs the token's Pull requests: Read permission." : ""));
    if (S.branchesLoading) rows.push(h("p", { class: "muted small-text" }, "Checking again…"));
    bx.replaceChildren(...rows);
  }

  renderTodayOutside(projectIds);

  // Spend
  const sp = t?.spend;
  if (!sp) { $("today-spend").replaceChildren(h("p", { class: "today-empty" }, "Loading…")); return; }
  const bar = (spent, budget) => {
    if (!budget) return null;
    const f = spent / budget;
    return h("span", { class: `budget-bar ${f >= 1 ? "over" : f >= 0.8 ? "warn" : ""}`, title: `${usd(spent)} of ${usd(budget)} this month` }, h("span", { style: `width:${Math.min(100, f * 100).toFixed(1)}%` }));
  };
  const projRows = st.projects.map((p) => ({ p, v: sp.byProject[p.id] ?? { today: 0, month: 0, total: 0, budgetUSD: 0 } }))
    .sort((a, b) => b.v.month - a.v.month || b.v.total - a.v.total);
  const cap = st.hosted?.monthlyBudgetUSD;
  $("today-spend").replaceChildren(h("div", { class: "today-spend" },
    h("table", {},
      h("thead", {}, h("tr", {}, h("th", {}, "Project"), h("th", {}, "Today"), h("th", {}, "This month"), h("th", {}, "All time"), h("th", {}, "Budget"))),
      h("tbody", {}, ...projRows.map(({ p, v }) => h("tr", {},
        h("td", {}, projTag(p.id)), h("td", {}, usd(v.today)), h("td", {}, usd(v.month), bar(v.month, v.budgetUSD)), h("td", {}, usd(v.total)),
        h("td", { class: "muted" }, v.budgetUSD ? usd(v.budgetUSD) : "–")))),
      h("tfoot", {}, h("tr", {}, h("td", {}, "All projects"), h("td", {}, usd(sp.today)), h("td", {}, usd(sp.month), cap ? bar(sp.month, cap) : null), h("td", {}, usd(sp.total)),
        h("td", { class: "muted" }, cap ? `${usd(cap)} cap` : "–")))),
    h("p", { class: "muted small-text" }, "Today is your local day. Month is the calendar month in UTC, the same one the budget cap uses.")));
  // Caps at 80% or more: shown above the table, worst first.
  if (S.alerts?.length) $("today-spend").prepend(h("ul", { class: "spend-alerts" },
    ...S.alerts.map((a) => h("li", { class: `spend-alert ${a.level}` }, h("strong", {}, a.level === "over" ? "Cap reached" : "80%+"), " ", a.text.replace(/^(Heads-up|Spending cap reached): /, "")))));
}
$("today-refresh").onclick = () => guard(async () => { await loadToday(); render(); await loadBranches(true); });
// Keep "Working now" timers moving while Today is on screen.
setInterval(() => {
  if (S.view !== "today") return;
  document.querySelectorAll("#today-running .today-progress").forEach((el) => {
    const s = S.state?.sessions.find((x) => x.id === el.dataset.sid);
    const p = S.feedProgress?.[el.dataset.sid] || s?.progress;
    if (p) el.textContent = progressText(p);
  });
}, 1000);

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
        h("button", { class: "btn small", onclick: () => guard(async () => { await navigator.clipboard.writeText(a.loginCommand); toast("Sign-in command copied"); }) }, "Copy sign-in command"),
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
  es.addEventListener("ops", () => { if (S.view === "ops") loadOps(); }); // an action ran (maybe in another tab)
  es.addEventListener("outside", () => loadOutside(false)); // the PC just sent its session list
  // A cap passed 80% or 100%: the chat gets a note too; this makes sure it's seen from any tab.
  es.addEventListener("alert", (e) => {
    const d = JSON.parse(e.data);
    toast(d.text, 10_000);
    if (S.view === "today" || S.view === "command") loadToday().then(render).catch(() => undefined);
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

refresh().then(() => { connect(); if (S.view === "today") loadBranches(false); else loadOutside(false); }).catch((e) => toast(e.message));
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

// ---------- Command: IT news, vulnerabilities, alerts ----------
// Public feeds (CISA KEV, NVD, CISA advisories, security news RSS, SANS Infocon, status pages),
// fetched and cached by the server (the Worker on hosted). All text goes through h(), and links
// are http(s) only (checked on the server and again here).
S.cmd = { vtab: "kev", vq: "", source: "all", tag: null };
const INTEL_REFRESH_MS = 15 * 60_000;
async function loadIntel(fresh) {
  if (S.intelLoading) return;
  S.intelLoading = true;
  S.intelError = null;
  if (S.view === "command") renderCommand();
  try { S.intel = await api("GET", `/api/intel${fresh ? "?fresh=1" : ""}`); S.intelAt = Date.now(); }
  catch (e) { S.intelError = e.message; }
  finally { S.intelLoading = false; }
  if (S.view === "command") renderCommand();
  renderCommandCount();
}
setInterval(() => { if (S.view === "command" && document.visibilityState === "visible" && Date.now() - (S.intelAt || 0) > INTEL_REFRESH_MS) loadIntel(false); }, 60_000);
function safeHref(u) { try { const p = new URL(u); return p.protocol === "https:" || p.protocol === "http:" ? p.href : null; } catch { return null; } }
function extLink(url, kids, cls) {
  const href = safeHref(url);
  return href ? h("a", { class: cls, href, target: "_blank", rel: "noopener noreferrer" }, kids) : h("span", { class: cls }, kids);
}
function rel(iso) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "";
  const m = Math.max(0, Math.round((Date.now() - t) / 60000));
  return m < 1 ? "just now" : m < 60 ? `${m}m ago` : m < 1440 ? `${Math.round(m / 60)}h ago` : m < 60 * 24 * 60 ? `${Math.round(m / 1440)}d ago` : new Date(t).toLocaleDateString();
}
function commandAlerts() {
  const out = [];
  // Spend caps first: they are about this dashboard, and the user can act on them here.
  for (const a of S.alerts ?? []) out.push({ id: `spend-${a.text}`, level: a.level === "over" ? "critical" : "high", title: a.text, source: "Spend", url: null, at: new Date().toISOString(), local: true });
  return out.concat(S.intel?.alerts ?? []);
}
function renderCommandCount() {
  const n = commandAlerts().filter((a) => a.level === "critical").length;
  const el = $("command-count");
  el.textContent = String(n);
  el.title = `${n} critical alert${n === 1 ? "" : "s"}`;
  el.classList.toggle("hidden", n === 0);
  el.classList.add("hot");
}
function sparkline(values) {
  const NS = "http://www.w3.org/2000/svg";
  const w = 120, hgt = 28, max = Math.max(1, ...values), bw = w / Math.max(1, values.length);
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", `0 0 ${w} ${hgt}`);
  svg.setAttribute("class", "cmd-spark");
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", `KEV additions per day, last ${values.length} days`);
  values.forEach((v, i) => {
    const r = document.createElementNS(NS, "rect");
    const bh = v ? Math.max(3, (v / max) * (hgt - 2)) : 1.5;
    r.setAttribute("x", String(i * bw + 0.75));
    r.setAttribute("y", String(hgt - bh));
    r.setAttribute("width", String(Math.max(1, bw - 1.5)));
    r.setAttribute("height", String(bh));
    r.setAttribute("rx", "1");
    r.setAttribute("class", v ? "on" : "off");
    const t = document.createElementNS(NS, "title");
    t.textContent = `${values.length - 1 - i === 0 ? "today" : `${values.length - 1 - i}d ago`}: ${v}`;
    r.append(t);
    svg.append(r);
  });
  return svg;
}
function kpi(label, value, sub, tone, extra) {
  return h("div", { class: `cmd-kpi ${tone || ""}` },
    h("div", { class: "cmd-kpi-label" }, label),
    h("div", { class: "cmd-kpi-value" }, value),
    h("div", { class: "cmd-kpi-sub" }, sub),
    extra || null);
}
function sevPill(v) {
  if (v.score !== null && v.score !== undefined) return h("span", { class: `cmd-sev ${v.severity}` }, v.score.toFixed(1));
  return h("span", { class: "cmd-sev kev" }, "KEV");
}
function renderCommand() {
  const r = S.intel;
  const date = new Date().toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric" });
  $("cmd-title").textContent = `Threat picture · ${date}`;
  $("cmd-sub").textContent = S.intelError ? `Couldn't load the feeds: ${S.intelError}`
    : !r ? "Loading public feeds…"
    : `Updated ${rel(r.generatedAt)} from ${r.sources.filter((x) => x.ok).length} of ${r.sources.length} sources${S.intelLoading ? " · refreshing…" : ""}`;
  $("cmd-refresh").disabled = !!S.intelLoading;
  const info = r?.infocon;
  const ic = $("cmd-infocon");
  ic.className = `cmd-infocon ${info || "unknown"}`;
  ic.replaceChildren(h("span", { class: "cmd-dot" }), h("span", {}, "Infocon "), h("strong", {}, info ? info.toUpperCase() : "—"));
  const st = r?.stats;
  const crit = commandAlerts().filter((a) => a.level === "critical").length;
  $("cmd-kpis").replaceChildren(
    kpi("Critical alerts", st ? String(crit) : "—", "need a look now", crit ? "hot" : "calm"),
    kpi("Exploited, last 30 days", st ? String(st.kevLast30) : "—", st ? `${st.kevTotal.toLocaleString()} on CISA's KEV list` : "CISA KEV", "warn", st ? sparkline(st.kevDaily) : null),
    kpi("Used by ransomware", st ? String(st.kevRansomware30) : "—", "of those added in 30 days", st?.kevRansomware30 ? "hot" : "calm"),
    kpi("New critical CVEs", st ? String(st.criticalLast7) : "—", "CVSS 9+, last 7 days (NVD)", "info"),
    kpi("CISA advisories", st ? String(st.advisories7) : "—", "this week", "info"),
  );
  $("cmd-health").replaceChildren(...(r?.status?.length ? r.status : []).map((s) =>
    extLink(s.url, [h("span", { class: `cmd-dot ${s.indicator}` }), h("span", { class: "cmd-hname" }, s.name), h("span", { class: "cmd-hdesc" }, s.indicator === "none" ? "Operational" : s.description)], `cmd-hchip ${s.indicator}`)));

  // Alerts
  const alerts = commandAlerts();
  $("cmd-alerts-count").textContent = alerts.length ? String(alerts.length) : "";
  $("cmd-alerts").replaceChildren(...(alerts.length ? alerts.slice(0, 25).map((a) => h("div", { class: `cmd-alert ${a.level}` },
    h("span", { class: "cmd-lvl" }, a.level === "critical" ? "Critical" : a.level === "high" ? "High" : "Info"),
    h("div", { class: "cmd-item-main" },
      a.url ? extLink(a.url, a.title, "cmd-item-title") : h("span", { class: "cmd-item-title" }, a.title),
      h("div", { class: "cmd-meta" }, a.source, a.local ? " · this dashboard" : ` · ${rel(a.at)}`)),
  )) : [h("p", { class: "cmd-empty" }, r ? "No alerts. Quiet out there." : "Loading…")]));

  // Vulnerabilities
  document.querySelectorAll(".cmd-seg-btn").forEach((b) => { const on = b.dataset.vtab === S.cmd.vtab; b.classList.toggle("active", on); b.setAttribute("aria-selected", String(on)); });
  const q = S.cmd.vq.trim().toLowerCase();
  const list = (S.cmd.vtab === "kev" ? r?.kev : r?.nvd) ?? [];
  const shown = list.filter((v) => !q || `${v.cve} ${v.vendor} ${v.product} ${v.title}`.toLowerCase().includes(q));
  $("cmd-vulns").replaceChildren(...(shown.length ? shown.slice(0, 40).map((v) => h("div", { class: "cmd-vuln" },
    sevPill(v),
    h("div", { class: "cmd-item-main" },
      h("div", { class: "cmd-vline" }, extLink(v.url, v.cve, "cmd-cve"),
        v.vendor || v.product ? h("span", { class: "cmd-vp" }, [v.vendor, v.product].filter(Boolean).join(" · ")) : null,
        v.ransomware ? h("span", { class: "cmd-tag hot" }, "ransomware") : null,
        S.cmd.vtab === "nvd" && v.kev ? h("span", { class: "cmd-tag hot" }, "exploited") : null),
      h("div", { class: "cmd-vtitle" }, v.title),
      h("div", { class: "cmd-meta" }, S.cmd.vtab === "kev" ? `Added ${rel(v.published)}${v.dueDate ? ` · federal fix-by ${v.dueDate}` : ""}` : `Published ${rel(v.published)}`)),
  )) : [h("p", { class: "cmd-empty" }, !r ? "Loading…" : q ? "Nothing matches that filter." : S.cmd.vtab === "nvd" ? "No new critical CVEs this week (or NVD didn't answer)." : "CISA's list didn't load.")]));

  // News
  const news = r?.news ?? [];
  const sources = [...new Set(news.map((n) => n.source))];
  const tagCounts = new Map();
  for (const n of news) for (const t of n.tags) tagCounts.set(t, (tagCounts.get(t) || 0) + 1);
  const topTags = [...tagCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([t]) => t);
  const chip = (label, on, onclick, cls = "") => h("button", { class: `cmd-chip ${cls} ${on ? "on" : ""}`, type: "button", onclick }, label);
  $("cmd-news-filters").replaceChildren(
    chip("All", S.cmd.source === "all" && !S.cmd.tag, () => { S.cmd.source = "all"; S.cmd.tag = null; renderCommand(); }),
    ...sources.map((src) => chip(src, S.cmd.source === src, () => { S.cmd.source = S.cmd.source === src ? "all" : src; renderCommand(); })),
    ...topTags.map((t) => chip(`#${t}`, S.cmd.tag === t, () => { S.cmd.tag = S.cmd.tag === t ? null : t; renderCommand(); }, "tagchip")),
  );
  const nshown = news.filter((n) => (S.cmd.source === "all" || n.source === S.cmd.source) && (!S.cmd.tag || n.tags.includes(S.cmd.tag)));
  $("cmd-news-count").textContent = news.length ? String(nshown.length) : "";
  $("cmd-news").replaceChildren(...(nshown.length ? nshown.slice(0, 40).map((n) => h("article", { class: "cmd-story" },
    h("div", { class: "cmd-meta" }, h("span", { class: "cmd-src" }, n.source), ` · ${rel(n.published)}`, ...n.tags.map((t) => h("span", { class: `cmd-tag ${["zero-day", "exploited", "ransomware"].includes(t) ? "hot" : ""}` }, t))),
    extLink(n.url, n.title, "cmd-item-title"),
    n.summary ? h("p", { class: "cmd-summary" }, n.summary) : null,
  )) : [h("p", { class: "cmd-empty" }, r ? "No stories match." : "Loading…")]));

  // Workspace: keeps the Today and Chat features one tap away.
  const stt = S.state;
  const waiting = waitingCount();
  const running = stt ? stt.sessions.filter((x) => x.status === "running" && !x.parentId).length : 0;
  const go = (v, label, sub, tone) => h("button", { class: `cmd-go ${tone || ""}`, type: "button", onclick: () => setView(v) }, h("strong", {}, label), h("span", {}, sub));
  $("cmd-workspace").replaceChildren(h("div", { class: "cmd-gos" },
    go("today", waiting ? `${waiting} need${waiting === 1 ? "s" : ""} you` : "All caught up", "Today: replies, branches, spend", waiting ? "hot" : ""),
    go("chat", running ? `${running} running` : "Open chat", "Chat with any project (@name)"),
    go("costs", stt ? `${usd(S.today?.spend?.today ?? 0)} today` : "Costs", "Spend by project and model"),
  ));

  const failed = (r?.sources ?? []).filter((x) => !x.ok);
  $("cmd-foot").textContent = r ? `Sources: CISA KEV and advisories, NVD, SANS ISC, BleepingComputer, The Hacker News, Krebs on Security, SecurityWeek, and the Anthropic, GitHub and Cloudflare status pages. Free public data, refreshed every 15 minutes.${failed.length ? ` Not answering right now: ${failed.map((x) => x.name).join(", ")}.` : ""}` : "";
  renderCommandCount();
}
$("cmd-refresh").onclick = () => loadIntel(true);
$("cmd-vsearch").oninput = (e) => { S.cmd.vq = e.target.value; renderCommand(); };
document.querySelectorAll(".cmd-seg-btn").forEach((b) => { b.onclick = () => { S.cmd.vtab = b.dataset.vtab; renderCommand(); }; });

// ---------- Ops: sysadmin and network operations ----------
// Fleet health and actions through providers (src/ops/). Every action: preview (steps, impact,
// back-out) -> typed confirmation for destructive ones -> run -> audit log. The server enforces
// all of it; this page only shows it. On the hosted site and in demo mode the fleet is made up.
S.ops = { data: null, error: null, loading: false, selected: null, filter: "all", q: "" };
const KIND_LABEL = { server: "Server", workstation: "Workstation", switch: "Switch", router: "Router", firewall: "Firewall", "access-point": "Access point" };
const NET_KINDS = ["switch", "router", "firewall", "access-point"];
async function loadOps() {
  if (S.ops.loading) return;
  S.ops.loading = true;
  try { S.ops.data = await api("GET", "/api/ops"); S.ops.error = null; }
  catch (e) { S.ops.error = e.message; }
  finally { S.ops.loading = false; }
  renderOpsCount();
  if (S.view === "ops") renderOps();
}
const worstDisk = (m) => m.disks.reduce((w, d) => (!w || d.usedGB / d.sizeGB > w.usedGB / w.sizeGB ? d : w), null);
const critPatches = (m) => (m.patches?.pending ?? []).filter((p) => p.severity === "critical").length;
function opsIssues(m) {
  const out = [];
  if (m.status === "offline") out.push(`offline since ${rel(m.lastSeen)}`);
  for (const d of m.disks) if (d.usedGB / d.sizeGB >= 0.85) out.push(`${d.mount} ${Math.round((d.usedGB / d.sizeGB) * 100)}% full`);
  for (const s of m.services) if (s.state === "failed") out.push(`${s.display} failed`);
  if (m.cpu >= 0.9) out.push(`CPU ${pct(m.cpu)}`);
  if (m.mem >= 0.9) out.push(`memory ${pct(m.mem)}`);
  const cp = critPatches(m);
  if (cp) out.push(`${cp} critical patch${cp === 1 ? "" : "es"}`);
  if (m.patches?.rebootPending) out.push("restart pending");
  for (const a of m.accounts) if (a.locked) out.push(`${a.name} locked`);
  for (const i of m.interfaces) if (i.errors > 1000) out.push(`${i.name} ${num(i.errors)} errors`);
  if (m.backup && !m.backup.ok) out.push("last backup failed");
  return out;
}
function renderOpsCount() {
  const ms = S.ops.data?.machines ?? [];
  const n = ms.filter((m) => m.status !== "online").length;
  const el = $("ops-count");
  el.textContent = String(n);
  el.title = `${n} machine${n === 1 ? "" : "s"} need${n === 1 ? "s" : ""} a look`;
  el.classList.toggle("hidden", n === 0);
}
function meter(v, label) {
  const tone = v >= 0.9 ? "hot" : v >= 0.8 ? "warn" : "ok";
  return h("span", { class: `ops-meter ${tone}`, title: label ? `${label}: ${pct(v)}` : pct(v) },
    h("span", { class: "ops-meter-bar" }, h("span", { style: `width:${Math.min(100, Math.round(v * 100))}%` })),
    h("span", { class: "ops-meter-num" }, pct(v)));
}
function statusDot(st) { return h("span", { class: `ops-dot ${st}`, title: st }); }
function riskPill(r) { return h("span", { class: `ops-risk ${r}` }, `${r} risk`); }

function renderOps() {
  const d = S.ops.data;
  const ms = d?.machines ?? [];
  const demo = ms.some((m) => m.demo);
  $("ops-demo").classList.toggle("hidden", !demo);
  const off = ms.filter((m) => m.status === "offline").length;
  const deg = ms.filter((m) => m.status === "degraded").length;
  $("ops-sub").textContent = S.ops.error ? `Couldn't load the fleet: ${S.ops.error}`
    : !d ? "Loading…"
    : `${ms.length} machines and devices across ${new Set(ms.map((m) => m.site)).size} sites · ${deg} degraded · ${off} offline${demo ? " · sample data, nothing real is touched" : ""}`;
  const fullDisks = ms.reduce((n, m) => n + m.disks.filter((x) => x.usedGB / x.sizeGB >= 0.85).length, 0);
  const crit = ms.filter((m) => critPatches(m) > 0).length;
  const failed = ms.reduce((n, m) => n + m.services.filter((s) => s.state === "failed").length, 0);
  const locked = ms.reduce((n, m) => n + m.accounts.filter((a) => a.locked).length, 0);
  $("ops-kpis").replaceChildren(
    kpi("Online", d ? `${ms.length - off}/${ms.length}` : "—", `${deg} degraded, ${off} offline`, deg + off ? "warn" : "calm"),
    kpi("Disks 85%+ full", d ? String(fullDisks) : "—", "grow, or clear temp", fullDisks ? "hot" : "calm"),
    kpi("Critical patches", d ? String(crit) : "—", "machines with critical updates", crit ? "warn" : "calm"),
    kpi("Failed services", d ? String(failed) : "—", "set to start automatically", failed ? "hot" : "calm"),
    kpi("Locked accounts", d ? String(locked) : "—", "check before unlocking", locked ? "info" : "calm"),
  );
  const chip = (label, key) => h("button", { class: `cmd-chip ${S.ops.filter === key ? "on" : ""}`, type: "button", onclick: () => { S.ops.filter = key; renderOps(); } }, label);
  $("ops-filters").replaceChildren(chip("All", "all"), chip("Needs a look", "issues"), chip("Servers", "server"), chip("Workstations", "workstation"), chip("Network", "net"));
  const q = S.ops.q.trim().toLowerCase();
  const shown = ms.filter((m) => (S.ops.filter === "all" || (S.ops.filter === "issues" ? opsIssues(m).length > 0 : S.ops.filter === "net" ? NET_KINDS.includes(m.kind) : m.kind === S.ops.filter))
    && (!q || `${m.name} ${m.role} ${m.site} ${m.os} ${m.ip}`.toLowerCase().includes(q)))
    .sort((a, b) => opsIssues(b).length - opsIssues(a).length || a.name.localeCompare(b.name));
  $("ops-fleet-count").textContent = d ? String(shown.length) : "";
  $("ops-list").replaceChildren(...(shown.length ? shown.map((m) => {
    const wd = worstDisk(m);
    const issues = opsIssues(m);
    return h("button", { class: `ops-row ${S.ops.selected === m.id ? "sel" : ""} ${m.status}`, type: "button", role: "listitem", onclick: () => { S.ops.selected = m.id; renderOps(); if (matchMedia("(max-width: 1000px)").matches) $("ops-detail").scrollIntoView({ behavior: "smooth", block: "start" }); } },
      h("span", { class: "ops-row-main" },
        h("span", { class: "ops-row-name" }, statusDot(m.status), h("strong", {}, m.name), h("span", { class: "ops-kind" }, KIND_LABEL[m.kind] || m.kind)),
        h("span", { class: "ops-row-sub" }, `${m.role} · ${m.site} · ${m.ip}`),
        issues.length ? h("span", { class: "ops-row-issues" }, issues.slice(0, 3).join(" · ")) : null),
      h("span", { class: "ops-row-meters" },
        m.status === "offline" ? h("span", { class: "ops-muted" }, `seen ${rel(m.lastSeen)}`) : [meter(m.cpu, "CPU"), meter(m.mem, "Memory")],
        wd ? h("span", { class: "ops-disk-mini", title: `Fullest volume ${wd.mount}` }, h("span", { class: "ops-mini-label" }, wd.mount), meter(wd.usedGB / wd.sizeGB, wd.mount)) : null));
  }) : [h("p", { class: "cmd-empty" }, !d ? "Loading…" : "Nothing matches.")]));
  if (!S.ops.selected || !ms.some((m) => m.id === S.ops.selected)) S.ops.selected = shown[0]?.id ?? null;
  renderOpsDetail(ms.find((m) => m.id === S.ops.selected));
  renderOpsAudit();
  renderOpsCaps();
}

function opsActionsFor(m, target) {
  return (S.ops.data?.actions ?? []).filter((a) => a.kinds.includes(m.kind) && a.providers.includes(m.provider) && a.target === target);
}
function actBtn(m, a, target, label) {
  return h("button", { class: `ops-act ${a.destructive ? "danger" : ""}`, type: "button", title: a.description, disabled: m.status === "offline" ? true : undefined,
    onclick: () => opsStart(m, a, target) }, label || a.label);
}
function renderOpsDetail(m) {
  const root = $("ops-detail");
  if (!m) { root.replaceChildren(h("p", { class: "cmd-empty" }, S.ops.data ? "Pick a machine." : "Loading…")); return; }
  const sec = (title, ...kids) => h("div", { class: "ops-sec" }, h("h4", {}, title), ...kids);
  const pick = (target, ids) => opsActionsFor(m, target).filter((a) => ids.includes(a.id));
  const issues = opsIssues(m);
  const parts = [
    h("header", { class: "ops-dh" },
      h("div", {}, h("div", { class: "ops-dname" }, statusDot(m.status), m.name, m.demo ? h("span", { class: "ops-demo small" }, "DEMO") : null),
        h("div", { class: "cmd-meta" }, `${KIND_LABEL[m.kind]} · ${m.role} · ${m.os} · ${m.site} · ${m.ip}`),
        h("div", { class: "cmd-meta" }, m.status === "offline" ? `Offline, last seen ${rel(m.lastSeen)}. Actions run when it checks in again.` : `Up ${m.uptimeHours >= 48 ? `${Math.round(m.uptimeHours / 24)} days` : `${m.uptimeHours} h`} · seen ${rel(m.lastSeen)}`))),
    issues.length ? h("div", { class: "ops-issues" }, ...issues.map((x) => h("span", { class: "cmd-tag hot" }, x))) : null,
    m.status !== "offline" && (m.kind === "server" || m.kind === "workstation" || m.cpu) ? h("div", { class: "ops-facts" },
      h("span", {}, "CPU ", meter(m.cpu)), h("span", {}, "Memory ", meter(m.mem)), m.tempGB ? h("span", {}, `Temp files ${m.tempGB} GB`) : null) : null,
  ];
  const machineActs = opsActionsFor(m, null);
  if (machineActs.length) parts.push(sec("Actions", h("div", { class: "ops-acts" }, ...machineActs.map((a) => actBtn(m, a, null)))));
  if (m.disks.length) parts.push(sec("Volumes", ...m.disks.map((d) => h("div", { class: "ops-item" },
    h("div", { class: "ops-item-main" }, h("strong", {}, d.mount), h("span", { class: "ops-muted" }, ` ${d.label} · ${d.fs} · ${d.usedGB} of ${d.sizeGB} GB${d.growableGB ? ` · ${d.growableGB} GB unallocated` : ""}`), meter(d.usedGB / d.sizeGB, d.mount)),
    h("div", { class: "ops-acts" }, ...pick("disk", ["volume.grow", "volume.shrink"]).map((a) => actBtn(m, a, d.id, a.id === "volume.grow" ? "Grow" : "Shrink")))))));
  if (m.services.length) parts.push(sec("Services", ...m.services.map((s) => h("div", { class: "ops-item" },
    h("div", { class: "ops-item-main" }, h("span", { class: `ops-state ${s.state}` }, s.state), h("strong", {}, s.display), h("span", { class: "ops-muted" }, ` ${s.name} · ${s.startup}${s.critical ? " · critical" : ""}`)),
    h("div", { class: "ops-acts" }, ...pick("service", s.state === "running" ? ["service.restart", "service.stop"] : ["service.start"]).map((a) => actBtn(m, a, s.name, a.label.replace(" service", ""))))))));
  if (m.accounts.length) parts.push(sec("Accounts", ...m.accounts.map((a) => h("div", { class: "ops-item" },
    h("div", { class: "ops-item-main" }, a.locked ? h("span", { class: "ops-state failed" }, "locked") : h("span", { class: "ops-state running" }, "active"), h("strong", {}, a.display),
      h("span", { class: "ops-muted" }, ` ${a.name}${a.admin ? " · admin" : ""}${a.failedLogons ? ` · ${a.failedLogons} failed sign-ins` : ""}${a.lastLogon ? ` · last sign-in ${rel(a.lastLogon)}` : ""}${a.mustChangePassword ? " · must change password" : ""}`)),
    h("div", { class: "ops-acts" }, ...pick("account", [a.locked ? "account.unlock" : "account.lock", ...(a.mustChangePassword ? [] : ["account.force-reset"])]).map((x) => actBtn(m, x, a.name, x.id === "account.force-reset" ? "New password" : x.label.replace(" account", ""))))))));
  if (m.interfaces.length) parts.push(sec("Interfaces", ...m.interfaces.map((i) => h("div", { class: "ops-item" },
    h("div", { class: "ops-item-main" }, h("span", { class: `ops-state ${i.adminState === "down" ? "stopped" : i.state === "up" ? "running" : "failed"}` }, i.adminState === "down" ? "shut" : i.state),
      h("strong", {}, i.name), h("span", { class: "ops-muted" }, ` ${i.description}${i.vlan ? ` · VLAN ${i.vlan}` : ""}${i.ip ? ` · ${i.ip}` : ""} · ${i.speedMbps >= 1000 ? `${i.speedMbps / 1000} Gb` : `${i.speedMbps} Mb`}${i.uplink ? " · uplink" : ""}${i.errors ? ` · ${num(i.errors)} errors` : ""}`),
      i.state === "up" ? meter(i.utilization, "Utilization") : null),
    h("div", { class: "ops-acts" }, ...pick("interface", [i.adminState === "down" ? "interface.enable" : "interface.disable", ...(i.uplink ? [] : ["interface.vlan"])]).map((a) => actBtn(m, a, i.name, a.id === "interface.disable" ? "Shut" : a.id === "interface.enable" ? "Bring up" : "VLAN")))))));
  if (m.firewallRules.length) parts.push(sec("Firewall rules", ...m.firewallRules.map((r) => h("div", { class: "ops-item" },
    h("div", { class: "ops-item-main" }, h("span", { class: `ops-state ${r.action === "deny" ? "failed" : "running"}` }, r.action), h("strong", {}, r.id), h("span", { class: "ops-muted" }, ` ${r.source} → ${r.dest} port ${r.port}${r.note ? ` · ${r.note}` : ""}${r.createdBy === "dashboard" ? " · added here" : ""}`)),
    h("div", { class: "ops-acts" }, ...(r.createdBy === "dashboard" ? pick("rule", ["firewall.unblock"]).map((a) => actBtn(m, a, r.id, "Remove")) : []))))));
  if (m.patches) parts.push(sec("Patches", h("div", { class: "ops-muted" }, `${m.patches.pending.length} pending · last patched ${rel(m.patches.lastPatched)}${m.patches.rebootPending ? " · restart pending" : ""}`),
    ...m.patches.pending.slice(0, 8).map((p) => h("div", { class: "ops-item slim" }, h("div", { class: "ops-item-main" }, h("span", { class: `ops-state ${p.severity === "critical" ? "failed" : "stopped"}` }, p.severity), h("strong", {}, p.id), h("span", { class: "ops-muted" }, ` ${p.title}`))))));
  if (m.backup) parts.push(sec("Backup", h("div", { class: "ops-muted" }, `Last run ${rel(m.backup.lastRun)} · ${m.backup.ok ? "OK" : "FAILED"} · ${m.backup.sizeGB} GB to ${m.backup.target}`)));
  root.replaceChildren(...parts);
}

function renderOpsAudit() {
  const list = S.ops.data?.audit ?? [];
  $("ops-audit-count").textContent = list.length ? String(list.length) : "";
  const label = { preview: "Preview", executed: "Ran", failed: "Failed", refused: "Refused" };
  $("ops-audit").replaceChildren(...(list.length ? list.slice(0, 60).map((a) => h("div", { class: `ops-audit-row ph-${a.phase}` },
    h("span", { class: "ops-phase" }, label[a.phase] || a.phase),
    h("div", { class: "cmd-item-main" },
      h("div", { class: "ops-audit-msg" }, a.message),
      h("div", { class: "cmd-meta" }, `${rel(a.at)} · ${a.user} · ${a.machineName} · ${a.action}${a.target ? ` ${a.target}` : ""}${a.demo ? " · demo" : ""}`),
      a.phase === "executed" && a.backout ? h("div", { class: "cmd-meta" }, `Back-out: ${a.backout}`) : null),
  )) : [h("p", { class: "cmd-empty" }, "Nothing yet. Previews, runs and refusals show up here.")]));
}

function renderOpsCaps() {
  const d = S.ops.data;
  if (!d) return;
  const ready = d.capabilities.reduce((n, c) => n + c.items.filter((i) => i.status === "ready").length, 0);
  const all = d.capabilities.reduce((n, c) => n + c.items.length, 0);
  $("ops-caps-count").textContent = `${ready}/${all} ready`;
  $("ops-providers").replaceChildren(...d.providers.map((p) => h("div", { class: `ops-prov ${p.configured ? "on" : "off"}` },
    statusDot(p.configured ? "online" : "offline"), h("strong", {}, p.label), h("span", { class: "ops-muted" }, ` ${p.detail}`))),
    ...(d.errors ?? []).map((e) => h("div", { class: "ops-prov off" }, statusDot("degraded"), h("strong", {}, e.provider), h("span", { class: "ops-muted" }, ` ${e.error}`))));
  $("ops-caps").replaceChildren(...d.capabilities.map((c) => h("div", { class: "ops-cap" },
    h("div", { class: "ops-cap-area" }, c.area),
    h("div", { class: "ops-cap-items" }, ...c.items.map((i) => h("span", { class: `ops-cap-item ${i.status}`, title: i.status === "ready" ? "Available" : "Planned" }, i.name))))));
}

// ---------- action flow: parameters -> preview -> confirm -> result ----------
function opsDialog(...kids) {
  const d = $("ops-dlg");
  $("ops-dlg-body").replaceChildren(...kids.filter((k) => k !== null && k !== undefined && k !== false));
  if (!d.open) d.showModal();
  return d;
}
function opsClose() { const d = $("ops-dlg"); if (d.open) d.close(); }
$("ops-dlg").addEventListener("click", (e) => { if (e.target === $("ops-dlg")) opsClose(); });
function opsStart(m, a, target) {
  if (!a.params.length) return opsPreview({ machineId: m.id, action: a.id, target, params: {} });
  const inputs = {};
  const fields = a.params.map((p) => {
    const input = p.type === "select"
      ? h("select", {}, ...p.options.map((o) => h("option", { value: o.value, selected: String(p.default) === o.value ? true : undefined }, o.label)))
      : h("input", { type: p.type === "number" ? "number" : "text", min: p.min, max: p.max, value: p.default ?? "", placeholder: p.help || "", inputmode: p.type === "number" ? "numeric" : undefined });
    inputs[p.name] = input;
    return h("label", { class: "ops-field" }, p.label, input, p.help ? h("span", { class: "ops-muted" }, p.help) : null);
  });
  const go = (e) => { e.preventDefault(); const params = {}; for (const [k, el] of Object.entries(inputs)) params[k] = el.value; opsPreview({ machineId: m.id, action: a.id, target, params }); };
  opsDialog(h("form", { class: "ops-form", onsubmit: go },
    h("h3", { id: "ops-dlg-title" }, `${a.label} · ${m.name}${target ? ` · ${target}` : ""}`),
    h("p", { class: "ops-muted" }, a.description),
    ...fields,
    h("div", { class: "ops-dlg-actions" }, h("button", { type: "button", class: "btn", onclick: opsClose }, "Cancel"), h("button", { type: "submit", class: "btn primary" }, "Preview"))));
  Object.values(inputs)[0]?.focus();
}
async function opsPreview(req) {
  opsDialog(h("p", { class: "ops-muted" }, "Preparing the preview…"));
  let plan;
  try { plan = await api("POST", "/api/ops/preview", req); }
  catch (e) {
    loadOps();
    return opsDialog(h("h3", { id: "ops-dlg-title" }, "Can't do that"), h("p", {}, e.message), h("p", { class: "ops-muted" }, "Nothing was changed. This was written to the audit log."),
      h("div", { class: "ops-dlg-actions" }, h("button", { type: "button", class: "btn primary", onclick: opsClose }, "OK")));
  }
  loadOps();
  const confirm = plan.destructive ? h("input", { type: "text", autocomplete: "off", spellcheck: "false", "aria-label": `Type ${plan.confirmPhrase} to confirm`, placeholder: plan.confirmPhrase }) : null;
  const run = h("button", { type: "button", class: `btn primary ${plan.destructive ? "danger" : ""}`, disabled: plan.destructive ? true : undefined }, plan.demo ? "Run (demo)" : "Run");
  if (confirm) confirm.oninput = () => { run.disabled = confirm.value.trim() !== plan.confirmPhrase; };
  run.onclick = () => opsExecute(plan, confirm ? confirm.value : "");
  opsDialog(
    h("h3", { id: "ops-dlg-title" }, plan.summary),
    h("div", { class: "ops-plan-tags" }, riskPill(plan.risk), plan.destructive ? h("span", { class: "ops-risk high" }, "needs confirmation") : null, plan.demo ? h("span", { class: "ops-demo small" }, "DEMO: sample data only") : null),
    ...plan.warnings.map((w) => h("p", { class: "ops-warn" }, w)),
    h("div", { class: "ops-plan-sec" }, h("h4", {}, "Steps"), h("ol", {}, ...plan.steps.map((s) => h("li", {}, s)))),
    h("div", { class: "ops-plan-sec" }, h("h4", {}, "Impact"), h("p", {}, plan.impact)),
    h("div", { class: "ops-plan-sec" }, h("h4", {}, "Back-out"), h("p", {}, plan.backout)),
    confirm ? h("label", { class: "ops-field ops-confirm" }, h("span", {}, "Type ", h("code", {}, plan.confirmPhrase), " to run this"), confirm) : null,
    h("p", { class: "ops-muted small-text" }, "This preview is good for 10 minutes and runs once. Nothing has changed yet."),
    h("div", { class: "ops-dlg-actions" }, h("button", { type: "button", class: "btn", onclick: opsClose }, "Cancel"), run));
  (confirm || run).focus();
}
async function opsExecute(plan, confirmText) {
  opsDialog(h("p", { class: "ops-muted" }, `Running: ${plan.summary}…`));
  let r;
  try { r = await api("POST", "/api/ops/execute", { planId: plan.id, confirm: confirmText }); }
  catch (e) {
    loadOps();
    return opsDialog(h("h3", { id: "ops-dlg-title" }, "Didn't run"), h("p", {}, e.message), h("p", { class: "ops-muted" }, `Back-out if anything changed: ${plan.backout}`),
      h("div", { class: "ops-dlg-actions" }, h("button", { type: "button", class: "btn primary", onclick: opsClose }, "OK")));
  }
  await loadOps();
  const undo = r.result.undo;
  opsDialog(
    h("h3", { id: "ops-dlg-title" }, r.result.ok ? "Done" : "Failed"),
    h("p", {}, r.result.message),
    r.result.details.length ? h("ul", { class: "ops-muted" }, ...r.result.details.map((x) => h("li", {}, x))) : null,
    h("div", { class: "ops-plan-sec" }, h("h4", {}, "Back-out"), h("p", {}, plan.backout)),
    h("div", { class: "ops-dlg-actions" },
      undo ? h("button", { type: "button", class: "btn", title: "Shows a preview of the undo first", onclick: () => opsPreview(undo) }, "Undo…") : null,
      h("button", { type: "button", class: "btn primary", onclick: opsClose }, "Close")));
}
$("ops-refresh").onclick = () => loadOps();
$("ops-search").oninput = (e) => { S.ops.q = e.target.value; renderOps(); };
if (S.view === "ops") loadOps();
