# MCP Events (`io.modelcontextprotocol/events`, SEP-3415) — full support

**Status: planned.** Nothing built yet. When it lands, the rule goes in `CLAUDE.md` ›
MCP, skills, commands, workflows and the mechanism in `docs/mcp-and-workflows.md`. The
sibling plan `docs/plans/mcp-extensions.md` owns the SDK v2 client migration this depends on;
this plan does not repeat it.

## What it is

MCP is request-driven: a client asks, a server answers. The Events extension lets a **client
subscribe to things that happen in an upstream system** — a new email, a push, an incident —
and have an agent react when nobody is asking. It is one extension, three delivery modes, and
it needs protocol revision `2026-07-28` or later (per-request client capabilities,
`server/discover`, `subscriptions/listen` — none of which the 2025 handshake has).

Verified 2026-12-16 against the normative text in
`modelcontextprotocol/ext-events` `specification/beta/events/events.mdx` and the docs at
`modelcontextprotocol.io/extensions/events`:

| Piece | Shape |
|---|---|
| Identifier | `io.modelcontextprotocol/events`; SEP-3415 is Final, the extension is **Beta** |
| Negotiation | Server advertises it under `capabilities.extensions` in its `server/discover` answer (`{listChanged?}`); the client declares it per request under `_meta["io.modelcontextprotocol/clientCapabilities"].extensions`. **Both sides opt in.** A server without it answers `events/*` with `-32601` |
| Discovery | `events/list {cursor?}` → `{resultType:"complete", events[{name, title?, description?, delivery[], inputSchema, payloadSchema, _meta?}], nextCursor?}` |
| Occurrence | `{eventId, name, timestamp, data, cursor?, _meta?}` — `eventId` is the upstream's stable id, for dedup within a subscription; `cursor` is an opaque watermark |
| Poll | `events/poll {name, arguments, cursor, maxAgeMs?, maxEvents?}` → `{events[], cursor, truncated, hasMore, nextPollMs}`. No subscribe step: the first poll with `cursor: null` bootstraps ("start from now"). Drain at once on `hasMore`, else wait `nextPollMs` |
| Push | `events/stream` — one long-lived request per subscription; occurrences arrive as `notifications/events/event`, the stream's subscription id in `_meta`. Closing the request ends it |
| Webhook | `events/subscribe {name, arguments, delivery:{mode, url(https), secret(whsec_…)}, cursor, maxAgeMs, ttlMs}` → `{id, refreshBefore, cursor, truncated, deliveryStatus?}`; refresh before TTL; `events/unsubscribe`. Deliveries are **Standard Webhooks** HMAC-signed POSTs; control bodies are `verification`, `gap`, `terminated` |
| Dynamic types | `notifications/events/list_changed`, only on an opted-in `subscriptions/listen` stream (`filter.eventsListChanged: true`) |
| Removal | `notifications/events/terminated` (push) or a `terminated` envelope (webhook) with `NotFound {kind:"event"}` or `Unsupported {feature, reason:"schema_changed"}`; purely additive changes MUST NOT terminate |
| Guarantees | At-least-once when upstream is durable and the client resumes from its cursor; replay optional per event type; `truncated: true` is a possible gap; dedup by `eventId`; poll and push are ordered, webhook ordering is best-effort (`timestamp` orders them) |
| Security | Payloads are **untrusted data** (prompt injection), like tool results. Server checks authorization at subscribe *and* delivery, terminates on revocation. Receiving an event never authorizes the agent to act |

## The SDK situation (measured, not assumed)

Measured on npm 2026-12-16:

- `@modelcontextprotocol/client` **2.5.0** — the v2 line implementing 2026-07-28. Its exports
  are `.`, `./stdio`, `./ext/skills`, `./validators/*`. **No Events API, no `./ext/events`.**
