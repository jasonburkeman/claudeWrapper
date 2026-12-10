export interface Req {
  method: string;
  /** Path without the query string, as received. */
  path: string;
  headers: Record<string, string | undefined>;
}

export interface Env {
  /** Client id of the service token the PC sync uses. Unset when sync isn't configured. */
  SYNC_CLIENT_ID?: string;
  /** Email Access must have verified for the dashboard owner. */
  OWNER_EMAIL: string;
}

export type Who = "owner" | "sync" | null;

/** Decide who is calling. Cloudflare Access has already verified the headers it sets. */
export function authorize(req: Req, env: Env): Who {
  const clientId = req.headers["cf-access-client-id"];
  if (clientId !== undefined && clientId !== "") {
    if (!env.SYNC_CLIENT_ID || clientId !== env.SYNC_CLIENT_ID) return null;
    return req.method === "POST" && req.path === "/api/outside/sync" ? "sync" : null;
  }
  const email = req.headers["cf-access-authenticated-user-email"];
  if (email && env.OWNER_EMAIL && email.toLowerCase() === env.OWNER_EMAIL.toLowerCase()) return "owner";
  return null;
}
