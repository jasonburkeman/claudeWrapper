// Mid-turn checkpoint signals for Claude (Agent SDK) sessions, read from the message stream:
// a test command run through Bash, and whether its result came back as an error.
// [inferred] Claude Code marks a Bash result with a non-zero exit code as is_error: true.

export const TEST_COMMAND = /(^|[\s;&|(])(npm( run)? test|npx (jest|vitest|mocha)|jest|vitest|mocha|pytest|go test|cargo test|dotnet test|node --test|tsx --test)\b/;

export class TestWatch {
  private pending = new Map<string, string>();
  /** Test runs that failed in a row during this turn. */
  streak = 0;

  /** Call for each tool_use block Claude sends. */
  onToolUse(id: string | undefined, name: string | undefined, input: Record<string, unknown> | undefined): void {
    const cmd = typeof input?.command === "string" ? input.command : "";
    if (id && name === "Bash" && TEST_COMMAND.test(cmd)) this.pending.set(id, cmd);
  }

  /** Call for each tool_result block. Returns what happened to a test run, or null if it wasn't one. */
  onToolResult(id: string | undefined, isError: boolean | undefined): "pass" | "fail" | null {
    if (!id || !this.pending.has(id)) return null;
    this.pending.delete(id);
    if (isError) { this.streak++; return "fail"; }
    this.streak = 0;
    return "pass";
  }
}
