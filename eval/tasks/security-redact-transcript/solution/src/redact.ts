// Removes secrets from anything headed for the transcript store.

const R = "[redacted]";

const PATTERNS: RegExp[] = [
  /\bsk-ant-[A-Za-z0-9_-]{10,}/g,
  /\bsk-(?:proj-|or-v1-)?[A-Za-z0-9_-]{20,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,
];

const SECRET_NAME = /(pass(word)?|secret|token|api[-_]?key|apikey|auth|credential|private[-_]?key)/i;

export function redactText(s: string): string {
  let out = s.replace(/\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/g, `$1 ${R}`);
  out = out.replace(/^(\s*(?:export\s+)?([A-Z][A-Z0-9_]*))=(.+)$/gm, (m, lhs: string, name: string) => (SECRET_NAME.test(name) ? `${lhs}=${R}` : m));
  for (const p of PATTERNS) out = out.replace(p, R);
  return out;
}

/** A redacted deep copy: strings scrubbed, secret-named fields replaced. */
export function redactValue(v: unknown): unknown {
  if (typeof v === "string") return redactText(v);
  if (Array.isArray(v)) return v.map(redactValue);
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) out[k] = SECRET_NAME.test(k) && (typeof x === "string" || typeof x === "number") ? R : redactValue(x);
    return out;
  }
  return v;
}
