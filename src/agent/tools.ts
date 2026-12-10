// The shared tool set for the wrapper's own agent loop (docs/agent-harness.md §2).
// Every tool works inside one folder (the scratch checkout) and can't reach outside it.

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { commandEnv, isReadOnlyCommand, type Asker } from "./permissions.js";

export class ToolError extends Error {}

/** OpenAI-style function tool, as OpenRouter's Chat Completions takes it. */
export interface ToolSpec {
  type: "function";
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

const obj = (props: Record<string, unknown>, required: string[]) => ({ type: "object", properties: props, required, additionalProperties: false });
const str = (description: string) => ({ type: "string", description });
const int = (description: string) => ({ type: "integer", description });

export const TOOL_SPECS: ToolSpec[] = [
  { type: "function", function: { name: "list_files", description: "List files and folders under a folder of the project (relative path). Skips .git and node_modules.", parameters: obj({ path: str("Folder, relative to the project root. Default: ."), depth: int("How many levels down, 1-4. Default 2.") }, []) } },
  { type: "function", function: { name: "read_file", description: "Read a text file. Lines are numbered. Use start_line/end_line for big files.", parameters: obj({ path: str("File path, relative to the project root"), start_line: int("First line, from 1"), end_line: int("Last line, inclusive") }, ["path"]) } },
  { type: "function", function: { name: "search", description: "Search file contents across the project. Returns path:line: text for each match.", parameters: obj({ pattern: str("Text to find (or a regular expression if regex is true)"), path: str("Folder or file to search. Default: ."), regex: { type: "boolean", description: "Treat pattern as a JavaScript regular expression" } }, ["pattern"]) } },
  { type: "function", function: { name: "edit_file", description: "Replace one exact piece of text in a file. old_text must appear exactly once; include enough surrounding lines to make it unique.", parameters: obj({ path: str("File path"), old_text: str("Exact text to replace"), new_text: str("Replacement text") }, ["path", "old_text", "new_text"]) } },
  { type: "function", function: { name: "write_file", description: "Create a file, or replace a whole file.", parameters: obj({ path: str("File path"), content: str("Whole file content") }, ["path", "content"]) } },
  { type: "function", function: { name: "run", description: "Run a shell command in the project root, e.g. npm test or git diff. Commands that run code need the user's permission and may be refused.", parameters: obj({ command: str("The command"), timeout_s: int("Seconds before it is stopped, 5-600. Default 120.") }, ["command"]) } },
  { type: "function", function: { name: "finish", description: "Call when the task is done (or can't be done). Give a short summary of what changed and how it was checked.", parameters: obj({ summary: str("What you did, what you checked, anything left open") }, ["summary"]) } },
];

const SKIP_DIRS = new Set([".git", "node_modules"]);
const MAX_READ_BYTES = 200_000;
const MAX_RESULT_CHARS = 20_000;

/**
 * Resolve `p` inside `root`, following symlinks, so nothing can point outside the checkout.
 * Works for paths that don't exist yet (a new file): the nearest existing parent is checked.
 */
export function insideRoot(root: string, p: string): string {
  if (typeof p !== "string" || p.includes("\0")) throw new ToolError("bad path");
  const rootReal = realpathSync(root);
  const abs = resolve(rootReal, p || ".");
  let probe = abs;
  const rest: string[] = [];
  while (!existsSync(probe)) {
    rest.unshift(basename(probe));
    const up = dirname(probe);
    if (up === probe) break;
    probe = up;
  }
  const real = join(realpathSync(probe), ...rest);
  const rel = relative(rootReal, real);
  if (rel === "") return real;
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new ToolError(`${p} is outside the project`);
  return real;
}

function relPath(root: string, abs: string): string {
  return relative(realpathSync(root), abs).split(sep).join("/") || ".";
}

function isGitInternal(root: string, abs: string): boolean {
  return relPath(root, abs).split("/")[0]?.toLowerCase() === ".git";
}

function clip(s: string, max = MAX_RESULT_CHARS): string {
  return s.length <= max ? s : `${s.slice(0, max / 4)}\n… [${s.length - max} characters cut] …\n${s.slice(-(max * 3) / 4)}`;
}

export interface RunResult { code: number | null; output: string; timedOut: boolean }
export type Runner = (command: string, cwd: string, timeoutMs: number) => Promise<RunResult>;

let bashPath: string | null | undefined;
/**
 * Models write bash. On Windows use Git for Windows' bash (next to git.exe), not cmd.exe and not
 * WSL's bash launcher. null = not found: fall back to the platform shell.
 */
export function windowsBash(): string | null {
  if (bashPath !== undefined) return bashPath;
  bashPath = null;
  if (process.platform !== "win32") return bashPath;
  const r = spawnSync("where", ["git"], { encoding: "utf8", windowsHide: true });
  const git = r.stdout?.split(/\r?\n/).find((l) => /git\.exe$/i.test(l.trim()))?.trim();
  if (git) {
    const bash = join(dirname(dirname(git)), "bin", "bash.exe");
    if (existsSync(bash)) bashPath = bash;
  }
  return bashPath;
}

/** Real command runner: bash (Git Bash on Windows), a scrubbed environment, output capped. */
export const shellRunner: Runner = (command, cwd, timeoutMs) =>
  new Promise((done) => {
    let out = "";
    let timedOut = false;
    const bash = windowsBash();
    const p = bash
      ? spawn(bash, ["-c", command], { cwd, env: commandEnv(), windowsHide: true })
      : spawn(command, { cwd, shell: process.platform === "win32" ? true : "/bin/bash", env: commandEnv(), windowsHide: true });
    const add = (d: Buffer) => { out = (out + d.toString()).slice(-200_000); };
    p.stdout.on("data", add);
    p.stderr.on("data", add);
    const t = setTimeout(() => { timedOut = true; p.kill(); }, timeoutMs);
    p.on("error", (e) => { clearTimeout(t); done({ code: null, output: `could not start: ${e.message}`, timedOut }); });
    p.on("close", (code) => { clearTimeout(t); done({ code, output: out, timedOut }); });
  });

export interface ToolCallResult {
  /** What the model sees. */
  content: string;
  /** For the UI and checkpoints. */
  kind: "read" | "edit" | "run" | "finish" | "error" | "refused";
  /** run: exit code; edit: the changed path. */
  exitCode?: number | null;
  path?: string;
  command?: string;
  /** finish: the model's summary. */
  summary?: string;
}

/** Executes tool calls for one checkout. One instance per agent session. */
export class ToolBox {
  /** Exact commands allowed for the rest of this session. */
  private allowed = new Set<string>();

