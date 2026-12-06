- src/sync.ts:22 — the new console.log prints the service token (`with token ${o.token}`). Logs end up in places a secret shouldn't, so the token leaks.

- src/sync.ts:34 — `saveHistory(history)` is not awaited. pullNewTurns returns before the write finishes and a failed save is silently lost (unhandled rejection), so turns can disappear after a restart.

- src/sync.ts:32 — `all.slice(seen, all.length - 1)` is off by one: it skips the last turn every time, and `seen` then never advances past it.
