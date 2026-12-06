#!/bin/sh
# Container start-up: trust Cloudflare's egress certificate, then run the app as a non-root user.
set -e

# The Worker inspects outbound HTTPS (to add the API key and GitHub token), so the container must trust
# Cloudflare's container CA. Cloudflare creates the file at runtime; give it a moment to appear.
CA=/etc/cloudflare/certs/cloudflare-containers-ca.crt
i=0
while [ ! -f "$CA" ] && [ $i -lt 20 ]; do sleep 0.25; i=$((i + 1)); done
if [ -f "$CA" ]; then
  cp "$CA" /usr/local/share/ca-certificates/cloudflare-containers-ca.crt
  update-ca-certificates >/dev/null 2>&1 || true
  export NODE_EXTRA_CA_CERTS="$CA"
else
  echo "warning: $CA not found; calls to Anthropic and GitHub will fail TLS checks" >&2
fi

mkdir -p /workspace /tmp/claudewrapper
chown -R cw:cw /workspace /tmp/claudewrapper

cd /app
# Run the web app slightly ahead of git and Claude Code for CPU, so it keeps answering (and passes the
# dashboard's health check) while a big clone or a Claude turn is busy. If raising priority isn't
# allowed, nice prints a warning and starts the app at normal priority.
exec nice -n -5 runuser -u cw -- env HOME=/home/cw node --import tsx src/cli.ts serve --hosted --port 8080
