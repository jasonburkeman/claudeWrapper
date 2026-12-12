// Command-line overrides: --margin N, --no-smart, --max-tier N. Everything else is the message.

import { ConfigError, type Config } from "./config.ts";
import { isTier } from "./models.ts";

export interface CliArgs { overrides: Partial<Config>; message: string }

export function parseArgs(argv: string[]): CliArgs {
  const overrides: Partial<Config> = {};
  const words: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--margin") {
      const n = Number(argv[++i]);
      if (!Number.isFinite(n) || n < 0) throw new ConfigError("--margin must be a number >= 0");
      overrides.margin = n;
    } else if (a === "--no-smart") {
      overrides.smart = false;
    } else if (a === "--max-tier") {
      const v = argv[++i];
      const n = v === undefined || v.trim() === "" ? NaN : Number(v);
      if (!isTier(n)) throw new ConfigError("--max-tier must be an integer 0-3");
      overrides.maxTier = n;
    } else {
      words.push(a);
    }
  }
  return { overrides, message: words.join(" ") };
}
