import type { ClaudeEvent } from "./events.ts";
import { CostMeter } from "./meter.ts";
import { Ledger } from "./ledger.ts";

/** Receives events from every chat's Claude Code process and keeps the ledger. */
export class App {
  private meter = new CostMeter();
  readonly text = new Map<string, string>();

  constructor(readonly ledger: Ledger = new Ledger()) {}

  handle(e: ClaudeEvent): void {
    switch (e.type) {
      case "init":
        this.meter.onInit(e.session_id);
        this.text.set(e.session_id, this.text.get(e.session_id) ?? "");
        break;
      case "text":
        this.text.set(e.session_id, (this.text.get(e.session_id) ?? "") + e.text);
        break;
      case "result":
        this.ledger.record(e.session_id, this.meter.onResult(e));
        break;
    }
  }
}
