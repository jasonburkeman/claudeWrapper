#!/usr/bin/env bash
set -euo pipefail
cd /app
export CW_HOSTED=1
exec node dist/cli.js serve --port 8080
