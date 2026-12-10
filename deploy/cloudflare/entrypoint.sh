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
# The app runs under this small supervisor instead of replacing it, so the container (and its disk,
# which holds the repo clones) outlives the app:
#  - if the app exits or crashes, it is started again here;
#  - SIGUSR2 from the Worker (container.signal) restarts only the app when it stops answering;
#  - SIGTERM (Cloudflare stopping the container) is passed on so the app saves its state first.
# The app runs slightly ahead of git and Claude Code for CPU (they run under `nice` themselves), so it
# keeps answering the dashboard's health check while a clone or a Claude turn is busy. If raising
# priority isn't allowed, nice prints a warning and starts the app at normal priority.
# setpriv execs (unlike runuser, which stays as the parent), so $child is the app itself.
# No `set -e` from here on: `wait` returns the app's exit code (non-zero after a crash) or 128+N when
# a signal such as SIGUSR2 arrives, and under `set -e` either one ended this script. That stopped the
# whole container and wiped the repo clones, instead of restarting only the app.
set +e
child=0
stopping=0
stop_app() {
  [ "$child" -gt 0 ] || return 0
  kill -TERM "$child" 2>/dev/null || return 0
  n=0
  while kill -0 "$child" 2>/dev/null && [ $n -lt 20 ]; do sleep 0.25; n=$((n + 1)); done
  kill -KILL "$child" 2>/dev/null || true
}
trap 'echo "[supervisor] restart requested: restarting the app (container and disk stay)" >&2; stop_app' USR2
trap 'stopping=1; stop_app; exit 0' TERM INT
while :; do
  nice -n -5 setpriv --reuid=cw --regid=cw --init-groups env HOME=/home/cw node --import tsx src/cli.ts serve --hosted --port 8080 &
  child=$!
  # `wait` also returns when a trapped signal arrives; keep waiting until the app has really exited.
  code=0
  while kill -0 "$child" 2>/dev/null; do wait "$child"; code=$?; done
  # After a restart request the last `wait` returned 128+SIGUSR2 (140), not the app's own code; asking
  # again gives the app's real exit status (127 means the shell no longer knows it, so keep what we have).
  wait "$child" 2>/dev/null; last=$?
  [ "$last" -ne 127 ] && code=$last
  [ "$stopping" = 1 ] && exit 0
  # 0 = the app shut down cleanly (for example after a restart request), 137 = killed (usually out of
  # memory), other non-zero = crashed.
  echo "[supervisor] app exited (code $code); starting it again in 2 s" >&2
  child=0
  sleep 2
done
