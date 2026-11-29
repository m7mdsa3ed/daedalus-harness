# Plan: a harness-owned thread store, so any agent can continue another's work

Status: **planned**, nothing built.

## The problem

A thread is a (profile, agent) pair, and the conversation lives in the *agent's* store:
`session/load` asks the runtime to restore an id it minted. So an agent move is a cold start
in practice. `applyConfig` (`server/src/sessions.ts:2663`) respawns through `restartWith`, which
sets `session.agentId` (`server/src/sessions.ts:3502`) and then asks the new runtime to load the
*old* runtime's `acpSessionId`, an id that runtime has never seen. The journal stays on screen
but the model has no memory of it.

The journal cannot be the portable copy:

- It is ACP-shaped (what a reader draws), not model-shaped (what a provider is sent). Under the
  AIR dialect Claude's full `toolResponse` and the Edit/Write text in `rawInput` are gone; the
  diff content block is all that is left.
- It is a cache. `pruneJournals` drops it after 30 days, a rewind truncates it, compaction
  rewrites it, and "the journal is a cache for reading, never a source for resuming" is a rule.

So the harness gets a store of its own: one model-facing transcript per thread, independent
of runtime, and a translator that turns it into history for whichever agent continues.

## Decisions (settled)

| Question | Answer |
|---|---|
| Where a handoff lands | **Both**: switch the agent in place on the same thread, and **Continue in…** to a linked fork. Same engine, two doors. |
| How much context goes over | **The full transcript**, word for word, summarised only where it overflows the target's context window. |
| Store | **A new canonical table**, written beside the journal and never pruned with it. |
| Vendor stores | **ACP doors only.** Never write `~/.claude/projects` or `~/.codex/sessions`. "Listing is `session/list`, never a runtime's files" extends to writing. |
| Switching back to an agent that already has a segment | **Resume plus the delta**: `session/resume` (or `load`) its own session id, then pass only what happened since it left. |
| What a fork shows | **A header link** ("Continued from …", folded), never a copy of the source journal. |
| Overflow summary model | The existing **`small`** helper role (`server/src/model-roles.ts:123`, "titles, summaries, compaction"). If it is unassigned, the session model is used, as `helperModels` already does. |
| Threads that predate the store | **Backfill from the journal** on first handoff. Lossy and limited by retention, and it says so. |

## Shape

### 1. Store: `thread_messages` and `thread_segments`

Both in `server/src/db/schema.ts`, cascading on `sessions.id`, then `pnpm db:push` (only adds
tables; take a backup first anyway, since push takes none).

- **`thread_segments`**: one row per stretch of a thread on one agent. Columns: `session_id`,
  `ordinal`, `agent_id`, `profile_id`, `model`, `acp_session_id` (that runtime's own id, so
  switching back can resume it), `from_seq` (the journal seq where the stretch began, for the
  divider), `last_message_ordinal` (how far into `thread_messages` this runtime has seen, which
  is what makes the delta), `started_at`, `ended_at`.
- **`thread_messages`**: the model's view, one row per message. Columns: `session_id`, `ordinal`,
  `segment` (which segment produced it), `turn_id`, `role`
  (`user` | `assistant` | `tool`), `parts` (jsonb: `text`, `reasoning`, `tool_call {id, name,
  kind, input}`, `tool_result {id, output, status}`, `attachment {ref}`), `source`
  (`recorded` | `backfill` | `summary`), `at`.

`sessions.acp_session_id` stays the live segment's id. The segment table is where the
other runtimes' ids are kept. Both tables go in `server/src/backup.ts` beside
`sessionEvents`. Neither is touched by `pruneJournals`, and the trash purge removes them with
the row.

### 2. Recorder: a closed turn read once, after it ends

`server/src/handoff/recorder.ts`. On `turn_ended`, after `compactTurn` has rewritten the
turn's runs as the events they draw (`server/src/session-journal.ts`), read that turn's
compacted rows and map them to messages: `user_message_chunk` becomes user, the agent's
message and thought become assistant `text` and `reasoning`, and each `tool_call` merged
with its `tool_call_update` deltas (with `_meta` merged recursively, as the client does)
becomes a `tool_call` part plus a `tool_result` part. Diff blocks are the content of an
edit; terminal output comes from `terminal_output_delta`.

The live path still never interprets a `session/update`. The recorder reads a turn the
journal has already closed, once, off the emit path. AGENT.md gains a rule stating exactly
that limit.

The recorder knows nothing about any vendor. It reads ACP `kind`, `content`,
`rawInput`/`rawOutput`, and the leaf name through `lib/tools/naming.ts`-equivalent server
helpers. A field a runtime does not send is left out, never guessed.

A rewind truncates `thread_messages` to the turn it rewinds to, in the same transaction as
the journal truncation.

**Backfill** (`recorder.backfill(sessionId)`): if a handoff hits a thread with no recorded
messages, the recorder runs over every closed turn still in the journal and marks those
rows `source: "backfill"`. If the journal has already been pruned, the oldest segment gets a
`summary` row saying the earlier history is gone and the move is still allowed. The
handoff toast says "partial history" in that case.

### 3. Translator: rendering for the target

`server/src/handoff/render.ts`:
`render({ messages, since, target: AgentDef, model: ModelDef, budget })`.

- Another runtime's tool calls are rendered as **text**, never as callable calls in the
  target's history: tool names and input shapes differ between runtimes, and a provider
  rejects a call to a tool it was not offered. For example:
  `[Claude Code ran Edit on src/a.ts] <diff>` or `[Codex ran shell: pnpm test] exit 1 <tail>`.
- Long tool outputs are truncated per result with head and tail kept, so one huge `cat`
  cannot crowd out the conversation.
