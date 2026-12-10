// Help: a step-by-step walkthrough (spotlight + card) and a plain-language glossary.
// Uses only textContent; no HTML strings from data.
(function () {
  const TOUR_KEY = "cw.tourDone";
  const el = (tag, attrs = {}, ...kids) => {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k.startsWith("on")) n.addEventListener(k.slice(2), v);
      else if (k === "class") n.className = v;
      else n.setAttribute(k, v);
    }
    for (const k of kids.flat()) if (k !== null && k !== undefined && k !== "") n.append(k instanceof Node ? k : String(k));
    return n;
  };
  const visible = (sel) => {
    const n = document.querySelector(sel);
    if (!n) return null;
    const r = n.getBoundingClientRect();
    return r.width > 0 && r.height > 0 ? n : null;
  };

  // Each step points at the first selector that is on screen; if none is, the card is centred.
  const STEPS = [
    { at: [".brand"], title: "What this app does",
      text: "You chat with Claude about one of your project folders, and Claude can read and change the code there. For every message, the app picks the cheapest Claude model that can do the job well, so you don't have to." },
    { at: [".tab[data-view=command]"], title: "Command: the IT picture",
      text: "The app opens here. Alerts, vulnerabilities attackers are exploiting now (CISA's KEV list), new critical CVEs (NVD), security news and the status of Anthropic, GitHub and Cloudflare, from free public feeds every 15 minutes. Your workspace box jumps to Today and Chat." },
    { at: [".tab[data-view=ops]"], title: "Ops: run your machines and network",
      text: "Health of every server, workstation, switch, router, firewall and access point (disk, CPU, services, patches), and actions on them: grow a volume, restart a service, clear temp files, lock an account, shut a port and more. Every action shows a preview with its back-out first, destructive ones need the machine's name typed, and all of it goes in the audit log. On the hosted site the machines are made-up demo data." },
    { at: [".tab[data-view=today]"], title: "Today: what needs you",
      text: "It lists replies you haven't read yet, sessions that stopped, cw/ branches on GitHub waiting to be merged, work you did outside the dashboard (Claude Code, Claude Code on the web, Cowork), and what you've spent today and this month in every project. Open in chat jumps to that conversation." },
    { at: ["#cv-msg", "#picker-btn"], title: "1. One chat for every project",
      text: "Type @ and a project name, then your task, for example \"@orchaestra fix the printer timeout\". Your next messages stay on that project until you @ another one. Each project keeps its own conversation with Claude underneath." },
    { at: ["#cv-project", "#picker-btn"], title: "2. Or switch by hand",
      text: "Click the project name here, a project on the left, or press Ctrl+K. New chat starts a fresh conversation in that project; older ones stay under the Sessions tab." },
    { at: ["#cv-model", "#cv-route", "#sv-badges"], title: "3. Model and effort",
      text: "Leave both on Auto and the app picks the cheapest model that can do the job. Tap the chip above the chat (it shows the model, effort and cost) to pick a model or effort; that keeps this project's chat on it until you set Auto again." },
    { at: ["#cv-costs", "#cv-route", ".tab[data-view=costs]"], title: "4. See what it costs",
      text: "Every reply shows the project, the model, the effort and its cost. The line at the top adds up this chat, this project and all projects. The Costs tab has the breakdown." },
    { at: [".tab[data-view=sessions]"], title: "5. The full controls",
      text: "The Sessions tab has every conversation per project, with Force stop, Switch (shows the cost first), Sub-session and the security floor override." },
    { at: ["#help-btn"], title: "Help is always here",
      text: "Click Help at any time for this tour again and for what each word on screen means." },
  ];

  let i = 0;
  let layer = null;
  function stop(done) {
    if (layer) { layer.remove(); layer = null; }
    window.removeEventListener("resize", draw);
    if (done) try { localStorage.setItem(TOUR_KEY, "1"); } catch { /* private window */ }
  }
  function draw() {
    if (!layer) return;
    const step = STEPS[i];
    const target = step.at.map(visible).find(Boolean);
    layer.replaceChildren();
    const spot = el("div", { class: "tour-spot" });
    const card = el("div", { class: "tour-card card", role: "dialog", "aria-label": step.title },
      el("div", { class: "muted small-text" }, `Step ${i + 1} of ${STEPS.length}`),
      el("h3", {}, step.title),
      el("p", {}, step.text),
      el("div", { class: "tour-actions" },
        el("button", { class: "btn small", type: "button", onclick: () => stop(true) }, "Skip tour"),
        el("span", { class: "row-actions" },
          i > 0 ? el("button", { class: "btn", type: "button", onclick: () => { i--; draw(); } }, "Back") : "",
          el("button", { class: "btn primary", type: "button", onclick: () => { if (i < STEPS.length - 1) { i++; draw(); } else stop(true); } }, i < STEPS.length - 1 ? "Next" : "Done"))));
    layer.append(spot, card);
    if (target) {
      target.scrollIntoView({ block: "nearest" });
      const r = target.getBoundingClientRect();
      const pad = 6;
      Object.assign(spot.style, { left: `${r.left - pad}px`, top: `${r.top - pad}px`, width: `${r.width + pad * 2}px`, height: `${r.height + pad * 2}px` });
      const cw = Math.min(380, window.innerWidth - 32);
      const below = r.bottom + 12 + 220 < window.innerHeight;
      const top = below ? r.bottom + 12 : Math.max(16, r.top - 12 - card.offsetHeight - 200);
      Object.assign(card.style, { width: `${cw}px`, left: `${Math.max(16, Math.min(r.left, window.innerWidth - cw - 16))}px`, top: `${Math.max(16, top)}px` });
      if (!below) requestAnimationFrame(() => { card.style.top = `${Math.max(16, r.top - 12 - card.offsetHeight)}px`; });
    } else {
      spot.classList.add("none");
      Object.assign(card.style, { width: `${Math.min(420, window.innerWidth - 32)}px`, left: "50%", top: "30%", transform: "translateX(-50%)" });
    }
    card.querySelector(".btn.primary").focus();
  }
  function startTour() {
    stop(false);
    i = 0;
    layer = el("div", { class: "tour", onkeydown: (e) => { if (e.key === "Escape") stop(true); } });
    document.body.append(layer);
    window.addEventListener("resize", draw);
    draw();
  }

  // Plain-language glossary, shown in the Help dialog.
  const GLOSSARY = [
    ["Command", "The home screen: the IT command center. Alerts (newly exploited vulnerabilities, CISA advisories this week, service outages, a raised SANS threat level, and your spend caps), vulnerabilities (Exploited = CISA's Known Exploited Vulnerabilities list; New critical = CVSS 9+ CVEs from NVD in the last 7 days), and security news. Public sources only, no keys, refreshed every 15 minutes."],
    ["Ops", "Sysadmin and network operations. Each kind of machine or device is reached through a provider. The demo provider is a made-up fleet (the only one the hosted site loads); real machines will use an agent on each host that only connects outwards (see docs/ops.md)."],
    ["Preview and back-out", "Before an Ops action runs you see exactly what it will do, what it affects and how to undo it. Nothing changes until you press Run. A preview is good for 10 minutes and can be used once."],
    ["Typed confirmation", "Actions that can lose data, cause an outage or lock someone out (shrink a volume, stop a critical service, restart a machine, shut a port) only run after you type the machine's name."],
    ["KEV", "CISA's Known Exploited Vulnerabilities catalog: flaws attackers are known to be using. Fix these first. 'Federal fix-by' is the deadline CISA sets for US federal agencies; a useful yardstick for everyone."],
    ["Infocon", "The SANS Internet Storm Center's overall internet threat level: green (normal), yellow, orange, red."],
    ["Today", "Needs you: replies you haven't opened yet and sessions that stopped. A reply counts as read once you open it, see it in the Chat tab, or press Done. Branches to merge: cw/ branches on GitHub with commits your main branch doesn't have yet (hosted dashboard, or projects cloned from Settings)."],
    ["Outside the wrapper", "Work you did without the dashboard. Claude Code on the web: claude/ branches on GitHub. Pushed branch: any other branch pushed to GitHub, for example from Claude Code on your PC. Claude Code and Cowork: sessions on your PC (last 7 days), matched to a project by folder. The dashboard can't see chats on claude.ai, and can't read Claude Code or Cowork conversations themselves, only their titles."],
    ["PC sync", "The hosted dashboard runs in the cloud, so it can't read your PC. On the PC, run  cw sync --setup  once (dashboard address plus a Cloudflare Access service token), then  cw sync --every 10  at logon. It sends session titles, folders and times only, never the chats. See deploy/cloudflare/README.md, section PC sync."],
    ["Auto (router decides)", "For each message the app picks the model and effort. Simple asks go to Haiku (cheapest), normal work to Sonnet, hard problems to Opus or Fable. It only switches between messages, never in the middle of one."],
    ["Security and database work", "Anything that looks like security or database schema changes always gets Opus or better for the rest of that session. You can lift this per session, and that is logged."],
    ["Model", "Which Claude answered: Haiku, Sonnet, Opus or Fable, from cheapest to most capable."],
    ["Effort", "How hard the model thinks before answering: low, medium, high or xhigh. Higher is slower and costs more."],
    ["Cache hit", "How much of the conversation Claude could reuse from its memory instead of reading it again. Higher is cheaper. It drops after the model changes."],
    ["Cost", "What the session has cost so far in US dollars, from Anthropic's prices."],
    ["Why this model", "One line on why the app picked this model for the last message, or why it didn't switch."],
    ["Pin", "Force a session to one model. The app stops choosing until you set it back to Auto."],
    ["Force stop", "Stops Claude in the middle of an answer."],
    ["Switch…", "Move the session to another model now. It shows what that would cost before you confirm."],
    ["Sub-session…", "Hand one side task to a separate session, for example to Haiku for a quick lookup, without disturbing this one."],
    ["Sign-in", "Live sessions run Claude Code, so they use Claude Code's own sign-in: your Claude account (subscription) or an API key. The badge at the top says which. If it says Not signed in, follow the steps in the red banner."],
    ["@project", "In the Chat tab, type @ and a project name anywhere in a message to send it to that project, e.g. @orchaestra. Messages without an @ go to the last project you used. Ctrl+K also switches."],
    ["New chat", "Starts a fresh conversation in the current project. Claude won't remember the old one; it stays under Sessions."],
    ["Project", "A folder on your computer. Sessions run inside it, so Claude can read and edit the files there."],
  ];
  function openHelp() {
    const d = document.getElementById("dlg");
    document.getElementById("dlg-title").textContent = "Help";
    document.getElementById("dlg-ok").classList.add("hidden");
    d.onclose = () => document.getElementById("dlg-ok").classList.remove("hidden");
    document.getElementById("dlg-body").replaceChildren(
      el("p", {}, "In the Chat tab, type @ and a project name, then what you want done, and press Enter. The app chooses the Claude model for each message and shows what each reply cost."),
      el("p", { class: "row-actions" },
        el("button", { class: "btn primary", type: "button", onclick: () => { d.close(); startTour(); } }, "Take the 1-minute tour"),
        el("button", { class: "btn", type: "button", onclick: () => { d.close(); document.getElementById("test-conn").click(); } }, "Test connection")),
      el("p", { class: "muted small-text" }, "Message not getting a reply? The chat shows why in an orange note. Test connection checks sign-in, the project folder, and that Claude answers."),
      el("h4", {}, "What the words mean"),
      el("dl", { class: "glossary" }, ...GLOSSARY.flatMap(([t, dsc]) => [el("dt", {}, t), el("dd", {}, dsc)])),
    );
    d.showModal();
  }

  window.CWHelp = { startTour, openHelp, GLOSSARY };
  document.getElementById("help-btn").addEventListener("click", openHelp);
  // First visit: start the tour once the page has rendered.
  let done = false;
  try { done = localStorage.getItem(TOUR_KEY) === "1"; } catch { /* ignore */ }
  if (!done) setTimeout(startTour, 900);
})();
