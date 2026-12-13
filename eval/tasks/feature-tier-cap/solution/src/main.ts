import { parseConfig, type Config } from "./config.ts";
import { parseArgs } from "./cli.ts";
import { route, type Decision } from "./router.ts";

/** Config file text + command line → the settings in force and the routing decision. */
export function decide(configText: string, argv: string[]): { config: Config; decision: Decision } {
  const config = { ...parseConfig(configText) };
  const { overrides, message } = parseArgs(argv);
  Object.assign(config, overrides);
  return { config, decision: route(message, config.maxTier) };
}
