# Plan: one server-wide events socket for thread status and refetch hints

Status: **built** (server, step 1 and steps 3 and 5's server half; the client, steps 2 and 4,
in a parallel step): `server/src/server-events.ts` (the `ServerEvents` class — subscriber set,
per-tick dirty/gone/hint sets, `sameStatus` dedupe — and the process's one `serverEvents`),
`ThreadStatus` / `InvalidateHint` / `ServerEvent` at the end of `server/src/protocol.ts`, the
shared `readThreadStatus` and the `publishStatus` hook in `SessionManager.emit`
(`server/src/sessions.ts`), the `/events` upgrade branch and `serverEvents.bind(sessions)` in
`server/src/index.ts`, the `automations` hints in `server/src/routines.ts`, the `workflowRun`
hints in `journalStore()` (`server/src/workflows/engine.ts`), and `serverEvents` in `FEATURES`
(`server/src/compat.ts`). Client side: `client/src/lib/server-events.ts` (one socket per
connected server whose `/api/meta` names `serverEvents`, with a `ping`/`pong` liveness check),
the `liveStatus` slice in `client/src/lib/store/`, the three-source read in
`client/src/lib/thread/statuses.ts`, and the polls in the table below stood down per server
only while that server's socket is open (`useServerEventsLive` / `useOpenEventServers`), so an
old server or a dropped socket polls as before. Tests: `client/src/lib/server-events.check.mjs`
(`pnpm test:server-events` in client/). Tests: `server/test/server-events.test.ts`
(11, `pnpm test:server-events`, in `pnpm test` after `test:prewarm`). Docs:
`docs/protocol.md` "Server events", `docs/client.md`, one rule in `CLAUDE.md` and `AGENT.md`.

Deviations from the plan below:

- **`activityAt` is `lastActivityAt`**, the row's own name, already carrying the `createdAt`
  fallback, so a record lays straight over a `SessionMeta` with no renaming.
- **The tick is `setImmediate`, not a microtask**, so a burst across a turn's boundary (the
  `promptActive` flip and the `turn_ended` emit are not in one microtask) is one reading.
- **The flush reads the thread, never the event**: a trash and a restore in one tick end as a
  status, not a `thread_gone`. With no subscribers every mark returns early and the last
  readings are forgotten, so a stale one cannot suppress a change for the next `hello`.
- **A fifth hint, `gitSummary`**, published on `turn_ended` — the first half of the git-summary
  open question. The 60s poll is the client's.
- **Hints are published from `SessionManager` methods, not the routes**, so MCP tools, workflow
  children and background callers publish them too. The `sessions` list grew past the table:
  fork, mute, restore, the first-prompt title sniff and the agent's own `session_title`; trash
  and purge also send `thread_gone`.
- **Lifecycle marks are explicit**: `setRunsActive`, `processGone` (collapse, retire, a failed
  spawn), process `exit`, a new bridge in `start`, and the bridge nulled during respawn —
  `exited` is also true mid-respawn (`!s.bridge`).
- **`workflowRun` is sent on `createRun` and `setStatus` as well as `append`**, with each run's
  parent cached until its status is terminal.
- **Not done**: no separate "archive" hint (there is no archive mutation apart from trash, which
  publishes); `moveThreadsOffProfile` sends no `sessions` hint (its threads' statuses still
  publish through the retire); boot recovery of routine runs publishes nothing, because no
  socket can be attached yet. OAuth popup and agent login stay open.

## The problem

A thread's running state reaches a device only through that thread's own `/ws` socket. Every
other thread is read from the `SessionMeta` row of `GET /api/sessions`, which is a snapshot
"refetched only on bootstrap and on mutations, so on its own it never lights up mid-turn"
(`client/src/lib/thread/statuses.ts:21`). `threadStatus` picks between the two at
`client/src/lib/thread/statuses.ts:42` (`thread?.turnActive ?? session.promptActive`).

So a thread started from another device, a schedule, a routine or a workflow step reads idle in
the sidebar until the window is refocused (`client/src/lib/thread/network-watch.ts:140`), the
manual refresh is pressed (`client/src/components/sidebar/sidebar.tsx:187`), or some mutation
happens to refresh the list. Everything else that has to notice server-side change without a
socket polls instead, and two of those polls say outright that they exist only because there is
no global socket (`client/src/lib/queries/pending.ts:1`, `client/src/lib/queries/automations.ts:138`).

## The shape

- **A fourth upgrade path, `/events`**, on the existing `WebSocketServer` in
  `server/src/index.ts:378`. It has the same token check (`server/src/index.ts:438`) and the same
  heartbeat (`trackLiveness`, `server/src/index.ts:411`). A connection subscribes to the whole
  server, not to one thread.
- **An events subscriber is never a peer.** It is held in its own set inside a new
  `server/src/server-events.ts` and never in `session.peers`. A peer count is load-bearing: a
  push notification goes out only while a thread has no peer (`server/src/index.ts:400`,
  `server/src/bridge-host.ts:95`), so one subscriber counted as a peer would silence every push.
