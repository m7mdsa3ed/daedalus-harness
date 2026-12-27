# Running in Docker

`docker compose` runs the whole harness — PostgreSQL, the server (with the Daedalus agent,
Claude Code and Codex adapters baked in) and the web client — with nothing on the host but
Docker.

```bash
git clone <this repo> daedalus-harness && cd daedalus-harness
docker compose up -d --build
docker compose run --rm server token        # the access token
```

Open `http://<host>:4173/?server=http%3A%2F%2F<host>%3A8791&token=<token>` — or open
`http://<host>:4173` and enter the server URL `http://<host>:8791` and the token. The
first-run wizard does the rest (agent logins run inside the container).

## What runs

| Service | Image | Port | Holds |
| --- | --- | --- | --- |
| `db` | `postgres:16-alpine` | not published | volume `pgdata` |
| `server` | `Dockerfile` target `server` | 8791 | volumes `data` (`/data`: config.json with the token, attachments, backups), `home` (`/home/node`: agent logins, agents installed from the app), `workspace` (`/workspace`: projects) |
| `client` | `Dockerfile` target `client` (nginx) | 4173 | nothing — static files |

The server is the built `dist/`, run as the `node` user (uid 1000) under `tini`, with the
sandbox left at `direct`: agents are the server's children and stop with the container.

## Settings

Put these in a `.env` beside `docker-compose.yml` (gitignored):

| Variable | Default | Meaning |
| --- | --- | --- |
| `POSTGRES_PASSWORD` | `daedalus` | Database password (the database is not published to the host) |
| `DAEDALUS_PORT` | `8791` | Host port for the server |
| `CLIENT_PORT` | `4173` | Host port for the client |
| `DAEDALUS_BIND` | `0.0.0.0` | Host address both ports bind; `127.0.0.1` keeps them local (reach them over SSH) |
| `AGENT_PACKAGES` | Claude + Codex adapters, pinned | npm packages installed globally at build; empty ships none |

Anything else in `data/config.json` (FCM, web search, idle minutes) is edited in the
`data` volume: `docker compose exec server vi /data/config.json`, then restart.

The PWA (push, install) needs https: put a TLS-terminating proxy in front of both ports.

## Projects on the host

Projects live in the `workspace` volume. To work on host folders, replace that line in
`docker-compose.yml` with a bind mount such as `- ./workspace:/workspace`, owned by uid 1000.

## Upgrading

```bash
git pull
docker compose up -d --build
docker compose run --rm server push         # apply schema changes, as pm2:start's db:push does
```

A fresh database needs no push — the server creates the schema on first boot. `push` is
plain `drizzle-kit push` and takes **no backup**: dump first with
`docker compose exec db pg_dump -U daedalus daedalus > backup.sql`.

## Agent adapters

The Claude Code and Codex adapters are pinned (`AGENT_PACKAGES` in the `Dockerfile`) because
`server/scripts/patch-claude-acp.mjs` runs at build and anchors on the adapter's source: a
newer adapter it no longer matches fails the build rather than shipping unpatched. An adapter
installed or upgraded later from the app lands in `/home/node/.npm-global` and is **not**
patched. OpenCode and headless Chrome (the browser tools) are not in the image. The Daedalus agent
in it is the deprecated Node one (`agent/`); `agent-rust/README.md` says what has to change first.
