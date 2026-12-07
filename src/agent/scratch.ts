// Scratch checkout for agent work (docs/agent-harness.md §2): a git worktree of the project on its
// own branch, in a temp folder. The project folder itself isn't touched until the user applies the diff.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface Scratch {
  /** The worktree folder the agent works in. */
  dir: string;
  /** Branch the worktree is on: cw/agent-<id>. */
  branch: string;
  /** Commit it started from. */
  base: string;
  /** The project's repo root. */
  repo: string;
}

/** Hooks off: a checkout or commit here must not run scripts from the repo. */
const NO_HOOKS = join(tmpdir(), "cw-agent-no-hooks");

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "core.autocrlf=false", "-c", `core.hooksPath=${NO_HOOKS}`, ...args], { cwd, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
}

const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Make a worktree of `projectDir` at its current commit. Uncommitted changes in the project are
 * not included (the caller says so to the user).
 */
export function createScratch(projectDir: string, id: string, parent = join(tmpdir(), "cw-agent")): Scratch & { uncommitted: boolean } {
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
  return { dir, branch, base, repo, uncommitted };
}

/** Everything the agent changed since the base commit, including new files, as one patch. */
export function scratchDiff(s: Scratch): string {
  git(s.dir, "add", "-A");
  return git(s.dir, "diff", "--cached", "--binary", s.base);
}

/** Short summary: files and +/- lines. */
export function scratchStat(s: Scratch): string {
  git(s.dir, "add", "-A");
  return git(s.dir, "diff", "--cached", "--stat", s.base).trim();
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
  const files = git(s.dir, "diff", "--cached", "--name-only", s.base).trim().split("\n").filter(Boolean);
  return { files };
}

/** Commit the agent's work on its branch (kept, so it can be looked at later), then remove the worktree. */
export function closeScratch(s: Scratch, message = "agent work"): void {
  try {
    git(s.dir, "add", "-A");
    if (git(s.dir, "status", "--porcelain").trim()) git(s.dir, "-c", "user.name=claudeWrapper", "-c", "user.email=agent@localhost", "commit", "-qm", message);
  } finally {
    git(s.repo, "worktree", "remove", "--force", s.dir);
  }
}