- `@modelcontextprotocol/server` **2.5.0** — same: `./ext/skills` only, no Events.
- `@modelcontextprotocol/ext-tasks` **0.2.3** exists (the Tasks extension has a package).
- `@modelcontextprotocol/ext-events` **does not exist on npm** (404). The Inspector issue
  (modelcontextprotocol/inspector#3026) records the same finding and implements the client
  side itself with raw `client.request(...)` and its own schemas, exactly as it does Skills.

So: **the Events wire calls are ours to write**, on top of the v2 client's raw request door,
and both halves live behind one module so the day an `./ext/events` subpath ships there is one
file to swap. The repo is on `@modelcontextprotocol/sdk` `^1.30.0` in `server/` and `agent/`
today, which implements none of this and does not even speak `server/discover` — the v2
migration in `docs/plans/mcp-extensions.md` phase 1 is a **prerequisite**, not a parallel
track.

## Decisions

The four that shaped this plan, answered by the person who owns the product:

1. **All three delivery modes.** Poll, push and webhook. Webhook is the one with an outside
   dependency (a publicly reachable https callback), so it is gated and degrades: an
   installation nobody can reach still gets poll and push for the same event type.
2. **Both owners in one phase** — a server-owned watcher that feeds the signals engine, and
   the Daedalus agent's own client. They are not the same job: a thread's MCP client dies
   with its thread, and a signal must keep listening when no thread is open.
3. **A new trigger kind, `mcp_event`.** A signal declares the MCP server, the event type, and
   the subscription arguments; the subscription's cursor and dedup state live in
   `signal_trigger_state` beside the poll trigger's.
4. **All four surfaces in one plan**: the server's catalog/Settings, the signals engine, the
   Daedalus agent, and the harness's own MCP servers publishing events.

Adding to those, decided here:

5. **`mcp.<event>` is a reserved platform prefix.** The watcher is the only emitter, exactly as
   `git.head_moved` is `git-watch.ts`'s. The API (`POST /api/signals/events`) must refuse it,
   or any caller could forge an event that starts runs.
6. **One subscription per (server, event, arguments), shared by every trigger that names it.**
   Two signals watching `incident.created` for the same service is one `events/poll` loop and
   one cursor, not two. The cursor is per subscription; a trigger's state points at it.
7. **The watcher reconciles from runnable signals, like the git watcher.** A subscription
   exists because some `active`/`dry_run` signal's published version names it; nothing
   subscribes speculatively, and an install with no such signal opens no connection.
8. **Event payloads are wrapped before any model sees them.** `signals/fire-payload.ts` is the
   existing untrusted-payload wrapper; `data` goes through it on the way into a run or a turn.
   The spec's own advice — minimal payloads, fetch the content with a tool — is the default we
   ship.
9. **Waking an idle thread is not a new mechanism.** ACP has no server-initiated turn, and the
   harness already owns one waker: an `agent.run` step on a signal. So "an event starts an
   agent" is an `mcp_event` trigger routed to an Agent turn step. The agent-side work in this
   plan is what a *running* turn may do (hear events it subscribed to), never a second
   scheduler.
10. **Deliveries are not journaled in the thread.** An occurrence is an engine event, not a
    `session/update`; it reaches a turn through the harness, and the transcript shows what the
    agent did about it.

## Pieces

| Where | What |
|---|---|
| `server/src/mcp-events.ts` **(new)** | The wire: capability detection on a live client, `events/list` (paged, TTL-cached like `mcp_catalog`), the three delivery loops, occurrence validation, `eventId` dedup, `truncated` gap bookkeeping. One function per method, all of them taking a `Client` — no policy |
| `server/src/signals/mcp-events.ts` **(new)** | The watcher: reconcile the subscription set from runnable signals, choose a delivery mode per event type, run the loops, emit `mcp.<event>` through `runtime.emit`. The `git-watch.ts` shape |
| `server/src/mcp-check.ts` | v2 client; `events?: McpCheckEntry[]` on `McpCheckResult`; export the pooled client so the watcher shares one connection per row instead of a second stdio child |
| `server/src/signals/types.ts`, `schemas.ts`, `edits.ts` | The `mcp_event` trigger kind, its fields, and the builder's JSON Schema |
| `server/src/signals/events.ts` | `"mcp."` in `RESERVED_PREFIXES`; the `mcp.<event>` platform `EventDef` with its fields |
| `server/src/signals/service.ts` | Reconcile call on the trigger-config change and on the scheduler's pass; `mcp_event` excluded from `runDueTriggers` (it is pushed, not polled by the scheduler) |
| `server/src/routes/signals.ts` | `/mm/<key>/<subscriptionId>` — the webhook receive door, unauthenticated like `/sg`, verified by the Standard Webhooks signature the subscription minted. `POST /api/signals/:id/start` unchanged |
| `server/src/routes/library.ts` | `GET /api/mcp-servers/:id/events` (the builder's picker) and `events` on `/catalog` |
| `server/src/db/schema.ts` | `mcp_subscriptions` (the shared subscription + cursor) and the two/three additive columns on `signal_trigger_state` |
| `agent/src/mcp.ts` | v2 client (mcp-extensions phase 1), then: the events capability, `events/list` per handle, and a subscription a turn may hold |
| `client/src/lib/settings.ts`, `components/settings/mcp-detail.tsx`, `mcp.tsx` | The Events rail on the detail page, and a count on the library badge |
| `client/src/components/signals/mawared/` | The `mcp_event` trigger card |
| `server/src/*-mcp.ts` | Our built-in servers answering `events/list` and `events/poll`/`events/stream` — depends on mcp-extensions phase 6 (v2 `McpServer`) |

## Phases

Each phase ships alone, with its tests, its `CHANGELOG.md` line and a `FEATURES` entry where
the client must gate on it. Additive throughout: no `API` bump is planned.

### Phase 0 — Prerequisites (not this plan's work)

`docs/plans/mcp-extensions.md` phase 1: both MCP clients move to `@modelcontextprotocol/client`
v2 with `server/discover` negotiation and the `initialize` fallback. Nothing in this plan can
be built on v1: there is no `server/discover`, no per-request `_meta` capabilities, no
`subscriptions/listen`. **Gate:** that plan's phase 1 gate, unchanged.

### Phase 1 — The wire, and what a server offers

`server/src/mcp-events.ts`, `server/src/mcp-check.ts`, `client/src/lib/settings.ts`,
`client/src/components/settings/mcp-{detail,}.tsx`.

- `eventsOf(client)` — one `events/list`, paged by `nextCursor`, honouring `listChanged`.
  Returns descriptors as they arrived; `inputSchema`/`payloadSchema` carried whole for the same
  reason a tool's schemas are: what it takes and what it answers is half of what a reader needs.
- `supportedBy(capabilities)` — reads `capabilities.extensions["io.modelcontextprotocol/events"]`
  off the discover answer. A server that did not declare it is never asked anything: the
  `events/*` requests are not sent, so no `-32601` is manufactured into a "broken server".
- `McpCheckResult.events?: McpCheckEntry[]` (name, title, description, delivery modes, both
  schemas) inside the existing `mcp_catalog.result` jsonb — **no schema change**, and a
  remembered listing simply has no events until its TTL expires.
- A Settings rail section on `mcp-detail.tsx` beside tools/prompts/resources, with the same
  contract view: `inputSchema` fields, `payloadSchema` fields, the delivery modes as chips.
  A reading and nothing more.
- Library badge counts events beside tools/prompts/resources (`useMcpCatalog`).
- `GET /api/mcp-servers/:id/events` for the builder's picker (`x-source: "mcpEvents"`), and the
  same list on `/catalog`.
- **Gate:** `pnpm test:mcp-check` (new fixture: a v2 server declaring the extension, one that
  does not, one that declares it and answers `-32601`), server typecheck, client `tsc -b`.
- **Feature:** `mcpEvents` (additive).

### Phase 2 — The subscription registry (server-side, no signals yet)

`server/src/db/schema.ts`, `server/src/signals/pgStore.ts` (or `server/src/mcp-subscriptions.ts`
if this is better owned outside the engine), `server/src/mcp-events.ts`.

- Table `mcp_subscriptions`: `id`, `server_id` (FK `mcp_servers`, cascade), `event`, `args`
  jsonb, `mode` (`poll` | `push` | `webhook`), `cursor`, `gap_after` (the last `truncated` mark),
  `error`, `last_delivery_at`, `subscribed_at`, `expires_at`, `secret` (webhook, `whsec_`),
  `delivery_status` (the server's own report, when it gives one). Unique on
  `(server_id, event, canonical_json(args))`.
- The cancel case is the pair: a subscription is *derived*, so reconcile is idempotent and a
  failing subscription is recorded (`error`) rather than silently dropped; a `terminated` with
  `NotFound` drops it and the trigger that wanted it is told, once.
- **Canonical JSON before the unique key**, because `jsonb` reorders keys — the same `canon()`
  lesson the workflow journal already paid for.
- **Gate:** `pnpm test:signal-store` extension for the upsert/cancel, `pnpm test:mcp-check`
  for the canonical key.

### Phase 3 — The three delivery loops

`server/src/mcp-events.ts`, `server/src/signals/mcp-events.ts`.

- **Poll:** one loop per subscription. `cursor: null` first, then the returned cursor; drain
  immediately on `hasMore`, else wait `nextPollMs` with a floor (`MCP_EVENTS_POLL_FLOOR_MS`,
  default 1s). `maxAgeMs` passed so an installation that was off for a week is not buried.
  `truncated: true` sets `gap_after` and is **said**, never swallowed: the run that started on
  the next event carries `event.gap = true`, and the timeline has a row for it.
- **Push:** one `events/stream` request per subscription; closing the request or the process
  ends it, so the mode's own lifecycle *is* the retry policy — a stream that closes is a
  subscription that needs opening again, with the cursor, on the next reconcile.
- **Webhook:** `events/subscribe` needs a public https callback, so the mode is chosen only
  when the harness can be reached (`DAEDALUS_PUBLIC_URL`, else the tunnel's URL); refresh at
  `refreshBefore` minus a margin; `verification`, `gap` and `terminated` envelopes handled as
  the spec defines them, with the Standard Webhooks signature verified in constant time.
  `delivery.secret` is minted per subscription from `data/loopback-secret` and lives in the
  row; a subscription that is granted no expiry is refreshed anyway on the server's schedule.
- Mode choice order, per event type, from what it advertises: **webhook** when we have a
  reachable callback, else **push**, else **poll**. Overridable by the trigger (`mode` field).
- Dedup: `eventId` per subscription, bounded (a ring of the last N, in the row), so a replayed
  poll after a restart does not start a second run.
- **Gate:** `server/test/mcp-events.test.ts` against a fixture server that speaks all three
  modes: bootstrap, replay, `hasMore`/`maxAgeMs`, a retention-window `truncated`, stable
  `eventId`, `nextPollMs` honouring and the floor, a push stream's ordering, a webhook's
  challenge → event → `terminated` with a valid and an invalid signature, and a 2025-era server
  never being asked.

### Phase 4 — The signals side: the `mcp_event` trigger

`server/src/signals/{types,schemas,edits,events,service,catalog}.ts`,
`client/src/components/signals/mawared/`.

- Trigger fields: `server` (library MCP row, `x-source: "mcpServers"`), `event` (`x-source:
  "mcpEvents"`, `x-dependsOn: "server"`), `arguments` (rendered from the event's `inputSchema`,
  expressions over `settings` allowed), then the parts every trigger has — `subject`, `when`,
  `input`, `onExisting`, `priority`, `mode`, `entry`, `notes`. The subject sees `event` (the
  occurrence's `data`), so `subject: { type: "incident", id: "=event.incidentId" }` reads the
  way an `event` trigger does today.
- `RESERVED_PREFIXES` gains `"mcp."`; a platform `EventDef` named `mcp.<event>` is registered
  per subscription (owner `system`, broadcast, fields from `payloadSchema`), so a *waiting*
  run, an interrupt, a handler and an event trigger all work on it with no new machinery. The
  watcher emits `{name: "mcp." + occ.name, subject, payload: {occurrence..., eventId, at}}`.
- Delivery into a run: the payload goes through `signals/fire-payload.ts` before an agent turn
  sees it. `data` is untrusted; the wrapper is the one door.
- Builder: the trigger card, its pickers (server → event → arguments), and the Events list in
  the node-types payload so the expression editor can autocomplete `event.` fields.
- A publish is what opens a subscription (a draft subscribes nothing); a dry run's subscription
  delivers to dry runs only, which the runtime already enforces per run.
- **Gate:** `pnpm test:signal-triggers`, `pnpm test:signal-engine`, `pnpm test:signal-routes`,
  the builder's own typecheck, plus a `test/signals/mcp-events.test.ts` that runs the real
  engine on a memory store: a subscription starts a run, an unchanged `eventId` starts none, a
  `truncated` gap is visible on the run, a `signal` policy wakes the live run's wait.

### Phase 5 — The webhook door

`server/src/routes/signals.ts` (or `routes/mcp-events.ts`), `server/src/index.ts`.

- `/mm/<key>/<subscriptionId>` outside the bearer check, exactly as `/sg` is: **the path is the
  credential** and the subscription row is the authority. One route, one consumer, no auth
  scheme of its own.
- Verified Standard Webhooks: the `whsec_` secret per subscription, the timestamp tolerance,
  a constant-time compare, a body cap (`WEBHOOK_MAX_BYTES` has precedent). A refused body is a
  401 and a row in the subscription's `error`; a replay is idempotent by `eventId`.
- Refuses to mint a subscription at all when there is no public URL, and says so on the trigger
  ("this server is not reachable from the internet; this event will use poll/push") rather than
  failing at the first delivery.
- **Gate:** `pnpm test:signal-routes` extension and a webhook fixture; a signed delivery, a bad
  signature, a stale timestamp, an oversized body, a `terminated` envelope.

### Phase 6 — The Daedalus agent

`agent/src/mcp.ts` (post-phase 0), `agent/src/mcp-events.ts` (new), `agent/src/turn.ts`,
`agent/src/tools/`.

- Each `McpHandle` learns its servers' event types (from the discover answer's capability and
  one `events/list`), with the same TTL-cache rule as prompts, so the model can be told what it
  may wait on **inside a turn** without a tool call.
- A turn may hold a subscription for its own length: occurrences arrive as a progress/notice
  update on the turn (the existing `extras.onProgress` door, or a `_daedalus/session_update_ext`
  event), and a cancellation closes it. This is what an agent-side subscription is *for* —
  a long build, a deploy finishing, a CI job — and it is bounded by the turn, so nothing has to
  survive a process.
- **The model never acts on a payload's say-so**: the turn's instruction block says an
  occurrence is a hint to verify with a normal tool call, which is the spec's own security
  model and the only one that survives a malicious server.
- Not in this phase: waking an idle thread. That is decision 9 — an `agent.run` step.
- **Gate:** `pnpm test:mcp-features` (the fixture server's events), `pnpm test:tools`,
  `pnpm test:turn`, whole `pnpm test`.

### Phase 7 — Our servers publish events

`server/src/harness-mcp.ts`, `agents-mcp.ts`, `signals-mcp.ts`, `knowledge-mcp.ts`,
`server/package.json`. **Depends on mcp-extensions phase 6** (the v2 `McpServer` line), because
`events/*` needs `server/discover` and per-request capabilities and the v1 `McpServer` has
neither. Measured: `@modelcontextprotocol/server` 2.5.0 ships `./ext/skills` and **no** Events,
so this is hand-written too, in one shared helper.

- What each server offers, in the shapes that already exist:
  - `harness`: `project.changed`, `thread.created`, `signal.run_finished` … as thin wrappers
    over the harness's own event log, so an agent can *subscribe* instead of polling a route.
  - `signals`: one event type per `emit_event` name the step declared (already a closed,
    schema-checked list), so an outside client hears what an agent's step raises.
  - `agents`: `run.finished` / `run.failed` per run, which is the far end of the
    `<task-notification>` path — a client that speaks Events waits on the subscription instead.
- `events/poll` first (stateless, no daemon), `events/stream` where the transport holds a
  request open (stdio does), webhook never from a child — it has no public URL.
- Identity is the server's own ids (`eventId` = the journal's row id or the signal event id) so
  dedup works across poll and a replayed stream.
- **Gate:** `pnpm test:harness-mcp`, `pnpm test:task-agent`, `pnpm test:signal-routes`, plus a
  fixture test that our own client subscribes to our own server end to end — the cheapest proof
  that both halves agree.

### Phase 8 — The client's own view of a subscription

Small, and last, because nothing depends on it: Settings › MCP draws a server's events (phase
1) and a signal draws its trigger; a page listing *live subscriptions* with their cursor, mode,
last delivery and error is the operator's window on the one part that is otherwise invisible
(`GET /api/mcp-subscriptions`). Feature `mcpEvents`, additive.

## Risks

- **The extension is Beta.** The identifier is fixed but schemas and envelopes may move. Pinning
  `ext-events` to a commit (as the repo's own note says) and keeping every wire shape in one
  module is the whole mitigation; a shape change must be one file and one test fixture.
- **`ext-events` does not exist on npm**, so we own the types. They can be *derived* from
  `schema/beta/schema.json` (a container of named `$defs`) at build time if drift becomes a
  problem — that is the upgrade path, not the first version.
- **Webhook needs the internet.** Most installs cannot be reached; the mode must degrade to
  poll/push per event type and the builder must say which one you actually got. A subscription
  that silently becomes poll is a latency surprise somebody will report as a bug.
- **Payloads are prompt injection with a protocol in front of it.** The wrapper, minimal
  payloads, and "verify with a tool before acting" are not optional polish; a signal that hands
  `event.data` straight to an agent is the vulnerability this whole plan is one door away from.
- **Two connections per MCP server** if the watcher does not share the pending-call pool: a
  stdio server is a process, and a second one per subscription is exactly the bug `mcp-check.ts`
  already fixed once. The watcher must go through the pool.
- **Cursor semantics differ per event type** (replay optional; webhook starts at the end and a
  cursor passed to subscribe is not replayed). A client that treats all three the same will
  deliver duplicates or skip a window. Per-mode tests, not shared ones.
- **A subscription outlives its signal's version.** Republish, pause, delete: the reconcile has
  to cancel and cancel **fast**, or a deleted signal's server keeps being polled.

## Open questions (not blocking phase 1)

1. Should an `mcp_event` trigger be offered on the **signal** level rather than the trigger
   level — one subscription per signal, several triggers routing on it? The current answer is
   no (the trigger is where `when`/`subject` already live), but a signal watching five event
   types from one server is five rows either way.
2. Does a `dry_run` signal's subscription poll for real? (It must not *act*; the runtime already
   keeps its events to dry runs. Polling is a read, so yes — but the operator should see it.)
3. Retention: how long does an unconsumed `mcp_subscriptions` row live after its last trigger
   is unpublished? A cascade on the server row exists; a cascade on "the signal version that
   named it" does not.
