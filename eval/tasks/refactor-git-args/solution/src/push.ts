import { gitPrefix, type GitOpts } from "./git-common.ts";

export function pushArgs(branch: string, o: GitOpts): string[] {
  return [...gitPrefix(o), "push", "-u", "origin", branch];
}
