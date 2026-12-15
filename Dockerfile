# syntax=docker/dockerfile:1.7
#
# Two images from one file:
#   --target server   the Node server, the in-repo Daedalus agent and (by default)
#                     the Claude Code and Codex ACP adapters
#   --target client   the built web client, served as static files by nginx
#
# docker-compose.yml builds both and adds PostgreSQL. See docs/docker.md.

ARG NODE_VERSION=22

# -- Dependencies: agent + server (node-pty compiles here; no linux prebuild) --
FROM node:${NODE_VERSION}-bookworm AS deps
ENV CI=1 ELECTRON_SKIP_BINARY_DOWNLOAD=1
RUN npm install -g pnpm@10.33.0
WORKDIR /app
COPY agent/package.json agent/pnpm-lock.yaml agent/
COPY server/package.json server/pnpm-lock.yaml server/
RUN pnpm --dir agent install --frozen-lockfile \
 && pnpm --dir server install --frozen-lockfile

# -- Server build: compile, then drop dev dependencies -------------------------
FROM deps AS build-server
COPY package.json CHANGELOG.md ./
COPY agent agent
COPY server server
RUN pnpm --dir agent build \
 && pnpm --dir server build \
 && pnpm --dir agent prune --prod \
 && pnpm --dir server prune --prod

# -- Client build: needs server/src (the @daedalus/* aliases) and its deps -----
FROM deps AS build-client
COPY client/package.json client/pnpm-lock.yaml client/pnpm-workspace.yaml client/
COPY client/patches client/patches
RUN pnpm --dir client install --frozen-lockfile
COPY package.json CHANGELOG.md ./
COPY server/src server/src
COPY client client
RUN pnpm --dir client build

# -- Runtime: server ----------------------------------------------------------
FROM node:${NODE_VERSION}-bookworm-slim AS server
# tini reaps the agent processes' orphans and forwards SIGTERM to the server.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates git ripgrep openssh-client procps tini \
 && rm -rf /var/lib/apt/lists/*

# Agents spawn by their globally installed binary (never npx). Baked in here;
# set AGENT_PACKAGES="" to ship none and install them from the app instead.
# Pinned: server/scripts/patch-claude-acp.mjs anchors on the adapter's source,
# and a newer adapter it no longer matches fails the build below.
ARG AGENT_PACKAGES="@agentclientprotocol/claude-agent-acp@0.108.0 @agentclientprotocol/codex-acp@2.7.0"
RUN if [ -n "$AGENT_PACKAGES" ]; then npm install -g $AGENT_PACKAGES && npm cache clean --force; fi

WORKDIR /app
COPY --from=build-server /app/package.json /app/CHANGELOG.md ./
COPY --from=build-server /app/agent/package.json agent/
COPY --from=build-server /app/agent/dist agent/dist
COPY --from=build-server /app/agent/node_modules agent/node_modules
# src/ and drizzle.config.ts travel too: the server runs drizzle-kit against
# src/db/schema.ts to create a fresh database, and `push` needs them.
COPY --from=build-server /app/server/package.json /app/server/drizzle.config.ts /app/server/tsconfig.json server/
COPY --from=build-server /app/server/dist server/dist
COPY --from=build-server /app/server/src server/src
COPY --from=build-server /app/server/scripts server/scripts
COPY --from=build-server /app/server/node_modules server/node_modules
COPY docker/entrypoint.sh /app/docker/entrypoint.sh

# The harness's fixes to the Claude adapter (workflow passthrough, SendMessage
# resume) — re-applied per adapter install, exactly as on a bare-metal host.
RUN if command -v claude-agent-acp >/dev/null; then node server/scripts/patch-claude-acp.mjs; fi

# /data      config.json (token), attachments, backups — DAEDALUS_DATA_DIR
# /home/node agent logins (~/.claude, ~/.codex) and agents installed from the app
# /workspace where projects live
RUN mkdir -p /data /workspace /home/node/.npm-global \
 && chown -R node:node /data /workspace /home/node
ENV NODE_ENV=production \
    HOME=/home/node \
    DAEDALUS_DATA_DIR=/data \
    DAEDALUS_HOST=0.0.0.0 \
    DAEDALUS_PORT=8791 \
    NPM_CONFIG_PREFIX=/home/node/.npm-global \
    PATH=/home/node/.npm-global/bin:$PATH
USER node
WORKDIR /workspace
VOLUME ["/data", "/home/node", "/workspace"]
EXPOSE 8791
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+process.env.DAEDALUS_PORT+'/api/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
ENTRYPOINT ["tini", "--", "/app/docker/entrypoint.sh"]
CMD ["serve"]

# -- Runtime: client ----------------------------------------------------------
FROM nginx:1.27-alpine AS client
COPY docker/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build-client /app/client/dist /usr/share/nginx/html
EXPOSE 80