  constructor(
    readonly root: string,
    private readonly ask: Asker,
    private readonly runner: Runner = shellRunner,
  ) {}

  async call(name: string, rawArgs: string): Promise<ToolCallResult> {
    let args: Record<string, unknown>;
    try {
      args = rawArgs.trim() ? (JSON.parse(rawArgs) as Record<string, unknown>) : {};
      if (!args || typeof args !== "object" || Array.isArray(args)) throw new Error("not an object");
    } catch {
      return { kind: "error", content: `Error: arguments for ${name} are not valid JSON.` };
    }
    try {
      switch (name) {
        case "list_files": return { kind: "read", content: this.list(String(args.path ?? "."), Number(args.depth ?? 2)) };
        case "read_file": return { kind: "read", content: this.read(String(args.path ?? ""), args.start_line as number | undefined, args.end_line as number | undefined) };
        case "search": return { kind: "read", content: this.search(String(args.pattern ?? ""), String(args.path ?? "."), args.regex === true) };
        case "edit_file": return this.edit(String(args.path ?? ""), String(args.old_text ?? ""), String(args.new_text ?? ""));
        case "write_file": return this.write(String(args.path ?? ""), String(args.content ?? ""));
        case "run": return await this.run(String(args.command ?? ""), Number(args.timeout_s ?? 120));
        case "finish": return { kind: "finish", content: "ok", summary: String(args.summary ?? "") };
        default: return { kind: "error", content: `Error: there is no tool called ${name}.` };
      }
    } catch (e) {
      if (e instanceof ToolError) return { kind: "error", content: `Error: ${e.message}` };
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return { kind: "error", content: "Error: no such file or folder." };
      if (code === "EISDIR") return { kind: "error", content: "Error: that is a folder." };
      return { kind: "error", content: `Error: ${(e as Error).message ?? String(e)}`.slice(0, 500) };
    }
  }

