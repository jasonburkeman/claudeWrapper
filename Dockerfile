# claudeWrapper hosted dashboard container (Cloudflare Containers, linux/amd64).
# Built by `npx wrangler deploy`, which needs Docker Desktop running.
#
# Layer layout, for small uploads: the Claude Code program (~420 MB) is its own layer and sits BEFORE
# package.json in the final image, and its build stage depends only on the program's version and
# checksum from the lockfile. So a change to package.json (a script, a version bump, another package)
# reuses the cached Claude Code layer and only the much smaller layers after it are uploaded again.

# Stage 1: read the Claude Code program's version and checksum from the lockfile.
# This stage reruns on any lockfile change, but its output only changes when the program does, and
# the stage below is cached by the content of that output.
FROM --platform=linux/amd64 node:22-bookworm-slim AS claude-ver
WORKDIR /v
COPY package-lock.json ./
RUN node -e "const p=require('./package-lock.json').packages['node_modules/@anthropic-ai/claude-agent-sdk-linux-x64']; \
 if(!p||!p.version||!p.integrity){console.error('claude-agent-sdk-linux-x64 missing from package-lock.json');process.exit(1)} \
 require('fs').writeFileSync('/claude-ver',p.version+' '+p.integrity+'\n')"

# Stage 2: fetch that exact program and check it against the lockfile's checksum.
FROM --platform=linux/amd64 node:22-bookworm-slim AS claude
COPY --from=claude-ver /claude-ver /claude-ver
WORKDIR /dl
RUN set -e; read ver want < /claude-ver; \
 npm pack "@anthropic-ai/claude-agent-sdk-linux-x64@$ver" --silent > /dev/null; \
 tgz=$(ls *.tgz); \
 got=$(node -e "process.stdout.write('sha512-'+require('crypto').createHash('sha512').update(require('fs').readFileSync(process.argv[1])).digest('base64'))" "$tgz"); \
 if [ "$got" != "$want" ]; then echo "checksum mismatch for claude-agent-sdk-linux-x64@$ver" >&2; exit 1; fi; \
 mkdir -p /claude/claude-agent-sdk-linux-x64; \
 tar -xzf "$tgz" -C /claude/claude-agent-sdk-linux-x64 --strip-components=1; \
 rm -rf /dl ~/.npm

# Stage 3: install the app's other packages.
FROM --platform=linux/amd64 node:22-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
# The lockfile was made on Windows and has no libc field, so npm installs both Linux builds of the
# Claude Code program. Both are dropped here: the glibc one comes from the stage above, and the SDK only
# falls back to the musl one when the glibc one is missing (this Debian image is glibc).
RUN npm ci --omit=dev --no-audit --no-fund \
 && rm -rf node_modules/@anthropic-ai/claude-agent-sdk-linux-x64 \
           node_modules/@anthropic-ai/claude-agent-sdk-linux-x64-musl \
 && npm cache clean --force

# Stage 4: the image that runs.
FROM --platform=linux/amd64 node:22-bookworm-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates \
 && apt-get clean \
 && rm -rf /var/lib/apt/lists/* \
 && useradd --create-home --uid 10001 cw

# Claude Code program first: largest layer, and it changes only when the SDK version changes.
COPY --from=claude /claude/claude-agent-sdk-linux-x64 /app/node_modules/@anthropic-ai/claude-agent-sdk-linux-x64
WORKDIR /app
COPY package.json package-lock.json ./
COPY --from=deps /app/node_modules ./node_modules
COPY src ./src
COPY web ./web
COPY deploy/cloudflare/entrypoint.sh /entrypoint.sh
RUN chmod 0755 /entrypoint.sh

EXPOSE 8080
ENTRYPOINT ["/entrypoint.sh"]
