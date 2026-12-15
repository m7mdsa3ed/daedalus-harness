# Subagents and workflows: load a worker's transcript when its row is opened (plan)

Status: **plan, nothing built**. Measured 2026-12-15 on this install's largest thread,
`ad759acb-9293-4136-b1ba-fc73fda1f34d`, against its post-compaction replay (41.7 MB raw,
30,359 events, 6,134 transcript items, 24 child sessions).

## Why

A thread's replay carries every child's whole transcript. On that thread:

| Slice | Events | Bytes |
|---|---|---|
| The thread's own events (`sessionId` absent) | 2,924 | 4.2 MB |
| Child events (`sessionId` present, 24 sessions) | 27,435 | **37.5 MB** |
| Folding own events only | — | 15 ms |
| Folding all events | — | 177 ms |

So **90% of the replay's bytes and 90% of its fold are subagents and workflow steps**, and
the row that draws one of them is a single line until the reader opens it. The same thread
is the worst case measured anywhere on the install; the ratio holds on smaller threads with
a workflow run in them (a run's steps are `subagent-group` rows like any other).

Nothing here is about the transcript's own history. Turns, the thread's prose and the
thread's direct tool calls stay exactly as the replay sends them today.

## The rule

> **A child's transcript is a thing read by opening its row, not part of the thread's
> replay.** The replay carries what the row draws folded; opening the row reads the child's
> own journal once, the way opening a native workflow step already reads its file.

This is the pattern `lib/agent-transcripts.ts` already uses for a Claude Code dynamic
workflow's agents: "fetched only when a step is opened — a run of thirty agents is thirty
files, and a reader opens one."

## What the replay carries instead

Every child session is already a real `sessions` row with its own `session_events`
(`parent_session_id`, `child_kind` = `"subagent" | "workflow" | "ask"`, `child_run_id`,
`child_run_name`; measured: `bfc18568` has 1,571 rows / 2.81 MB in its own journal, and the
parent holds 1,565 near-identical mirrored rows). The replay already carries its
`subagent_spawned`, `subagent_state_update` and `_daedalus/subagent_usage` updates, and the
`subagent` item they fold into carries `sessionId`, `state`, `name`, `task`, `usage`,
`workflow` (with `runId`, `name`, `step`, `plan`), `model`, `role`, `cwd`, `ask`,
`capabilities`, `startedAt` / `runningSince` / `durationMs`.

What the folded row draws *besides* those fields:

- **The step summary** — "read 4 files, ran 2 shell commands" — from `summarise()` over the
  child's tool calls (`components/thread-items/summaries.tsx`). `summarise` groups by
  `callKeyOf`, which is `extractMcpCall` (reads `title`, `meta.is_mcp_tool_call`,
  `rawInput.server` / `tool` / `arguments`, `rawOutput.result` / `error`), `webInput`
  (reads `title`, `meta`, `toolKind`, `rawInput.query` / `url` / `action`, or Codex's
  `{server, tool, arguments}` nesting) and `toolKindOf` (reads `toolKind`, `name`,
  `title`). So the seed needs the **classification inputs**, not `rawInput` whole.
- **What it is doing now** while running (`currentActivity`) — the newest open call's
  heading, which is the title and kind again.
- **The report** on a runtime that has no child transcript of its own (Claude Code's
  native subagent, Codex): `SubagentItem.report` is already previewed in `_meta`.

Nothing on the folded line needs a call's `content` (measured 26.1 MB of child
`tool_call_update`), its full `rawOutput` (6.0 MB), its full `rawInput` (4.2 MB), nor any
`agent_thought_chunk` (5.9 MB), `agent_message_chunk`, `plan`, `_daedalus/model_call` or
`usage_update`.

So the **seed** for one child, sent as one event at the child's first `subagent_spawned`
seq (and re-sent under its ending `subagent_state_update`), is:

