export interface Reply { status: number; body: string }

export interface ForwardDeps {
  send(): Promise<Reply>;
  health(): Promise<boolean>;
  restart(): Promise<void>;
  /** Default 45 000 */
  timeoutMs?: number;
  /** Default 5 000 */
  healthTimeoutMs?: number;
}

export async function forward(deps: ForwardDeps): Promise<Reply> {
  return deps.send();
}
