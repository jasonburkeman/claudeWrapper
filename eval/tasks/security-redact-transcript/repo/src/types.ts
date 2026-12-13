export interface ToolCall { name: string; input: Record<string, unknown> }
export interface Turn {
  role: "user" | "assistant";
  text: string;
  tools?: ToolCall[];
  /** Tool output, as text. */
  results?: string[];
}
