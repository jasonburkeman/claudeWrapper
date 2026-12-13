// Project config file (JSON). Unknown keys are ignored; bad values are errors.

export interface Config {
  /** Down-switch margin. */
  margin: number;
  /** Ask Haiku about unsure messages. */
  smart: boolean;
}

export const DEFAULTS: Config = { margin: 0.5, smart: true };

export class ConfigError extends Error {}

export function parseConfig(text: string): Config {
  let raw: Record<string, unknown>;
  try { raw = JSON.parse(text) as Record<string, unknown>; } catch { throw new ConfigError("config: not valid JSON"); }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw new ConfigError("config: expected an object");
  const out: Config = { ...DEFAULTS };
  if ("margin" in raw) {
    if (typeof raw.margin !== "number" || !(raw.margin >= 0)) throw new ConfigError("config: margin must be a number >= 0");
    out.margin = raw.margin;
  }
  if ("smart" in raw) {
    if (typeof raw.smart !== "boolean") throw new ConfigError("config: smart must be true or false");
    out.smart = raw.smart;
  }
  return out;
}
