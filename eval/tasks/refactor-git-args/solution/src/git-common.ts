export interface GitOpts { hosted: boolean; tokenEnv: string }

export function gitPrefix(o: GitOpts): string[] {
  const prefix: string[] = [];
  if (o.hosted) prefix.push("nice", "-n", "19");
  prefix.push("git", "-c", "credential.helper=", "-c", `credential.helper=!f() { echo username=x-access-token; echo password=$${o.tokenEnv}; }; f`);
  if (o.hosted) prefix.push("-c", "pack.threads=1");
  return prefix;
}