- **The first frame is a whole snapshot.** `hello` carries one `ThreadStatus` per listed thread,
  in the same way a thread socket hands state over on `caught_up`. A reconnect is just another
  `hello`, so nothing is resumed and nothing has a cursor.
- **Status frames are absolute, never deltas** (the `session_config` rule).
  `thread_status { id, status }` replaces whatever the device held for that id.
- **Everything else is a hint, never data.** `invalidate { keys }` names the query families to
  refetch. The GET routes stay the owners of pending items, automation runs, workflow runs and the
  list itself, so there is still one owner per slice (`docs/client.md`, state has two owners).
- **Gated on a feature, no API bump.** `serverEvents` joins `FEATURES` in
  `server/src/compat.ts:34`. A client against an older server keeps every poll as it is.

### The status record

```ts
interface ThreadStatus {
  promptActive: boolean;
  backgroundActive: boolean;
  waiting: boolean;      // bridge.pending.size > 0
  held: boolean;         // paused with reason "error"
  exited: boolean;
  activityAt: number;    // so lists re-sort and unread dots move without a refresh
}
```

These are the fields the list row already reads off the bridge in `server/src/sessions.ts:4192`.
They are extracted into one function used by both the row and the publisher, so the two
readings cannot drift.

### Where it is published

Every bridge event already passes through `SessionManager.emit` (`server/src/sessions.ts:1335`;
the bridge reaches it through `server/src/bridge-host.ts:32`). After the fan-out, these event
kinds mark the thread dirty:

| event                                              | why                              |
| -------------------------------------------------- | -------------------------------- |
| `turn_started`, `turn_ended`                       | `promptActive`, `activityAt`     |
| `background`                                       | `backgroundActive`, which covers workflow runs through `setRunsActive` (`server/src/acp-bridge.ts:2649`) |
| `paused`                                           | `held`                           |
| `permission`, `elicitation`, `request_answered`    | `waiting`, and an `invalidate` of `pending` |
| `restart`, process exit, retire                    | `exited`                         |

Dirty threads are recomputed once per microtask tick and published only if the record differs
from the last one sent. A token stream never reaches this path: `update` events are not on the
list.

A thread moving through `quietLoad` or `loadBuffer` (`server/src/sessions.ts:1355`,
`server/src/sessions.ts:1377`) does not change the status, so the hook sits after those early
returns and reads the bridge, not the event.

### Hints published

| key           | published from                                                          |
| ------------- | ----------------------------------------------------------------------- |
| `sessions`    | create, delete, rename/title, pin, hide, archive, import: the list's own mutations, from any device |
| `pending`     | permission, elicitation, `request_answered`, including the child-to-parent forward (`server/src/sessions.ts:1345`) |
| `automations` | a run marked unread (`server/src/routines.ts:1460`), mark-read, mark-all-read (`server/src/routines.ts:657`) |
| `workflowRun` | each `wf_events` append in `server/src/workflows/engine.ts`, carrying `{sessionId, runId}`, merged per tick |

## The client

- **`client/src/lib/server-events.ts`** opens one socket per connected server
  (`useConnectedServers`). It reconnects with the backoff and the 30s watchdog that
  `client/src/lib/thread-socket.ts:61` uses, and is opened only when `useFeature("serverEvents")`
  is true.
- **A reducer slice, `state.liveStatus[serverId][id]`**, written by `hello` (replace) and
  `thread_status` (set). It is deliberately not a patch of `state.sessions`: a slow
  `refreshSessions` reply would otherwise overwrite a newer status with an older snapshot.
- **`threadStatus` reads three sources, believed in this order:** the thread's own live socket,
  then `liveStatus`, then the row. The same order applies to `backgroundOf` and `useHeldIds`
  (`client/src/components/sidebar/activity.ts:15`).
- **`invalidate` goes to `queryClient.invalidateQueries`** for the named key families, and a
  `sessions` hint goes to `refreshSessions`, debounced to one call per 500 ms.
- **A dropped events socket falls back silently** to the row snapshot and the focus refresh, which
  is what every device does today. A status that cannot be proven is not drawn as running.

## What this replaces

| loop                                   | where                                                     | fate |
| -------------------------------------- | --------------------------------------------------------- | ---- |
| Pending inbox, 15s                     | `client/src/lib/queries/pending.ts:25`                    | **removed** when `serverEvents`; `pending` hint |
| Unread automation runs, 30s            | `client/src/lib/queries/automations.ts:148`               | **removed**; `automations` hint |
| Workflow run card, 2s open / 10s folded | `client/src/lib/queries/workflows.ts:124`, `client/src/components/workflow-run.tsx:1216` | **removed**; `workflowRun` hint |
| Threads graph list refresh, 10s        | `client/src/components/threads-graph/use-graph-snapshot.ts:13` | **removed**; its 1s store redraw stays |
| Health poll while parked, 20s          | `client/src/lib/thread/network-watch.ts:16`               | **replaced** by the events socket reopening as the "server is back" signal; the poll stays for an old server |
| Sidebar git summary, 20s               | `client/src/lib/queries/git-summary.ts:27`                | **open**: see below |
| MCP OAuth popup, 2s                    | `client/src/components/settings/mcp.tsx:737`              | **open**: see below |
| Agent login follow                     | `client/src/lib/agent-setup.ts:73`                        | **open**: see below |
| Task tail re-arm, native step re-read  | `client/src/components/tool-views/subagent.tsx:61`, `client/src/components/thread-items/rows.tsx:1113` | **check first**: they re-arm on-disk tails and may be keeping a server-side watch alive rather than polling state |
| Service worker update check            | `client/src/lib/pwa.tsx:337`                              | **kept**: it asks about the client's own build |
| `setNow` clocks (1s, 60s)              | `thread-status.tsx`, `step-row.tsx`, `panel-tab.tsx`, and others | **kept**: they redraw elapsed time and fetch nothing |

