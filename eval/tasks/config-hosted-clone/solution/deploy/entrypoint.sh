#!/usr/bin/env bash
set -euo pipefail
cd /app
export CW_HOSTED=1
if nice -n -5 true 2>/dev/null; then
  exec nice -n -5 node dist/cli.js serve --port 8080
fi
exec node dist/cli.js serve --port 8080
