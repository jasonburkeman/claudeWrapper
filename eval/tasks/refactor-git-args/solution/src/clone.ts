import { gitPrefix, type GitOpts } from "./git-common.ts";
export type { GitOpts } from "./git-common.ts";

export function cloneArgs(url: string, dir: string, o: GitOpts): string[] {
  const extra = o.hosted ? ["--depth", "1", "--no-tags"] : [];
  return [...gitPrefix(o), "clone", ...extra, url, dir];
}
