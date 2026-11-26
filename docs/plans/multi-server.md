# Daedalus Harness — Unified multi-server view

**Status: built** (client only; no server change). This is the design record; the rule is in
`CLAUDE.md` › Client and UI.

## What it is

A device can store several servers (`daedalus.servers`). With **Show all servers together**
on (Settings › General, stored as `daedalus.servers.unified`, off by default and offered only
with two or more servers stored), the client connects to every stored server at once: the
sidebar, the palette, search and the inbox list every server's threads and projects together,
and each thread keeps living and running on its **home** server. Nothing is copied, nothing
syncs. With the switch off, or one server stored, every path below collapses to the one-server
behaviour it replaced.

The active server becomes the **primary**: settings, the library, boards, imports, backups,
spaces and the dock layout are about it, and switching it is still a remount of the app.

## Identity: tag, never rename

Sessions and projects are UUIDs, so routes, the dock, pins and drafts keep keying on the bare
id. What collides is every deterministic id — agent ids, the virtual `default:<agentId>`
profiles (which a thread on a Default profile carries as its `profileId`), `builtin:*` rows.
So:

- A row read from a **non-primary** server carries a client-only `serverId`
  (`SessionMeta.serverId`, `Project.serverId`). Absent means the primary — the primary's rows
  are never stamped, so a one-server page's rows are exactly what they were, and a present
  `serverId` always means "another server's".
- Nothing is renamed: rewriting `default:claude-code` per server would mean un-rewriting it at
  every API boundary.
- **Lookups by session/project id stay unscoped; a catalog lookup on behalf of a thread is
  scoped to that thread's server.**

## The pieces

| Piece | Where | What it does |
|---|---|---|
| Server store | `lib/settings.ts` | `connectedServers()` (primary first), `serverById`, `loadUnifiedView`/`setUnifiedView`, `subscribeServers` (this tab's writes and the `storage` event) |
| Server map | `lib/server-map.ts` | sessionId → server and projectId → server for non-React code. Fed by `stampSessions` (every fetched session row), `recordSession` (drafts) and `recordProjects` (the unified project list). An unknown id resolves to the primary |
| Subtree server | `lib/server-context.tsx` | `ThreadServerProvider` wraps every `ThreadDock`/`ThreadView` (chat panel, aside, landing console, the sidebar row's info card); `ProjectServerProvider` wraps a project page. Every `useServer()` below them — query keys, catalog hooks, mutations — is that server's |
| All projects | `useAllProjects()` (`queries/catalog.ts`) | One `/api/projects` query per connected server on the existing keys, merged, non-primary rows stamped. Lists that are not about one server use it: sidebar folders, palette, inbox, the dock's prune, the routed thread's space |
| Reader | `useCatalogReader()` | Every reader takes an optional server; `ensure(server)` fetches a non-primary server's projects/profiles/agents into the cache before a create |
| Store | `store/reducer.ts` | `sessionWindows` per server (each server pages its own list; `sessionWindow` is their sum, so the sidebar's counters are unchanged), `servers` status (`loading`/`online`/`offline`), `forget-server` |
| Actions | `actions/core.ts` | `serverOf(sessionId)`/`serverOfMeta(row)` resolve a thread's server; every per-thread call in config/draft/lifecycle/links/send uses it |
| Connections | `thread/connection.ts`, `registry.ts` | `ThreadDeps.serverOf` replaces a captured `settings`; the socket, respawn and by-id reads go to the thread's server. The registry's probe is per thread, so the health check asks that thread's server |
| Network watch | `thread/network-watch.ts` | One probe cache per server; the park poll and the compat re-read cover every connected server |

## Lists, paging and pruning

- **Boot**: every connected server boots at once; the shell's `loaded` waits for the
  primary's first page only. A failed one is `offline` in `state.servers`. Saved-layout tabs
  are looked up after every boot has settled, so each id can be attributed first.
- **Paging**: "load more" asks the server whose loaded window reaches *least* far back, so
  the merged list grows in activity order. Each server keeps its own offset.
- **By id** (`ensureSessionsLoaded`): an id nobody has attributed is asked of every server,
  primary first, until found; an attributed id is asked only of its server.
- **Refresh**: `refreshSessions(server?)` — one server when the caller knows the thread,
  else all (`Promise.allSettled`, only the primary's failure throws). A mutation's tail
  refreshes the server it touched.
- **The sweep is scoped by ownership**: a server's refresh closes sockets only for threads
  it owns (`registry.sweep(live, owned)`). Without this, refreshing A closed B's live sockets.
- **Pruning waits for the whole picture**: composer drafts, pastes and attachments are keyed
  by thread, not server, so they are pruned only while every connected server has answered.
  Draft-session rows are stored per server (the server they will be created on) and pruned
  against that server's list.

## Drafts

A draft is born on its project's server: `newDraftThread` stamps it, records it and stores it
under that server. Moving a draft to a project on another server (the draft's project picker,
the palette) re-resolves the pair against the target server's profiles, clears the agent's
selectors (`configure-draft` with `serverId` is a rescope), moves the stored row between
stores and drops the old server's prewarm. `createSession` ensures the target server's catalog
is cached, then posts there.

Agent-option keys carry the server for a non-primary pair (`<serverId>/<profileId>:<agentId>`),
so two servers' `default:claude-code` never share a remembered answer; the primary's keys are
unchanged.

## Surfaces

- **Sidebar**: folders from every server; with two or more connected a quiet chip names the
  server (dimmed + dot when offline). The thread's info card has a Server row.
- **Palette**: project rows name a non-primary server; search fans out (`searchAllThreads`,
  merged by time — FTS rank is per index — capped at 30; all-failed is the error note).
- **Inbox** (`usePending`): one `/api/pending` poll per server, merged; each item carries its
  `serverId` and the answer goes back to that server.
- **Push**: registered on every connected server (`setupPushAll`); turning notifications off
  tears down every stored server; forgetting a non-active server tears it down too.
- **Project page**: found across servers and drawn under `ProjectServerProvider`.
- **Workspace modules** (`fs-api`, `git-api`, `terminals`, `watch`, terminal and browser
  panels): resolve through `serverForProject(projectId)`.
- **Persisted cache**: each dump holds only the primary's queries, so a forgotten server's
  rows never outlive it in another server's dump.

## Spaces

Spaces are the primary's rows. A non-primary project names none of them, so it is treated as
a project with no space — shown in every space — and `primarySpace` in `app-shell.tsx`
never routes the dock to a space id from another server.

## Not covered

- **Compat per server**: only the primary gets the full-screen gate. A non-primary server on
  an incompatible build shows as online and its threads fail at the socket.
- **Management on other servers**: settings, library, automations, boards and imports stay
  the primary's. Making another server primary is the way to manage it.
- **Moving a thread between servers**: a thread's history lives in its agent's own store on
  its machine; the journal is a cache for reading, never a source for resuming.
- **Same backend stored twice**: sessions dedupe by id in the reducer; catalogs may list twice.

## Verification

Manual pass (no browser automation): run a second dev server on another `DAEDALUS_PORT` with
its own `data/`, add both, turn on **Show all servers together**, then check: both servers'
folders listed with chips; open and continue a thread on the non-primary; a new thread in a
non-primary project runs on that server; palette search answers from both; an inbox question
from the non-primary is answerable; stopping one server marks it offline without touching the
other's open threads; drafts and pins survive while a server is down.
