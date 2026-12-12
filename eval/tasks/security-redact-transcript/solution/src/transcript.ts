import type { Store } from "./store.ts";
import type { Turn } from "./types.ts";
import { redactText, redactValue } from "./redact.ts";

/** Saves chat transcripts, one JSON line per entry. Secrets are redacted before every write. */
export class Transcript {
  constructor(private store: Store) {}

  saveTurn(sessionId: string, turn: Turn): void {
    this.store.write(sessionId, JSON.stringify(redactValue({ kind: "turn", ...turn })));
  }

  /** System notes ("Switched up to Opus…", errors from Claude Code, etc.). */
  saveNote(sessionId: string, text: string): void {
    this.store.write(sessionId, JSON.stringify({ kind: "note", text: redactText(text) }));
  }
}
