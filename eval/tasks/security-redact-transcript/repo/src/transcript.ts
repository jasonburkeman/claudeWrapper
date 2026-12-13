import type { Store } from "./store.ts";
import type { Turn } from "./types.ts";

/** Saves chat transcripts, one JSON line per entry. */
export class Transcript {
  constructor(private store: Store) {}

  saveTurn(sessionId: string, turn: Turn): void {
    this.store.write(sessionId, JSON.stringify({ kind: "turn", ...turn }));
  }

  /** System notes ("Switched up to Opus…", errors from Claude Code, etc.). */
  saveNote(sessionId: string, text: string): void {
    this.store.write(sessionId, JSON.stringify({ kind: "note", text }));
  }
}
