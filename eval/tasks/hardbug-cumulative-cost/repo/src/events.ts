// Events the app receives from Claude Code processes, one stream per chat, interleaved.

/**
 * Sent when a Claude Code process starts for a chat. Also sent when a crashed process is
 * restarted for an existing chat (same session_id): the new process starts counting from zero.
 */
export interface InitEvent { type: "init"; session_id: string }

/**
 * Sent at the end of every turn. total_cost_usd is the process's running total since it
 * started (all turns so far in this process), not this turn's cost.
 */
export interface ResultEvent { type: "result"; session_id: string; ok: boolean; total_cost_usd: number }

/** Streamed text; carries no cost. */
export interface TextEvent { type: "text"; session_id: string; text: string }

export type ClaudeEvent = InitEvent | ResultEvent | TextEvent;
