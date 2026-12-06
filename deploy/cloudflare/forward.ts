// Helpers for forwarding a browser request to the container. No Cloudflare imports, so tests can load it.

/**
 * The URL to call inside the container. Containers only accept plain HTTP (the link is already
 * private), so https://dash.example.com/a?b=1 becomes http://container/a?b=1.
 */
export function containerUrl(original: string): string {
  const u = new URL(original);
  return `http://container${u.pathname}${u.search}`;
}

export const TIMED_OUT = Symbol("timed out");

/** Resolves with the promise's value, or TIMED_OUT after ms. The promise itself keeps running. */
export function withTimeout<T>(p: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const late = new Promise<typeof TIMED_OUT>((done) => { timer = setTimeout(() => done(TIMED_OUT), ms); });
  return Promise.race([p, late]).finally(() => { if (timer !== null) clearTimeout(timer); });
}

/** The only request the PC's sync service token (`cw sync`) may make. */
export function isSyncRequest(method: string, pathname: string): boolean {
  return method === "POST" && pathname === "/api/outside/sync";
}