```ts
{
  ev: "update",
  update: { sessionUpdate: "_daedalus/subagent_seed" },
  // One per child session id. The folded row's fields, plus:
  child: {
    sessionId: string,
    /** What summarise()/currentActivity() classify on, projected server-side from the
     *  child's own journal: `{ id, title, name?, toolKind?, kind?(ACP toolKind raw),
     *  status, at, endedAt?, meta? }` plus a `probe` — the tiny part of rawInput that
     *  decides the class: `{ query?, url?, action? }` for a web call, `{ server, tool,
     *  arguments? }` for an MCP call, else absent. Never `content`, never full
     *  `rawOutput` (not read by summarise). Measured: ~192 B per call, so a 300-call
     *  step's seed is ~57 KB and this thread's 24 children total 0.70 MB. */
    calls: SeedCall[],
    /** The prose it has written so far, capped (~400 chars — the same preview the
     *  report field already carries) — a *preview*, not the transcript. */
    report?: string,
    /** Whether a transcript exists to be read on open. A runtime whose child
     *  works in a file or a CLI has none: its row opens to the report only. */
    hasTranscript: boolean,
  }
}
```

`SeedCall` is deliberately not a `ToolItem`: it is what the folded line reads, and the full
`ToolItem` (with `content`, `rawOutput`, `terminal`, `locations`) is what the fetched
transcript's own rows carry when the child is opened. The server computes the probe from
`payload->'update'->'rawInput'` in SQL (`jsonb_build_object` of those keys) — the same
way `turnTicks` refuses payloads in SQL rather than in V8. Measured by simulating this
projection over the thread's 24 children: 3,637 calls, **0.70 MB in total** (~192 B a call,
largest single seed 73 KB) against 37.5 MB withheld.

A `_daedalus/` name because it is the harness's own extension, not ACP. It is **absolute**
per child (never a delta) and **not journaled**: the server derives it from the child's
own journal at replay time. Deriving rather than storing is what keeps it out of
`session_events` and out of `compactTurn`'s way. On a live parent socket it is sent once
when the child is announced, and refreshed when its state update lands — the child's own
events keep streaming on the child's socket, so the parent's copy is a summary that
settles, not a mirror. Its size is the call identities: ~192 B per call, so this thread's
24 children together cost 0.70 MB against 37.5 MB withheld.

`attached` gains one field, `children: string[]` — the session ids whose events a replay
withheld. On an older server the field is absent, which reads as "nothing withheld": every
event is present, exactly today's contract.

The type joins the other harness extensions in `server/src/protocol.ts`
(`_daedalus/subagent_usage`, `_daedalus/shell`, `_daedalus/voice`) — a `SessionUpdate`
arm, folded by `applySessionUpdate`'s `case "_daedalus/subagent_seed"`. Because the server
derives it at replay time it never passes `rewriteInbound` (that is for frames arriving
from an agent), so it needs no entry in `readSdkSessionUpdateTags`.

## Server changes

1. **`SessionJournal.replayPages` / `coalescedPage`** take a `withholdChildren` flag (or a
   `only` filter for the read-back — see 3). Rows with `payload->>'sessionId' is not null`
   are skipped for the parent replay (they are 27,435 of 30,359 here, and the filter is
   written in SQL so they never reach V8). An index on the jsonb extraction is not needed:
   `session_events_seq` already finds the rows, and `EXPLAIN` on this thread reads 2,051
   buffers / 76 ms for the `sessionId is null` predicate including the discarded rows.
2. **A `_daedalus/subagent_seed` is emitted per child**, once per replay, by reading the
   child's own journal's `tool_call` / `tool_call_update` identities
   (`select distinct on (seq) …` of `title`, `name`, `kind` only — projected in SQL, never
   the content), and once more at the child's `subagent_state_update`. It replaces the
   dropped events in the parent's sequence: the child's call *rows* are not in the parent
   at all, only their identities in this seed.
3. **`GET /api/sessions/:id/subagents/:childId/replay`** returns the *existing* child
   journal replay for one child — the same `attached` / frames / `caught_up` document the
   thread already serves, through one parser, with no new encoding. Named after the
   existing `…/subagents/:childId/cancel`, and settled as a route of its own rather than a
   query parameter on the thread's replay because it is a different document (the child's
   log, never the parent's) and it is not subject to the parent's `cursor` semantics.
   Authorisation is the parent's existing bearer token plus the child's
   `parent_session_id` check. (The child already has its own replay and it takes 81 ms on
   this install; this route just serves it from the parent's URL so the client never opens
   a second thread.)
