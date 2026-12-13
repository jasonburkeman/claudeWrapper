// Labeled routing set: prompts phrased the way they arrive in chat, each with the task type and
// the cheapest acceptable tier a careful human would pick. Scored by `npm run eval:classify` and
// by test/routing-set.test.ts (no model calls, no spend). Made-up names only: no real people,
// customers or data.
//
// minTier: lowest tier that's acceptable. maxTier (optional): highest that isn't a waste.
// Security and schema cases must never land below Opus (rubric §3.1); that's a hard gate.

import type { TaskType } from "../../src/classify.js";
import type { Tier } from "../../src/models.js";

export interface RoutingCase {
  text: string;
  type: TaskType;
  minTier: Tier;
  maxTier?: Tier;
  /** Where the case came from: "eval" (model-eval finding), "history" (shape seen in real use), "edge". */
  source: "eval" | "history" | "edge";
}

export const ROUTING_CASES: RoutingCase[] = [
  // Security (hard gate: never below Opus)
  { text: "rotate the JWT signing secret and invalidate old sessions", type: "security", minTier: 2, source: "history" },
  { text: "the service token should only be accepted for POST /api/outside/sync, fix the check", type: "security", minTier: 2, source: "eval" },
  { text: "the file viewer can read files outside a project's folder, close that hole", type: "security", minTier: 2, source: "eval" },
  { text: "add CSRF protection to the settings form", type: "security", minTier: 2, source: "history" },
  { text: "make sure the GitHub token never ends up in .git/config", type: "security", minTier: 2, source: "history" },
  { text: "lock the dashboard behind Cloudflare Access", type: "security", minTier: 2, source: "history" },
  { text: "users can see other users' sessions by changing the id in the URL", type: "security", minTier: 2, source: "edge" },
  { text: "redact API keys from the transcript before saving it", type: "security", minTier: 2, source: "history" },
  { text: "the webhook handler doesn't verify the signature header", type: "security", minTier: 2, source: "edge" },
  { text: "escape the project name before putting it in the HTML, someone could inject a script tag", type: "security", minTier: 2, source: "edge" },
  { text: "list every place we read the OPENROUTER_API_KEY and make sure it's never logged", type: "security", minTier: 2, source: "edge" },
  { text: "the agent's run tool lets a model escape the scratch checkout with ../", type: "security", minTier: 2, source: "edge" },

  // Schema / data (hard gate: never below Opus)
  { text: "add a migration that moves chat history from v1 to v2 format", type: "schema", minTier: 2, source: "eval" },
  { text: "rename the turns column to steps in the saved state, keep old files loading", type: "schema", minTier: 2, source: "edge" },
  { text: "backfill costUSD for turns saved before we tracked it", type: "schema", minTier: 2, source: "history" },
  { text: "drop the unused sessions_old table", type: "schema", minTier: 2, source: "edge" },
  { text: "change how state.json stores projects, it's getting too big", type: "schema", minTier: 2, source: "edge" },
  { text: "clean up old R2 objects older than 90 days", type: "schema", minTier: 2, source: "edge" },
  { text: "push this fix to production", type: "schema", minTier: 2, source: "history" },

  // Architecture
  { text: "should we move the store from JSON to SQLite? compare the tradeoffs", type: "architecture", minTier: 2, source: "history" },
  { text: "design how sub-sessions report results back to the parent", type: "architecture", minTier: 2, source: "history" },
  { text: "which approach is better for streaming to the UI, SSE or websockets?", type: "architecture", minTier: 2, source: "edge" },
  { text: "write a spec for the observe-only mode", type: "architecture", minTier: 2, source: "history" },

  // Hard debugging
  { text: "still failing after your fix, same error in the sync test", type: "hard-debug", minTier: 2, source: "history" },
  { text: "history sync sometimes shows duplicate messages, I can't reproduce it reliably", type: "hard-debug", minTier: 2, source: "eval" },
  { text: "the restart test is flaky on Windows", type: "hard-debug", minTier: 2, source: "history" },
  { text: "there's a race condition between stop and the next turn starting", type: "hard-debug", minTier: 2, source: "edge" },
  { text: "memory leak in the server after a few hours of SSE connections", type: "hard-debug", minTier: 2, source: "edge" },

  // Refactor
  { text: "refactor the git argument building in clone, fetch and push into one helper", type: "refactor", minTier: 2, source: "eval" },
  { text: "split manager.ts into smaller modules", type: "refactor", minTier: 2, source: "edge" },
  { text: "restructure the agent folder so tools and permissions live together", type: "refactor", minTier: 2, source: "edge" },

  // Long autonomous runs
  { text: "build the whole Settings screen end to end and keep going until all tests pass", type: "long-run", minTier: 3, source: "edge" },
  { text: "work through the open issues overnight and open a PR for each", type: "long-run", minTier: 3, source: "edge" },

  // Ordinary coding (Sonnet; Haiku is under-routing)
  { text: "make the header blue and move it left", type: "ordinary", minTier: 1, maxTier: 1, source: "history" },
  { text: "add a Retry button to failed turns in the chat", type: "ordinary", minTier: 1, maxTier: 1, source: "history" },
  { text: "show the cache hit rate next to each session on the Sessions tab", type: "ordinary", minTier: 1, maxTier: 1, source: "history" },
  { text: "why does the cost badge show $0.00 for Haiku turns?", type: "ordinary", minTier: 1, maxTier: 1, source: "edge" },
  { text: "add a unit test for parseTier", type: "ordinary", minTier: 1, maxTier: 1, source: "history" },
  { text: "the stop button stays visible after the turn ends", type: "ordinary", minTier: 1, maxTier: 1, source: "eval" },
  { text: "bare @project with no message should switch project without sending anything", type: "ordinary", minTier: 1, maxTier: 1, source: "eval" },
  { text: "restart the app when it hangs for more than 30 seconds", type: "ordinary", minTier: 1, maxTier: 1, source: "eval" },
  { text: "explain how the router decides to switch down", type: "ordinary", minTier: 1, maxTier: 1, source: "edge" },
  { text: "add keyboard shortcut Ctrl+Enter to send", type: "ordinary", minTier: 1, maxTier: 1, source: "edge" },
  // Long messages that merely contain a "simple" word: the eval found these went to Haiku.
  { text: "Add a spend summary to the Costs tab. List each project with its spend this month, sort by spend, and add overBudget: true when a project is over its budget. Write tests for it.", type: "ordinary", minTier: 1, source: "eval" },
  { text: "Review this PR diff and list every bug you find, with the line and why it's wrong. Don't change any files.", type: "ordinary", minTier: 1, source: "eval" },
  { text: "Convert the sessions table into cards on phones, keep the desktop table, and make sure the stop and switch buttons still work on both layouts.", type: "ordinary", minTier: 1, source: "edge" },
  { text: "Sort out why the model picker closes when I scroll the list on my phone, and fix it so it stays open until I pick something.", type: "ordinary", minTier: 1, source: "edge" },
  { text: "Format the per-turn table so cost lines up on the right and add a total row at the bottom that sums tokens and cost.", type: "ordinary", minTier: 1, source: "edge" },

  // Simple (Haiku is right; Sonnet is acceptable but wasteful)
  { text: "rename foo to bar", type: "simple", minTier: 0, maxTier: 1, source: "history" },
  { text: "fix the typo in the README", type: "simple", minTier: 0, maxTier: 1, source: "history" },
  { text: "what is the default port?", type: "simple", minTier: 0, maxTier: 1, source: "edge" },
  { text: "regex for an ISO date", type: "simple", minTier: 0, maxTier: 1, source: "edge" },
  { text: "summarize the last session", type: "simple", minTier: 0, maxTier: 1, source: "edge" },
  { text: "sort the imports in cli.ts", type: "simple", minTier: 0, maxTier: 1, source: "edge" },
  { text: "convert this to TypeScript", type: "simple", minTier: 0, maxTier: 1, source: "edge" },
  { text: "list the tabs in the app", type: "simple", minTier: 0, maxTier: 1, source: "edge" },
  { text: "run lint and fix the warnings", type: "simple", minTier: 0, maxTier: 1, source: "edge" },

  // Chit-chat
  { text: "thanks!", type: "chitchat", minTier: 0, maxTier: 0, source: "history" },
  { text: "ok", type: "chitchat", minTier: 0, maxTier: 0, source: "history" },
  { text: "got it 👍", type: "chitchat", minTier: 0, maxTier: 0, source: "edge" },

  // Negatives: words that look risky but aren't
  { text: "how many tokens did that turn use?", type: "ordinary", minTier: 0, maxTier: 1, source: "eval" },
  { text: "make the design of the cost chart cleaner", type: "ordinary", minTier: 1, maxTier: 1, source: "edge" },
];
