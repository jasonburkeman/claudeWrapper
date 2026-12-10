// Scratch checkout for agent work (docs/agent-harness.md §2): a git worktree of the project on its
// own branch, in a temp folder. The project folder itself isn't touched until the user applies the diff.

import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, rmdirSync, symlinkSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export interface Scratch {
  /** The worktree folder the agent works in. */
  dir: string;
  /** Branch the worktree is on: cw/agent-<id>. */
  branch: string;
  /** Commit it started from. */
  base: string;
  /** The project's repo root. */
  repo: string;
  /** node_modules folders linked in from the project (relative paths), so tests can run. */
  links?: string[];
}

/** Linked dependency folders never count as the agent's changes (diff side; `git diff` doesn't check .gitignore). */
const NOT_WORK = [":(exclude)node_modules", ":(exclude)**/node_modules"];

/**
 * Stage everything the agent changed. Plain `git add -A` (no pathspecs: naming an ignored path, even
 * to exclude it, makes git refuse), then take the dependency links back out of the index in case
 * the project doesn't ignore node_modules.
 */
function stageWork(s: Scratch): void {
  git(s.dir, "add", "-A");
  for (const rel of s.links ?? []) git(s.dir, "rm", "-r", "-q", "--cached", "--ignore-unmatch", "--", rel.split("\\").join("/"));
}

/** Hooks off: a checkout or commit here must not run scripts from the repo. */
const NO_HOOKS = join(tmpdir(), "cw-agent-no-hooks");

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "core.autocrlf=false", "-c", `core.hooksPath=${NO_HOOKS}`, ...args], { cwd, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
}

const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Make a worktree of `projectDir` at its current commit. With `snapshot` (the default), the project's
 * uncommitted changes and new files are copied in and committed on the scratch branch as the
 * starting point, so the agent sees the folder as it is and its diff holds only its own changes.
 */
export function createScratch(projectDir: string, id: string, parent = join(tmpdir(), "cw-agent"), opts: { snapshot?: boolean } = {}): Scratch & { uncommitted: boolean; snapshot: boolean } {
  if (!SAFE_ID.test(id)) throw new Error("bad scratch id");
  let repo: string;
  try { repo = git(projectDir, "rev-parse", "--show-toplevel").trim(); } catch { throw new Error(`${projectDir} is not a git repository; agent mode needs one so changes can be reviewed and undone`); }
  const base = git(repo, "rev-parse", "HEAD").trim();
  const uncommitted = git(repo, "status", "--porcelain").trim().length > 0;
  mkdirSync(parent, { recursive: true });
  const dir = join(parent, id);
  if (existsSync(dir)) throw new Error(`scratch folder already exists: ${dir}`);
  const branch = `cw/agent-${id}`;
  git(repo, "worktree", "add", "-q", "-b", branch, dir, base);
  let start = base;
  let snapshot = false;
  if (uncommitted && opts.snapshot !== false) {
    try {
      start = copyUncommitted(repo, dir);
      snapshot = true;
    } catch {
      git(dir, "reset", "-q", "--hard", base); // couldn't copy them cleanly: start from the last commit
      git(dir, "clean", "-qfd");
    }
  }
  const links = linkDependencies(repo, dir);
  return { dir, branch, base: start, repo, uncommitted, snapshot, links };
}

