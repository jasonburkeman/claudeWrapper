// Which credentials will live sessions use? The Agent SDK runs its own copy of Claude Code, so it
// uses whatever Claude Code itself is signed in with (in the order Claude Code documents):
// ANTHROPIC_AUTH_TOKEN, ANTHROPIC_API_KEY, CLAUDE_CODE_OAUTH_TOKEN, then the /login sign-in stored in
// %USERPROFILE%\.claude\.credentials.json (or under CLAUDE_CONFIG_DIR).
// We ask that same copy of Claude Code (`claude auth status --json`) instead of guessing.
// The wrapper never signs anyone in itself: signing in is done with Claude Code's own command.

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

export interface AuthInfo {
  checked: boolean;
  loggedIn: boolean;
  /** Plain-language description of what live sessions will use. */
  using: string;
  kind: "subscription" | "api-key" | "auth-token" | "oauth-token" | "cloud" | "none" | "unknown";
  /** Env vars that are set and take priority over the Claude login (names only, never values). */
  overriding: string[];
  configDirectory: string | null;
  loginExpiresAt: string | null;
  /** How to fix it, as steps the user can follow. Empty when nothing needs doing. */
  fix: string[];
  /** Command that signs Claude Code in, using the exact copy the wrapper runs. */
  loginCommand: string;
  error: string | null;
}

export type Runner = (bin: string, args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>;

/** The Claude Code executable the Agent SDK uses on this machine, or "claude" from PATH. */
export function claudeBinary(): string {
  const req = createRequire(import.meta.url);
  const exe = process.platform === "win32" ? "claude.exe" : "claude";
  for (const suffix of ["", "-musl"]) {
    try {
      const pkg = req.resolve(`@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}${suffix}/package.json`);
      const bin = join(dirname(pkg), exe);
      if (existsSync(bin)) return bin;
    } catch { /* not installed for this platform */ }
  }
  return "claude";
}

/** What to type to sign in: `npm run login` in the claudeWrapper folder runs the same copy of Claude Code the app uses. */
export function loginCommand(_bin?: string): string {
  // The desktop app has no npm; it sets this to point at its own Sign in menu item.
  return process.env.CW_LOGIN_HINT || "npm run login";
}

const run: Runner = (bin, args) => new Promise((done) => {
  execFile(bin, args, { windowsHide: true, timeout: 20_000, env: process.env }, (err, stdout, stderr) => {
    if (err && (err as NodeJS.ErrnoException).code === "ENOENT") return done({ code: 127, stdout: "", stderr: `Claude Code not found (${bin}). Run npm install in the claudeWrapper folder.` });
    done({ code: err ? (typeof err.code === "number" ? err.code : 1) : 0, stdout: String(stdout), stderr: String(stderr) });
  });
});

export async function authStatus(opts: { runner?: Runner; bin?: string; env?: NodeJS.ProcessEnv } = {}): Promise<AuthInfo> {
  const env = opts.env ?? process.env;
  const bin = opts.bin ?? claudeBinary();
  const cmd = loginCommand(bin);
  const overriding = ["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"].filter((k) => Boolean(env[k]?.trim()));
  const base: AuthInfo = { checked: false, loggedIn: false, using: "unknown", kind: "unknown", overriding, configDirectory: null, loginExpiresAt: null, fix: [], loginCommand: cmd, error: null };

  const r = await (opts.runner ?? run)(bin, ["auth", "status", "--json"]);
  type Status = { loggedIn?: boolean; authMethod?: string; apiProvider?: string; apiKeySource?: string; configDirectory?: string; loginExpiresAt?: string | null };
  const s = parseJson<Status>(r.stdout);
  if (!s) {
    return { ...base, error: (r.stderr || r.stdout || `exit ${r.code}`).trim().split("\n").pop() ?? "couldn't check sign-in",
      fix: ["Run npm install in the claudeWrapper folder, then restart the app."] };
  }
  const info: AuthInfo = { ...base, checked: true, loggedIn: Boolean(s.loggedIn), configDirectory: s.configDirectory ?? null, loginExpiresAt: s.loginExpiresAt ?? null };

  if (s.apiProvider && s.apiProvider !== "firstParty") {
    info.kind = "cloud"; info.using = `cloud provider credentials (${s.apiProvider})`;
  } else if (env.ANTHROPIC_AUTH_TOKEN?.trim()) {
    info.kind = "auth-token"; info.using = "the ANTHROPIC_AUTH_TOKEN environment variable";
  } else if (s.apiKeySource) {
    info.kind = "api-key"; info.using = `an API key (${s.apiKeySource}), billed to your Anthropic Console account`;
  } else if (env.CLAUDE_CODE_OAUTH_TOKEN?.trim()) {
    info.kind = "oauth-token"; info.using = "a long-lived Claude token (CLAUDE_CODE_OAUTH_TOKEN)";
  } else if (s.loggedIn) {
    info.kind = "subscription"; info.using = "your Claude account sign-in (subscription)";
  } else {
    info.kind = "none"; info.using = "nothing: Claude Code isn't signed in";
  }

  if (!info.loggedIn && env.CW_DESKTOP) {
    info.fix = [
      "Click Sign in now (or right-click the claudeWrapper tray icon and choose Sign in to Claude Code).",
      "Sign in with your Claude account in the browser window that opens.",
      "When the sign-in window closes, this page checks again by itself (or click Check again).",
    ];
  } else if (!info.loggedIn) {
    info.fix = [
      `Open PowerShell in the claudeWrapper folder (for example: cd C:\\dev\\claudeWrapper).`,
      `Run: ${cmd}`,
      "Sign in with your Claude account in the browser window that opens.",
      "Come back here and click Check again.",
    ];
    if (info.configDirectory) info.fix.push(`Claude Code is reading its sign-in from ${info.configDirectory}. If you signed in somewhere else (WSL, another Windows user, or only the Claude desktop app), sign in again with the command above.`);
  }
  if (overriding.some((k) => k !== "CLAUDE_CODE_OAUTH_TOKEN")) {
    info.fix.push(`${overriding.filter((k) => k !== "CLAUDE_CODE_OAUTH_TOKEN").join(" and ")} is set, so it's used instead of your Claude sign-in. To use your subscription, remove it (PowerShell: Remove-Item Env:ANTHROPIC_API_KEY, and delete it from Windows "Environment Variables" if it's saved there), then restart the app.`);
  }
  return info;
}

/** True when a turn's error text means Claude Code has no usable sign-in. */
export function isAuthError(text: string): boolean {
  return /not logged in|please run \/login|invalid api key|authentication_error|OAuth token has expired|401/i.test(text);
}

function parseJson<T>(text: string): T | null {
  try { const v = JSON.parse(text) as unknown; return v && typeof v === "object" ? (v as T) : null; } catch { return null; }
}
