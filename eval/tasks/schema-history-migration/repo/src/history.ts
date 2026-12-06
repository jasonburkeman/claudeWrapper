// v1 (current files on disk / in R2):
//   { version: 1, sessions: [{ id, model: "opus", msgs: [{ r: "u" | "a", t: "text" }], cost?: number, ...extra }] }
// v2 (new):
//   { version: 2, sessions: [{ id, tier: 0|1|2|3, legacyModel?: string, messages: [{ role: "user"|"assistant", text }], costUSD: number, ...extra }] }

export interface V2Message { role: "user" | "assistant"; text: string }
export interface V2Session { id: string; tier: 0 | 1 | 2 | 3; legacyModel?: string; messages: V2Message[]; costUSD: number; [k: string]: unknown }
export interface V2 { version: 2; sessions: V2Session[] }

export function migrate(doc: unknown): V2 {
  throw new Error("not implemented");
}
