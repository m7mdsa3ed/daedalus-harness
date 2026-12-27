# Daedalus Harness

A generic [Agent Client Protocol](https://agentclientprotocol.com) harness. The browser is the
real ACP client (`@agentclientprotocol/sdk`); the server is a thin bridge that spawns agent
processes per thread and pipes NDJSON between their stdio and a WebSocket. Ships with Claude
Code (`@agentclientprotocol/claude-agent-acp`); any ACP agent can be added with one registry entry.

```
client (Vite React + Electron shell)  ──WS raw ACP──►  server (Node)  ──stdio──►  agent process
        ▲                                 ──REST──►     profiles / registry / sessions / FCM
```

## Run

You need git, Node 22+, pnpm and a PostgreSQL server you can reach.

```bash
git clone <this repo> daedalus-harness && cd daedalus-harness
./setup.sh            # checks, installs, builds, creates the database, starts, prints a link
```

`setup.sh` never installs system software: a missing prerequisite (or a PostgreSQL it cannot
reach) stops it with the line that fixes it. It starts the server under pm2 when pm2 is
installed (port 4001), else prints `pnpm --dir server serve`. The schema is created by the
server itself on its first boot. Flags: `--local` binds to 127.0.0.1 only, `--port <n>`,
`--no-start`.

Or with Docker, nothing else installed: `docker compose up -d --build`, then
`docker compose run --rm server token` for the token — see `docs/docker.md`.

Open the link it prints — it carries the server URL and the access token, which the client
verifies and then strips from the address bar. From there the app's first-run wizard walks
through the rest: install and log in an agent (Claude Code, Codex, … — logins run on the server,
by terminal or device code), choose what it runs on, create a project, start a thread.

```bash
# development, instead of setup.sh's built server
cd server && pnpm install && pnpm dev          # prints the access token on first start
cd client && pnpm install && pnpm dev          # open http://localhost:5173, enter server URL + token

# desktop (Electron shell merged into the client project)
cd client && pnpm electron:dev                 # dev (frameless, vibrancy/acrylic)
cd client && pnpm electron:dist:win            # package for Windows (nsis + zip); electron:dist for host OS
```

The client stores server URL + token in localStorage (connect screen) — no build-time env.

**The frontend is now the Rust client in `client-rust/`, and the React client in `client/` is deprecated.** `setup.sh` and
Docker still ship the React one, which gets no new features. `client-rust/README.md` says how to run the Rust client, and
`docs/client-rust-release.md` how to host, package and update it.

**The Daedalus agent is now the Rust one in `agent-rust/`, and the Node one in `agent/` is deprecated.** `setup.sh` and
Docker still ship the Node one. `agent-rust/README.md` says how to build the Rust agent and point an agent row at it.

## In-thread controls & metrics

- The composer's bottom row surfaces whatever the agent advertises over ACP: the **permission
  mode** (`session/set_mode` — default / accept edits / bypass / plan for Claude Code) and every
  **config option** (`session/set_config_option`) — model, thinking effort, etc.
- The header shows per-thread metrics: **input/output tokens, cache-hit rate** (from the
  `session/prompt` response's `usage`), **TTFT** (measured client-side), and **context window
  occupancy** (`usage_update`).
- Harness settings (connection, theme, profiles, agents) live on a dedicated Settings page.

## Projects & profiles

A thread = a **project** (the workspace) run by a **profile** (the agent):

- **Project** — working directory plus the MCP servers and skills it links to (by id).
- **Profile** — agent runtime, base URL + API key (env at spawn), model list (per-thread picker),
  default model. API keys never leave the server.
- **MCP servers** (`data/mcp-servers.json`) and **skills** (`data/skills.json`) — defined once,
  attached to any number of projects. MCP servers are sent to the agent in ACP `session/new`;
  skills are symlinked into `<cwd>/.claude/skills/` when the agent process spawns.
  Both have an **Import** button: `GET /api/import` scans what the agents on the server already
  have — `~/.claude.json` (global + per-project `mcpServers`), `~/.codex/config.toml`
  (`[mcp_servers.*]`), and skill directories under `~/.claude/skills`, `~/.codex/skills` and
  installed Claude plugins — minus whatever the library already holds.

Threads are grouped by project in the sidebar; all of it is managed on the Settings page.

## Adding an agent

Append to `server/data/agents.json` — `{apiKey}` `{baseUrl}` `{model}` `{effort}` `{cwd}`
placeholders are filled from the profile/project/thread choices; empty values are omitted:

```json
{ "id": "my-agent", "name": "My Agent", "command": "npx", "args": ["-y", "some-acp-agent"],
  "env": { "MY_API_KEY": "{apiKey}" } }
```

An env value that is a JSON object (e.g. Codex's `CODEX_CONFIG`) is pruned after placeholder
fill: keys whose placeholder resolved empty are dropped, and the var is omitted if nothing
survives.

Placeholders also support conditionals: `{baseUrl?literal}` emits `literal` only when the var is
set — combined with JSON pruning this lets a template emit whole config blocks conditionally.

Shipped agents: **Claude Code** (`ANTHROPIC_*` env), **Codex** (`CODEX_API_KEY`, or ChatGPT
OAuth via `codex login` on the server; model/effort/base-URL via `CODEX_CONFIG` — a profile
Base URL generates a `model_providers` gateway entry using `wire_api: "responses"`; edit the
agent entry to `"chat"` for chat-completions-only gateways).

## Push notifications (FCM)

Optional. Add to `server/data/config.json`:

```json
"fcm": {
  "serviceAccountPath": "/path/service-account.json",
  "webConfig": { "apiKey": "…", "projectId": "…", "messagingSenderId": "…", "appId": "…" },
  "vapidKey": "…",
  "android": { "appId": "1:…:android:…", "apiKey": "…" }
}
```

`android` is only for the installed Android app of `client-rust`. In the Firebase console add an Android app to the
same project with the package name `com.daedalus.rust`, and copy `mobilesdk_app_id` and `current_key` from its
`google-services.json` as `appId` and `apiKey`. The file itself is not needed, and the APK is not rebuilt. Restart the
server after the change.

The client fetches this at runtime and registers a service worker; pushes fire for permission
requests and finished turns while no client is attached. Notification clicks deep-link
(`/?session=<id>`).

## Behavior notes

- Threads survive disconnects: the agent process stays alive (idle timeout in config,
  default 30 min); reconnecting clients rebuild the transcript from the frame journal
  (`GET /api/sessions/:id/journal`) and resume live from a cursor.
- Steering: sending a message during a running turn issues a concurrent `session/prompt`;
  if the agent rejects it, the client cancels and resends.
- Voice input uses the native Web Speech API (mic button hidden where unsupported).

## Tests

```bash
cd server && pnpm test
```
