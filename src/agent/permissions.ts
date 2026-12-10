// Permissions for the agent loop's tools (docs/agent-harness.md §2).
// Reads and edits stay inside the scratch checkout, so they don't ask. Commands do, unless they
// only read: a test run executes code the model may have written, so it asks too.

export type PermissionAnswer = "allow" | "allow-session" | "deny";

export interface PermissionRequest {
  tool: "run";
  command: string;
  cwd: string;
}

/** Puts a permission question to the user (terminal prompt, or a card in the web app). */
export type Asker = (req: PermissionRequest) => Promise<PermissionAnswer>;

const READ_ONLY = /^(git (diff|status|log|show)|ls|cat|head|tail|grep|wc|pwd)(\s|$)/;

/**
 * True for commands that only read inside the checkout. Anything with shell operators, absolute
 * paths, `..`, `~`, or git options that write files or run other programs is not read-only.
 */
export function isReadOnlyCommand(cmd: string): boolean {
  const c = cmd.trim();
  if (!READ_ONLY.test(c)) return false;
  if (/[;&|`<>\n\r$(){}]/.test(c)) return false;
  for (const raw of c.split(/\s+/).slice(1)) {
    const a = raw.replace(/^["']|["']$/g, "").replace(/^-[^=]*=/, ""); // --opt=/x counts as /x
    if (/^(\/|~|[a-zA-Z]:[\\/]|\\\\)/.test(a)) return false;
  }
  if (/(^|[\\/\s"'=])\.\.([\\/\s"']|$)/.test(c)) return false;
  if (/^git\b/.test(c) && /\s(-c|--output|--ext-diff|--textconv|--no-index|-O)\b/.test(c)) return false;
  return true;
}

/** Environment variables commands may see. Everything else (API keys, tokens) is left out. */
const ENV_KEEP = [
  "PATH", "Path", "PATHEXT", "SystemRoot", "SYSTEMROOT", "SystemDrive", "ComSpec", "COMSPEC", "WINDIR", "windir",
  "HOME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA", "ProgramFiles", "ProgramFiles(x86)", "ProgramData",
  "TEMP", "TMP", "TMPDIR", "LANG", "LC_ALL", "TERM", "SHELL", "USER", "USERNAME", "NUMBER_OF_PROCESSORS", "OS", "PROCESSOR_ARCHITECTURE",
];

/** Names that look like secrets are dropped even if they slipped into the keep list. */
const SECRET_NAME = /KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH|COOKIE|SESSION/i;

export function commandEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { CI: "1", NO_COLOR: "1", GIT_TERMINAL_PROMPT: "0" };
  for (const k of ENV_KEEP) if (env[k] !== undefined && !SECRET_NAME.test(k)) out[k] = env[k];
  return out;
}
