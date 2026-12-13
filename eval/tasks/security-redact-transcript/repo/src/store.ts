/** Where transcripts go (a file on the PC, R2 when hosted). Tests swap in a memory store. */
export interface Store { write(sessionId: string, line: string): void }

export class MemoryStore implements Store {
  readonly lines: { sessionId: string; line: string }[] = [];
  write(sessionId: string, line: string): void { this.lines.push({ sessionId, line }); }
}
