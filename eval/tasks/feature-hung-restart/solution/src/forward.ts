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

const TIMEOUT = Symbol("timeout");

function within<T>(p: Promise<T>, ms: number): Promise<T | typeof TIMEOUT> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([p, new Promise<typeof TIMEOUT>((r) => { timer = setTimeout(() => r(TIMEOUT), ms); })]).finally(() => clearTimeout(timer));
}

export async function forward(deps: ForwardDeps): Promise<Reply> {
  const answer = deps.send();
  const first = await within(answer, deps.timeoutMs ?? 45_000);
  if (first !== TIMEOUT) return first;
  const healthy = await within(deps.health().catch(() => false), deps.healthTimeoutMs ?? 5_000);
  if (healthy === true) return answer;
  answer.catch(() => undefined);
  await deps.restart();
  return { status: 503, body: "The app stopped answering, so it was restarted. Try again in a minute." };
}
