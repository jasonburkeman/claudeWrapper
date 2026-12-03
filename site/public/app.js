// Loads prompt.md into the page and copies it to the clipboard. No dependencies.
(function () {
  const pre = document.getElementById("prompt");
  const status = document.getElementById("copy-status");
  const buttons = [document.getElementById("copy"), document.getElementById("copy2")];
  let text = "";

  fetch("prompt.md", { cache: "no-cache" })
    .then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.text(); })
    .then((t) => {
      text = t;
      pre.textContent = t;
      buttons.forEach((b) => { b.disabled = false; });
    })
    .catch((e) => {
      pre.textContent = `Couldn't load the prompt (${e.message}). Use "Download .md" instead. If you opened this file directly from disk, serve the folder instead, for example: npx wrangler pages dev site`;
    });

  async function copy() {
    let ok = false;
    try {
      await navigator.clipboard.writeText(text);
      ok = true;
    } catch {
      // Fallback for browsers without clipboard access: select the text so Ctrl+C works.
      const range = document.createRange();
      range.selectNodeContents(pre);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      try { ok = document.execCommand("copy"); } catch { ok = false; }
    }
    status.textContent = ok ? "Copied. Paste it into Claude Code." : "Selected. Press Ctrl+C to copy.";
    setTimeout(() => { status.textContent = ""; }, 4000);
  }
  buttons.forEach((b) => b.addEventListener("click", copy));
})();
