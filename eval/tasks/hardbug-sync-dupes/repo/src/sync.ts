export interface Turn { id: string; role: "user" | "assistant"; text: string }

export interface SyncDeps {
  /** Read every turn in the Claude Code transcript, oldest first. */
  read(): Promise<Turn[]>;
  /** Render a turn for the chat (looks up tool names etc.). */
  render(t: Turn): Promise<string>;
  /** Append a rendered turn to the wrapper's chat. */
  append(t: Turn, html: string): void;
}

/** Pulls turns added in Claude Code into the wrapper's chat. Called by the watcher and by a poll. */
export class TranscriptSync {
  private seen = new Set<string>();
  constructor(private deps: SyncDeps) {}

  async pull(): Promise<number> {
    const all = await this.deps.read();
    let added = 0;
    for (const t of all) {
      if (this.seen.has(t.id)) continue;
      const html = await this.deps.render(t);
      this.deps.append(t, html);
      this.seen.add(t.id);
      added++;
    }
    return added;
  }
}