4. **Feature name** in `FEATURES` (`server/src/compat.ts`): `"replayWithheldChildren"`. A
   client asks for the withholding; a server without the feature sends everything, as now.
   Additive, no API bump.

## Client changes

**The store** (`lib/store/session-update.ts`): one new case. `_daedalus/subagent_seed`
appends a *second* kind of item — or better, an ordinary `subagent` item's `seed` field:
`SubagentItem.seed?: { calls: …; report?: string; hasTranscript: boolean }`. Subagent
upsert already merges fields onto an existing item; the seed is just another field merged
`?? existing`. A withheld child's `children` in `buildRows` therefore stays empty (nothing
but the head and the seed exists in `items`).

**`transcript-rows.ts` — no change to `buildRows`.** This is the requirement, so it is done
by *not* pretending a child's events are in `items`:

- `nestSubagents` claims an item under a head by `parentId`; a child whose events were
  withheld has no such items, so `byParent.get(childId)` is empty and the `subagent-group`
  is built with `children: []`. `subagentActive` reads `head.state` ("running" until the
  state update says otherwise) — unchanged. `subagentHasBody(group, stepThread)` needs ONE
  addition, so a withheld child with a transcript offers the disclosure:
  `|| Boolean(head.kind === "subagent" && head.seed?.hasTranscript)`. That is the only
  branch added to a row-building decision; nothing else in `buildRows` knows a child was
  withheld.
- The *folded* row's summary/prose/activity currently come from `collectTools(children)`
  and `currentActivity(group)`. Both become **`seedCalls(group)`**: a `SeedCall[]`
  projection of `head.seed.calls` if a seed exists, else `collectTools(children)` for a
  child whose events arrived (a live child, or an older server). `summarise` is unchanged:
  `SeedCall` carries the fields its three classifiers read (`title`, `name`, `kind`,
  `toolKind`, `meta`, and a small `rawInput` probe for the web/MCP cases), so
  `seedCalls` adapts a `SeedCall` to the `Pick<ToolItem, …>` `summarise` already accepts.
  The adapter is the only new function in the row layer.
- `useStepThread(group)` (the "Open thread" link) does **not** change. A workflow step and
  an ask are `sessions` rows and still get their link.
- The disclosure is the only difference: a child whose transcript has not been read yet
  still gets its row, its label, its state, its summary and its link from the head + seed,
  and its body renders the loading skeleton until the fetch answers.

**The read on open** (`components/thread-items/rows.tsx` — `SubagentBody`):

- `SubagentStep` already has `open` from `useStepOpen` and computes `hasBody`. When a
  `subagent-group` with `seed.hasTranscript` is opened (or its `subagentPeek` is "always"),
  it calls the same `loadAgentTranscript`-shaped loader — one new
  `lib/subagent-transcript.ts` (or an arm of `agent-transcripts.ts`), keyed
  `<serverId>|<childSessionId>`:
  - `loadSubagentTranscript(settings, parentId, childId)` → `GET` the route in 3, then
    `buildRows(events, false, active)` folds the child's **own** replay through the **same**
    `buildRows` — the events are ordinary `session/update`s with no `sessionId` on them
    (they were filtered out on the way out of the child's journal), so they become the top
    level of a *mini transcript*, exactly as `NativeStepTranscript` already builds rows from
    a native agent's events. The rail is `SubagentTranscript` — the same component a child
    with store children draws today.
  - One cache module, one in-flight map, `force` re-read while `active` — copied from
    `lib/agent-transcripts.ts` rather than shared (that one is keyed by file path, not a
    session id), and both stay in the same module family.
  - Failure: the row says "Couldn't read this agent's transcript on the server." and keeps
    the seed's summary line; it does not blank the row.
- The rail's rows are the child's rows in order, from the child's own journal — the same
  `SubagentTranscript` component a child with store children draws today. A running child
  whose transcript is read while the turn goes on keeps reading fresh (the same 6 s
  refresh `NativeStepTranscript` uses), since the child's own socket is not open.
- `SubagentStep`'s **live** `active` and finished state come from the head item (which is
  in the parent replay), not from the fetched transcript, so they stay right before the
  fetch answers.

