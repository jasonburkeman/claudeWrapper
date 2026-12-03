// Helpers for forwarding a browser request to the container. No Cloudflare imports, so tests can load it.

/**
 * The URL to call inside the container. Containers only accept plain HTTP (the link is already
 * private), so https://dash.example.com/a?b=1 becomes http://container/a?b=1.
 */
export function containerUrl(original: string): string {
  const u = new URL(original);
  return `http://container${u.pathname}${u.search}`;
}
