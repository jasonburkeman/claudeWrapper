import { gitPrefix, type GitOpts } from "./git-common.ts";

export function fetchArgs(branch: string, o: GitOpts): string[] {
  return [...gitPrefix(o), "fetch", "origin", branch, ...(o.hosted ? ["--depth", "1"] : [])];
}
