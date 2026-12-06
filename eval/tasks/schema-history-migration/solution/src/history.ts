// v1 (current files on disk / in R2):
//   { version: 1, sessions: [{ id, model: "opus", msgs: [{ r: "u" | "a", t: "text" }], cost?: number, ...extra }] }
// v2 (new):
//   { version: 2, sessions: [{ id, tier: 0|1|2|3, legacyModel?: string, messages: [{ role: "user"|"assistant", text }], costUSD: number, ...extra }] }

export interface V2Message { role: "user" | "assistant"; text: string }
export interface V2Session { id: string; tier: 0 | 1 | 2 | 3; legacyModel?: string; messages: V2Message[]; costUSD: number; [k: string]: unknown }
export interface V2 { version: 2; sessions: V2Session[] }

const TIERS: Record<string, 0 | 1 | 2 | 3> = { haiku: 0, sonnet: 1, opus: 2, fable: 3 };

export function migrate(doc: unknown): V2 {
  if (!doc || typeof doc !== "object") throw new Error("history: not an object");
  const d = doc as { version?: unknown; sessions?: unknown };
  if (d.version === 2 && Array.isArray(d.sessions)) return doc as V2;
  if (d.version !== 1 || !Array.isArray(d.sessions)) throw new Error(`history: unsupported version ${String(d.version)}`);
  return {
    version: 2,
    sessions: d.sessions.map((s: any) => {
      const { model, msgs, cost, ...extra } = s;
      const tier = TIERS[String(model).toLowerCase()];
      const out: V2Session = {
        ...extra,
        id: s.id,
        tier: tier ?? 1,
        messages: (msgs ?? []).map((m: any) => ({ role: m.r === "u" ? "user" : "assistant", text: m.t })),
        costUSD: typeof cost === "number" ? cost : 0,
      };
      if (tier === undefined) out.legacyModel = model;
      return out;
    }),
  };
}