- **Budget**: `ModelDef.contextWindow` of the target model minus a reserve for the reply and
  its own system prompt. If the history does not fit, recent turns stay word for word and the
  oldest are folded into one summary written by the `small` role. The summary is cached as a
  `source: "summary"` row covering a range of ordinals, so a second handoff does not pay for it
  again.
- **Delta**: on a switch back, `since` is the segment's `last_message_ordinal`, and the render
  is the turns since then, introduced as "while you were away, <agent> did …".

### 4. Doors: a column on the agent row

`AgentDef.historyVia` in `server/src/registry.ts`, seeded per runtime and never compared
against an id:

- **`daedalus-seed`** (our runtime): `_meta.daedalus.history` on `session/new`
  (`agent/src/app.ts:346`). The agent writes the messages through `appendMessages`
  (`agent/src/persistence.ts:322`) before the first prompt, so they sit in its model history as
  its own past turns, already in OpenAI-compatible shape. The translator emits a `ModelMessage[]`
  for this door instead of prose; other runtimes' tool calls are still text.
- **`prompt-resource`** (Claude Code, Codex, OpenCode): the rendered transcript goes on the
  first prompt after a switch as an embedded `resource` block (`handoff://<thread>/<segment>`),
  with one short line of user-visible text in front of it. It is never pasted into the user's
  own message, and the persona and rules doors are not involved.
- **`null`**: no handoff. The picker offers that agent as a fresh start only, and says so.

The bridge sends the payload; `acp-bridge.ts` names no vendor.

### 5. Switching in place

The agent-move branch of `applyConfig` and `restartWith` changes as follows:

1. Close the current segment (`ended_at`, `last_message_ordinal`).
2. If the target already has a segment on this thread, respawn on **its** `acp_session_id`
   (resume if offered, else load), set `since` = its `last_message_ordinal`, and the delta
   goes through the door. Otherwise run `session/new` (never a load of another runtime's id),
   and the full render goes through the door.
3. Open a new segment. The journal is **kept** (`restart.kept`) because it is still the
   thread's transcript. `noteConfig` writes the "Switched to X" row, and the client draws
   segment dividers from `thread_segments.from_seq`.
4. `session.handoffPending` carries the render to the next prompt for `prompt-resource`, the
   same pattern `personaPending` uses. For `daedalus-seed` it travels on `session/new` itself.

An agent move during a running turn is refused with a message ("stop the turn first"). It is
never staged, which matches today's rule that an agent change is never staged.

### 6. Continue in… (fork)

`POST /api/sessions/:id/handoff { agentId, profileId, model?, turnId? }` mints a thread with
`forkedFromSessionId`/`forkedFromTurnId` (`server/src/db/schema.ts:1207`), copies
`thread_messages` up to `turnId` (or the latest turn) into the new thread's store, and opens
segment 0 on the target. The new thread's journal starts empty. The client draws a folded
"Continued from <title>" header that links to the source, the way an aside's header does
(`aside-window.tsx`). The source journal is never copied.

Doors: an item in the turn menu ("Continue from here in…"), the thread menu, and ⌘K.

### 7. Client

- `threadHandoff` in `FEATURES` (`server/src/compat.ts:34`), read with `useFeature`.
- Picking an agent on a started thread stops being "restarts empty" and becomes a handoff,
  with the estimated token cost on the row ("~42k tokens, cold cache").
- Segment dividers in the transcript; the fork header; a "partial history" note on a backfilled
  handoff.

## Steps

1. Schema: both tables, `backup.ts`, purge and rewind truncation. Test: `test:backup`, plus a
   new `test:handoff-store`.
2. Recorder at `turn_ended`, plus backfill. Tests use fixture journals from Claude Code, Codex
   and Daedalus (AIR-shaped and legacy-shaped), because old journals keep old shapes.
3. Translator: text rendering, truncation, budget, `small` summary with cache, delta. Unit tests
   per door.
4. `historyVia` column, a registry seed with a backfill that leaves user fields alone, and
   sending through the bridge.
5. Our runtime takes `_meta.daedalus.history` on `session/new` (`test:persistence`,
   `test:handshake`).
6. Agent-move branch: segments, fresh or resume, delta, `handoffPending`, refusal mid-turn.
7. Fork route plus menus.
8. Client: feature gate, dividers, header, cost estimate.
9. Docs (`docs/protocol.md` "Handoff", AGENT.md rule) and the CHANGELOG line.

## Risks

- **Fidelity is capped by what ACP carries.** Raw tool output under AIR, hidden or encrypted
  reasoning, and images the runtime never echoed back are not in the store. Our own runtime
  could later send its exact `msg` records alongside, as an upgrade to this, not a dependency.
- **Cost.** A full transcript into a new runtime is a cold cache. The estimate on the picker
  row is the mitigation, along with the summary fold once the history exceeds the budget.
- **Rule tension.** The server now reads updates. That is contained to a closed turn, read once,
  off the emit path, and written down as a rule so it does not spread.
- **Drift between the two copies.** A rewind, a `historyLost`, or a journal compaction must not
  leave the store disagreeing with the transcript. Rewind truncates both in one transaction;
  compaction is never a reason to rewrite the store.
- **Backfill is lossy** (pruned journals, AIR-stripped outputs), and the UI says so.
- **Growth.** The store lives as long as the thread does. The trash purge is its only removal.

## Open, for later

- Whether `prompt-resource` should prefer a runtime's own `systemPrompt` door where it is
  advertised, for runtimes that weigh a resource on a prompt less than a system prompt.
- Handoff for workflow steps and subagents (out of scope: one level, and their callers already
  pass a brief).
