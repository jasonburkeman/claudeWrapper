// Checks the Cloudflare Access login proof (the Cf-Access-Jwt-Assertion header) on every request.
// Cloudflare Access already blocks anyone who isn't signed in; this second check means a mistake in the
// Access settings, or a request that reaches the Worker another way, still can't get in.
// Plain WebCrypto, no dependencies, so it runs in the Worker and in Node tests alike.

export interface AccessConfig {
  /** e.g. "yourteam.cloudflareaccess.com" (Zero Trust → Settings → Custom pages / Team domain). */
  teamDomain: string;
  /** The Access application's "Application Audience (AUD) Tag". */
  aud: string;
  /** The email(s) allowed in, separated by commas. Compared case-insensitively. */
  allowedEmail: string;
  /**
   * Optional: the Client ID of the one Cloudflare Access service token allowed in (`cw sync` on the PC).
   * A service-token login has no email; its common_name is the Client ID. Empty: none allowed.
   */
  serviceClientId?: string;
}

/** Who a valid login token belongs to: a person (email) or the sync service token (service). */
export type AccessIdentity = { email: string; service?: undefined } | { email: ""; service: string };

interface Jwk { kid: string; kty: string; n: string; e: string; alg?: string }
type CertsFetch = (url: string) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

let cache: { url: string; at: number; keys: Jwk[] } | null = null;

export class AccessError extends Error {}

function b64urlBytes(s: string): Uint8Array {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function b64urlJson(s: string): Record<string, unknown> {
  return JSON.parse(new TextDecoder().decode(b64urlBytes(s))) as Record<string, unknown>;
}

async function keys(cfg: AccessConfig, fetchFn: CertsFetch, refresh: boolean): Promise<Jwk[]> {
  const url = `https://${cfg.teamDomain}/cdn-cgi/access/certs`;
  if (!refresh && cache && cache.url === url && Date.now() - cache.at < 3_600_000) return cache.keys;
  const res = await fetchFn(url);
  if (!res.ok) throw new AccessError(`couldn't load Access signing keys (HTTP ${res.status})`);
  const body = (await res.json()) as { keys?: Jwk[] };
  const list = Array.isArray(body.keys) ? body.keys : [];
  cache = { url, at: Date.now(), keys: list };
  return list;
}

/** Throws AccessError unless the token is a valid, current Access login for the allowed email. */
export async function verifyAccessJwt(token: string, cfg: AccessConfig, fetchFn: CertsFetch = fetch as unknown as CertsFetch, now = Date.now()): Promise<AccessIdentity> {
  const allowed = allowedEmails(cfg.allowedEmail);
  // Name only the missing secrets (never their values), so the fix is obvious.
  const missing = [!cfg.teamDomain?.trim() && "ACCESS_TEAM_DOMAIN", !cfg.aud?.trim() && "ACCESS_AUD", !allowed.length && "ALLOWED_EMAIL"].filter(Boolean);
  if (missing.length) throw new AccessError(`the dashboard isn't configured yet: the Worker has no value for ${missing.join(", ")}. Run npx wrangler secret put for each, from the folder with wrangler.jsonc`);
  const parts = token.split(".");
  if (parts.length !== 3) throw new AccessError("malformed login token");
  const [h, p, sig] = parts as [string, string, string];
  let header: Record<string, unknown>;
  let payload: Record<string, unknown>;
  try { header = b64urlJson(h); payload = b64urlJson(p); } catch { throw new AccessError("malformed login token"); }
  if (header.alg !== "RS256") throw new AccessError("unexpected token algorithm");

  let jwk = (await keys(cfg, fetchFn, false)).find((k) => k.kid === header.kid);
  if (!jwk) jwk = (await keys(cfg, fetchFn, true)).find((k) => k.kid === header.kid); // keys rotate
  if (!jwk) throw new AccessError("login token signed by an unknown key");
  const key = await crypto.subtle.importKey("jwk", { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: "RS256", ext: true }, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
  const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64urlBytes(sig), new TextEncoder().encode(`${h}.${p}`));
  if (!ok) throw new AccessError("login token signature is invalid");

  const secs = Math.floor(now / 1000);
  const skew = 60;
  if (typeof payload.exp !== "number" || payload.exp + skew < secs) throw new AccessError("login has expired; sign in again");
  if (typeof payload.nbf === "number" && payload.nbf - skew > secs) throw new AccessError("login token not valid yet");
  if (payload.iss !== `https://${cfg.teamDomain}`) throw new AccessError("login token from the wrong Access team");
  const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!aud.includes(cfg.aud)) throw new AccessError("login token is for a different Access application");
  const email = typeof payload.email === "string" ? payload.email : "";
  // Service token: no email, common_name is its Client ID. Only the configured one gets in.
  const cn = typeof payload.common_name === "string" ? payload.common_name.trim() : "";
  if (!email && cn) {
    const want = (cfg.serviceClientId ?? "").trim();
    if (want && cn === want) return { email: "", service: cn };
    throw new AccessError("this service token isn't allowed on the dashboard (SYNC_CLIENT_ID doesn't match)");
  }
  if (!email || !allowed.includes(email.trim().toLowerCase())) throw new AccessError("this account isn't allowed on the dashboard");
  return { email };
}

/** "a@x.com, b@y.com" -> ["a@x.com", "b@y.com"]. Commas, semicolons and spaces all separate. */
export function allowedEmails(list: string | undefined): string[] {
  return (list ?? "").split(/[\s,;]+/).map((e) => e.trim().toLowerCase()).filter(Boolean);
}

/** Tests only. */
export function _resetAccessCache(): void {
  cache = null;
}
