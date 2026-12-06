export function cloneCommand(url: string, dir: string, hosted: boolean): string[] {
  return ["git", "clone", url, dir];
}