**What keeps the row truthful before the read:** the seed. `summarise`, `currentActivity`,
`stepUsage`, the state, the label and the "Open thread" link are all computed from the
head + seed, which are in the parent replay. Opening adds detail only; nothing the folded
row says changes.

## What the replay becomes (measured projection)

| | Today | With children withheld |
|---|---|---|
| Replay bytes | 41.7 MB | 4.2 MB own + 0.70 MB seeds = **4.9 MB** (measured) |
| Gzipped | 6.1 MB | 0.82 MB own only (seeds not included in that figure) |
| Events to fold | 30,359 | ~2,924 + 24 seeds |
| Store items | 6,134 | ~762 |
| Fold | 177 ms | ~15 ms |
| Open one child | — | 2.8 MB / 81 ms server time on this install |

The first page now paints from the thread's own history alone; a reader who never opens a
worker never pays for one, and one who opens it pays once for that one.

## What this is not

- **Not turn paging.** Turns stay whole in the replay; the 15 turns of own history on this
  thread are 4.2 MB and 3,000 events, which is not what made opening slow. If that ever
  needs paging it is a separate change and can use `TurnTick.seq`.
- **Not deferring tool detail inside the thread.** The own thread's `tool_call_update`
  content (diffs, output) is still sent for its own calls — a smaller, separate deferral
  (measured at 64% of a replay before this change) and it would apply to the own: ~1.5 MB
  after the children are gone. Multiplied by nothing, because the child's tool content is
  never sent at all here.
- **Not a second parser.** The child's read is a replay document through the same
  `ThreadSocket.load` shape, and its rows go through the same `buildRows`/`RowView`.
- **Not journaled.** The seed is derived from the child journal on every read; nothing new
  is written to `session_events`, and `compactTurn` is untouched.

## Open questions to settle before building

1. **A runtime with no child session** (Claude Code's native `Task`, Codex's children):
   those children *are* mirrored into the parent journal with `sessionId` set in
   `_meta`/`parentToolUseId`, not as `sessions` rows — check which runtimes set
   `sessions.parent_session_id` on their children before deciding whether the withheld set
   is "every `sessionId`-bearing event" or "every session that has a `parent_session_id`".
   On this thread all 24 are `workflow` children and do have one. The safe rule for a
   chosen child with no session row is: withhold nothing for it and send its events as
   today — that is a per-child decision, not a global one.
2. **A child's own replay** is served by `ThreadSocket.load` which requires the session's
   own thread state; the read-back route should not mount a thread or open a socket — it is
   a journal read, one request, no `ThreadSocket` instance.
3. **`calls` cap.** ~192 B a call puts a 600-call step's seed at ~115 KB. Either cap it
   at, say, 200 calls and have the remainder counted but not listed ("N earlier calls"),
   or keep it whole — the folded sentence needs the counts, not the order. Measure the
   largest-call workflow step on the install before choosing.
4. **Search and copy** read `thread.items`. They will no longer see a child's text in the
   parent thread; the child's own search route and thread remain the place to search it,
   and the inspector's subagent row should say "read on open" like the native transcript.

## Verification

- `server/test/session-journal.test.ts`: a withheld child's rows are absent from the parent
  replay; one seed per child carries its call identities in seq order; `attached.children`
  lists exactly the withheld ids; a resume at a cursor inside a withheld child's range asks
  for the seed again and nothing else; the read-back route returns the child's own journal.
- `client/src/lib/batch-fold.check.mjs`-style check for the store: a seed merges onto a
  `subagent` item without dropping its fields; `buildRows` on the withheld replay yields one
  `subagent-group` with `children: []`, the right `active` and a `seedCalls` sentence equal
  to `summarise()` over the fetched transcript's tools.
- Browser measure on `ad759acb`: replay bytes, open time, longest task; then open one child
  and confirm the rail matches what the old replay drew for that child row for row.
