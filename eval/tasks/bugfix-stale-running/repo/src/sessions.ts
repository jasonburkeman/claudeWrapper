export type Status = "idle" | "running" | "done" | "interrupted";

export interface Message {
  role: "user" | "assistant" | "system";
  text: string;
}

export interface SessionRecord {
  id: string;
  project: string;
  status: Status;
  messages: Message[];
}

/** Rebuild sessions from disk after a restart. `live` holds ids whose process survived. */
export function loadSessions(saved: SessionRecord[], live: Set<string>): SessionRecord[] {
  return saved.map((s) => ({ ...s }));
}