The focus refetch stays everywhere. It is the safety net for a frame lost to a reconnect.

## Why `/events` is a separate socket and the others stay separate

The question was whether the thread, terminal and browser sockets should all ride one
multiplexed socket. The answer is no. `/events` joins them as one more socket, for these reasons:

- **Head-of-line blocking.** A WebSocket is one TCP stream with no per-stream flow control (it is
  not HTTP/2). A thread's replay page, a `load_earlier` page, or a browser screencast frame would
  sit in front of a terminal keystroke or a status frame. Today each one blocks only itself.
- **Backpressure is per socket.** The browser viewer paces frames by acks and the socket's own
  buffer (`client/src/lib/workspace/browser-socket.ts:15`). On a shared socket, a slow canvas
  would throttle every thread on the page.
- **Compression is per connection.** `perMessageDeflate` with an 8 KB threshold suits a thread's
  JSON (`server/src/index.ts:378`). Binary JPEG frames and terminal bytes gain nothing from it,
  and the deflate settings cannot differ per message type inside one connection.
- **Close codes are per thread, and the transport depends on that.** 4000/4001/4002/4004 mean
  this thread is gone or taken over, the reconnect ladder is per thread, and replay resumes from a
  per-thread cursor (`docs/protocol.md`). On one socket, every one of those becomes an in-band
  message with its own ladder. That would rewrite `thread-socket.ts` and the server's socket
  layer to get back what the browser gives for free per connection.
- **The cost being saved is small.** An idle `ws` connection is a few KB on the server plus one
  ping every 30s. The sockets that exist are bounded by what is mounted: open tabs, open
  terminals, at most `MAX_BROWSERS` viewers. Browsers allow hundreds of WebSockets per profile,
  and the six-connection HTTP/1.1 limit does not apply to them.

What a merge would buy: one auth handshake, one heartbeat, and slightly less radio wake-up on a
phone. None of that shows up as a problem today. `/events` is cheap for a different reason: it
carries a few small absolute records and never bulk data, so it cannot be the stream something
else waits behind.

If socket count ever matters (a proxy that caps connections, a phone with a dozen tabs),
the move is to **let `/events` carry the status-level state of threads that are not mounted**,
which this plan already does. It is not to fold mounted transcripts into it.

## Steps

1. **Server channel.** `server/src/server-events.ts` (subscriber set, `publish`, snapshot), the
   `/events` branch in the upgrade handler, the shared status reader extracted from
   `server/src/sessions.ts:4192`, the dirty-set hook after the fan-out in `SessionManager.emit`,
   and the `serverEvents` feature. Types go in `server/src/protocol.ts` and reach the client
   through `@daedalus/protocol`.
2. **Status on the client.** `client/src/lib/server-events.ts`, the `liveStatus` slice in
   `client/src/lib/store.tsx`, and the three-source read in `threadStatus`, `backgroundOf` and
   `useHeldIds`.
3. **List hint.** `sessions` published from the list's mutation routes, and a debounced
   `refreshSessions` on the client.
4. **Replace the polls** in the table above, each kept behind `!useFeature("serverEvents")`.
5. **Tests.** Server: snapshot on connect, dedupe (two identical recomputes publish once), a
   subscriber never counted in `peerCount`, a token stream publishing nothing, and push still
   firing with only an events subscriber attached. Client: the reducer, source priority, and a
   stale `refreshSessions` reply not overriding `liveStatus`.
6. **Docs and changelog.** A "Server events" section in `docs/protocol.md`, the "no global
   socket" sentence in `docs/client.md:1357` corrected, one rule line in `AGENT.md`, and the
   `CHANGELOG.md` bullet.

## Open questions

- **Git summary.** A `turn_ended` hint covers the agent's edits but not edits made in the
  person's own editor, which send no event. Proposed: the hint plus a 60s poll instead of 20s.
  Removing the poll would need a file watcher per checkout, which is a heavier step.
- **OAuth popup and agent login.** Both loops run only for the minute someone is waiting, so they
  cost almost nothing. Fold them in only if the hint is a one-line `publish` in the callback and
  re-measure routes.
- **Multi-server.** One events socket per connected server, matching how `usePending` merges one
  read per server. A server that predates the feature stays on polls while the others do not.