  private list(p: string, depth: number): string {
    const start = insideRoot(this.root, p);
    const d = Math.max(1, Math.min(4, Number.isFinite(depth) ? depth : 2));
    const out: string[] = [];
    const walk = (dir: string, level: number) => {
      for (const e of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (out.length >= 500) return;
        if (SKIP_DIRS.has(e.name)) continue;
        const full = join(dir, e.name);
        out.push(`${relPath(this.root, full)}${e.isDirectory() ? "/" : ""}`);
        if (e.isDirectory() && level < d) walk(full, level + 1);
      }
    };
    walk(start, 1);
    return out.length ? out.join("\n") + (out.length >= 500 ? "\n… (more not shown)" : "") : "(empty)";
  }

  private read(p: string, from?: number, to?: number): string {
    const abs = insideRoot(this.root, p);
    if (statSync(abs).size > MAX_READ_BYTES * 5) throw new ToolError("file is too big to read");
    const lines = readFileSync(abs, "utf8").split("\n");
    const a = Math.max(1, Number.isInteger(from) ? from! : 1);
    const b = Math.min(lines.length, Number.isInteger(to) ? to! : lines.length);
    const body = lines.slice(a - 1, b).map((l, i) => `${String(a + i).padStart(5)}  ${l}`).join("\n");
    return clip(body + (b < lines.length ? `\n… (${lines.length - b} more lines; use start_line)` : ""));
  }

  private search(pattern: string, p: string, regex: boolean): string {
    if (!pattern) throw new ToolError("pattern is empty");
    let re: RegExp;
    try { re = regex ? new RegExp(pattern) : new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")); } catch { throw new ToolError("pattern is not a valid regular expression"); }
    const start = insideRoot(this.root, p);
    const hits: string[] = [];
    const visit = (f: string) => {
      if (hits.length >= 200) return;
      const st = statSync(f);
      if (st.isDirectory()) {
        for (const e of readdirSync(f)) if (!SKIP_DIRS.has(e)) visit(join(f, e));
        return;
      }
      if (st.size > MAX_READ_BYTES) return;
      const text = readFileSync(f, "utf8");
      if (text.includes("\0")) return; // binary
      text.split("\n").forEach((line, i) => {
        if (hits.length < 200 && re.test(line)) hits.push(`${relPath(this.root, f)}:${i + 1}: ${line.slice(0, 300)}`);
      });
    };
    visit(start);
    return hits.length ? clip(hits.join("\n") + (hits.length >= 200 ? "\n… (first 200 matches)" : "")) : "No matches.";
  }

  private edit(p: string, oldText: string, newText: string): ToolCallResult {
    const abs = insideRoot(this.root, p);
    if (isGitInternal(this.root, abs)) throw new ToolError(".git can't be changed");
    if (!oldText) throw new ToolError("old_text is empty");
    const text = readFileSync(abs, "utf8");
    const n = text.split(oldText).length - 1;
    if (n === 0) throw new ToolError("old_text was not found; read the file again and copy it exactly");
    if (n > 1) throw new ToolError(`old_text appears ${n} times; include more surrounding text`);
    writeFileSync(abs, text.replace(oldText, () => newText));
    return { kind: "edit", content: `Edited ${relPath(this.root, abs)}.`, path: relPath(this.root, abs) };
  }

  private write(p: string, content: string): ToolCallResult {
    const abs = insideRoot(this.root, p);
    if (isGitInternal(this.root, abs)) throw new ToolError(".git can't be changed");
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
    return { kind: "edit", content: `Wrote ${relPath(this.root, abs)} (${content.split("\n").length} lines).`, path: relPath(this.root, abs) };
  }

  private async run(command: string, timeoutS: number): Promise<ToolCallResult> {
    const cmd = command.trim();
    if (!cmd) throw new ToolError("command is empty");
    if (!isReadOnlyCommand(cmd) && !this.allowed.has(cmd)) {
      const answer = await this.ask({ tool: "run", command: cmd, cwd: this.root });
      if (answer === "deny") return { kind: "refused", command: cmd, content: "The user did not allow this command. Try another way, or finish and explain what you need." };
      if (answer === "allow-session") this.allowed.add(cmd);
    }
    const t = Math.max(5, Math.min(600, Number.isFinite(timeoutS) ? timeoutS : 120));
    const r = await this.runner(cmd, this.root, t * 1000);
    const head = r.timedOut ? `Stopped after ${t}s.` : `Exit code ${r.code}.`;
    return { kind: "run", command: cmd, exitCode: r.timedOut ? null : r.code, content: clip(`${head}\n${r.output}`) };
  }
}
