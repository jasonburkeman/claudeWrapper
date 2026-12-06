export interface Mention {
  project: string | null;
  message: string;
  switchOnly: boolean;
}

export function parseMention(text: string, projects: string[]): Mention {
  const m = /^@(\S+)(?:\s+([\s\S]*))?$/.exec(text.trim());
  if (!m) return { project: null, message: text, switchOnly: false };
  const project = projects.find((p) => p.toLowerCase() === m[1]!.toLowerCase()) ?? null;
  if (!project) return { project: null, message: text, switchOnly: false };
  const message = (m[2] ?? "").trim();
  return { project, message, switchOnly: message === "" };
}