/** Copy the project's uncommitted edits and new (not ignored) files into the worktree, commit them, return that commit. */
function copyUncommitted(repo: string, dir: string): string {
  const patch = git(repo, "diff", "HEAD", "--binary");
  if (patch.trim()) execFileSync("git", ["-c", "core.autocrlf=false", "apply", "--whitespace=nowarn", "-"], { cwd: dir, input: patch, stdio: ["pipe", "pipe", "pipe"] });
  for (const rel of git(repo, "ls-files", "--others", "--exclude-standard", "-z").split("\0").filter(Boolean)) {
    if (/(^|\/)node_modules\//.test(rel)) continue; // linked in separately, never copied
    const src = join(repo, rel);
    const st = lstatSync(src);
    if (!st.isFile() || st.size > 20 * 1024 * 1024) continue;
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    copyFileSync(src, join(dir, rel));
  }
  git(dir, "add", "-A");
  git(dir, "-c", "user.name=claudeWrapper", "-c", "user.email=agent@localhost", "commit", "-q", "--allow-empty", "-m", "snapshot: uncommitted changes in the project folder");
  return git(dir, "rev-parse", "HEAD").trim();
}

/**
 * Link the project's installed dependencies into the scratch copy (a junction on Windows, a symlink
 * elsewhere), so the model can run the tests. Covers node_modules at the root and one folder down
 * (e.g. web/node_modules). The agent's file tools can't write through the link (it resolves outside
 * the copy), and closeScratch removes only the link, never what it points to.
 */
export function linkDependencies(repo: string, dir: string): string[] {
  const out: string[] = [];
  const candidates = ["node_modules"];
  for (const e of readdirSync(repo, { withFileTypes: true })) {
    if (e.isDirectory() && !e.name.startsWith(".") && e.name !== "node_modules") candidates.push(join(e.name, "node_modules"));
  }
  for (const rel of candidates) {
    const src = join(repo, rel);
    const dst = join(dir, rel);
    if (!existsSync(src) || !lstatSync(src).isDirectory() || existsSync(dst) || !existsSync(join(dst, ".."))) continue;
    try {
      symlinkSync(src, dst, process.platform === "win32" ? "junction" : "dir");
      out.push(rel);
    } catch { /* no rights to link: tests just won't find their dependencies */ }
  }
  return out;
}

/** Remove a link made by linkDependencies: the link only, never the folder it points to. */
function unlink(path: string): void {
  try {
    if (!lstatSync(path).isSymbolicLink()) return; // a real folder the agent made: leave it to git
  } catch { return; }
  try { unlinkSync(path); } catch { rmdirSync(path); } // rmdir without recursion removes a Windows junction
}

/** Everything the agent changed since the base commit, including new files, as one patch. */
export function scratchDiff(s: Scratch): string {
  stageWork(s);
  return git(s.dir, "diff", "--cached", "--binary", s.base, "--", ".", ...NOT_WORK);
}

/** Short summary: files and +/- lines. */
export function scratchStat(s: Scratch): string {
  stageWork(s);
  return git(s.dir, "diff", "--cached", "--stat", s.base, "--", ".", ...NOT_WORK).trim();
}

/**
 * Apply the agent's changes to the project's working folder (after the user approved the diff).
 * `git apply --check` runs first, so nothing is half-applied.
 */
export function applyToProject(s: Scratch): { files: string[] } {
  const patch = scratchDiff(s);
  if (!patch.trim()) return { files: [] };
  const run = (...args: string[]) => execFileSync("git", ["-c", "core.autocrlf=false", ...args], { cwd: s.repo, input: patch, stdio: ["pipe", "pipe", "pipe"], encoding: "utf8" });
  try { run("apply", "--check", "--whitespace=nowarn", "-"); } catch (e) {
    throw new Error(`The changes don't apply cleanly to the project folder (it changed since the task started): ${String((e as { stderr?: string }).stderr ?? e).slice(0, 300)}`);
  }
  run("apply", "--whitespace=nowarn", "-");
  const files = git(s.dir, "diff", "--cached", "--name-only", s.base, "--", ".", ...NOT_WORK).trim().split("\n").filter(Boolean);
  return { files };
}

/** Commit the agent's work on its branch (kept, so it can be looked at later), then remove the worktree. */
export function closeScratch(s: Scratch, message = "agent work"): void {
  try {
    for (const rel of s.links ?? []) unlink(join(s.dir, rel)); // before anything else touches the folder
    git(s.dir, "add", "-A");
    if (git(s.dir, "diff", "--cached", "--name-only").trim()) git(s.dir, "-c", "user.name=claudeWrapper", "-c", "user.email=agent@localhost", "commit", "-qm", message);
  } finally {
    git(s.repo, "worktree", "remove", "--force", s.dir);
  }
}
