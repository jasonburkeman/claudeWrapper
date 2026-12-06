export function cloneCommand(url: string, dir: string, hosted: boolean): string[] {
  if (!hosted) return ["git", "clone", url, dir];
  return ["nice", "-n", "19", "git", "-c", "pack.threads=1", "clone", "--depth", "1", "--no-tags", url, dir];
}
