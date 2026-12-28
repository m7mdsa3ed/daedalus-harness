# ACP bridge, replay & sessions

_Extracted from CLAUDE.md; the rationale behind the rules summarised there._

## The server is the ACP client

- **The server is the ACP client; the browser is a subscriber.** One `AcpBridge` per agent
  process holds the SDK connection over the child's stdio (`ndJsonStream` on
  `Writable.toWeb(stdin)` / `Readable.toWeb(stdout)` — which takes exclusive ownership of
  stdout, so nothing else may attach a `data` listener). N browser sockets are peers of the
  SessionManager, not of the agent, which is why there is no id arbitration left: the server
  mints one ACP request and answers the one peer that asked. Commands carry a per-socket
  `id` and get exactly one `reply`; events fan out, minus the peer whose own action caused
  them. Five are journaled and replayed on attach — `update`, `session_config`,
  `config_notice`, `turn_started`, `turn_ended` — and the rest are live-only. A permission or elicitation is
  **not** journaled: it lives in `bridge.pending` for exactly as long as the agent is blocked
  on it, so a peer attaching mid-question is handed what is still open and an answered
  request simply is not there. First answer wins; a loser is told directly so its card still
  clears. `settleAll` answers everything when the process dies, because the agent's promise
  is held here now and nothing else would ever settle it.
  The one thing the server still does not interpret is a `session/update` payload — it
  forwards them whole.

- **The cross-thread inbox reads `bridge.pending` and nothing else.** `GET /api/pending`
  (`SessionManager.pendingAll`) lists every open permission and elicitation on every live,
  undeleted thread, oldest first (`askedAt`, stamped on the entry in `park`) — there is no
  journal to read it from, by design. `POST /api/sessions/:id/pending/:requestId
  {optionId}` answers a **permission** by one of the options the agent offered
  (`answerPending`), and it is `bridge.answer(requestId, response)` with no origin peer: the
  same first-answer-wins settle a socket's `answer_permission` takes, so every attached peer
  gets `request_answered` (none of them caused it) and a slower answer gets a 409. An
  elicitation is refused there — its fields are drawn in its thread.

## Opening a thread over HTTP

- **A thread is opened over HTTP, and no socket follows: one is opened by an outgoing
  message and by nothing else.** Opening a thread is a *read*, and it used to be paid for as a
  connection: a WebSocket handshake, an attach, and a paced stream of replay frames
  before the first line of the transcript could be drawn. `GET /api/sessions/:id/replay`
  (`SessionSocket.snapshot`, exposed as `SessionManager.snapshot`) answers the **same
  bracket as one document** — `{attached, frames, caughtUp}`, where the three fields are
  literally the socket's own `attached` / `replay` / `caught_up` events — and
  `ThreadSocket.load` folds it through the very same `handle` switch, so the rule above
  still holds: one replay, one parser, one set of callbacks, and a field added to
  `attached` reaches both transports at once. The body is a generator of pre-serialized
  frames spliced straight in, so a replay is still never parsed and re-emitted on the
  server and a long thread is never held whole there — the same budget `sendFrame` pays
  on the socket. What the read does *not* have is a peer: nothing is registered on the
  session and a turn journaled while the body streams is simply not in it. That is the
  design rather than a gap — `caughtUp.cursor` is the `to` the document was bounded at,
  and the socket `startThread` opens next **resumes from exactly there**, so the gap
  arrives as the delta it is, on the connection that can also carry what comes after it.
  And **no open of any kind attaches a socket** — the archived
  thread's rule generalized: a peer that never sends is a connection held open for the
  duration of somebody's *reading*, on every thread the dock has mounted, against a server
  that counts peers to decide what to retire and whether to push. `ConnectOpts.revive`
  is what asks for one (a send, a revive, a reconnect the user pressed) and a view-open
  never sets it, so `ThreadConnection.start(cursor, live)` stops at the document and
  `reduceConn` lands on the new `{kind:"read"}` phase — read, up to date, deliberately
  unattached, which `composerLock` and `bannerFor` both treat as ordinary, since sending
  is what connects. `ready()` is the one door: `read`, `archived`, `idle` and `failed` all
  reach a live socket through it, so the refusal a send used to hit is a step the client
  takes instead. The door does not trust the row it was handed: `start` returns the server's
  own `archived`, and a `revive` open that comes back archived **spawns** rather than stopping
  at the document — the row is a list read a moment ago and is not the authority on whether a
  process is behind the thread, so a thread that was retired (or whose agent died) between
  that read and the archive read used to be left with no process and nothing coming, and every
  send answered "stuck reading from the archive with no agent running". One retry, and a
  second archive answer is a real error rather than a circle. Automatic rungs are unaffected:
  they ask with `revive: false`, so nothing respawns behind the reader's back. Two exceptions,
  both the server's to state rather than the client's to guess. A read whose `caught_up` says `promptActive` **does** attach: a running turn's
  answer arrives on a socket or nowhere, and a permission the agent is blocked on rides
  the same wire. And a command that is not a prompt — a queue edit, a mode change, a
  config pick — opens one lazily inside `ThreadSocket.request` (`ensureSocket`), which is
  the archived thread's old queue path, now the general one; it still refuses to reopen a
  socket that *died*, because that is a failure to report rather than a peer nobody asked
  for. **A dropped socket is answered by the ladder, and never by a
  respawn.** The close code is what splits it (`isRecoverableClose`, beside `failureFor`
  in `lib/thread/phase.ts`): 4000, 4001, 4002 and 4004 say something about the *thread* —
  it is gone, its process exited, another device took it — and those are still said once,
  with the server's own reason and a Revive/Reconnect button. Anything else (no code at
  all, a bare 1006, the client's own watchdog code 4100) says only that the path died,
  which is a server restart or a network blink, and both come back — so `onStatus` books
  the ladder, and when the five rungs are spent the thread *parks*, which the health poll
  and the `online` listener un-park the moment the server answers. **1001 is the exception
  that is announced**: the server closes with 1001 and says it is restarting (over a durable
  sandbox, that its agents keep running), so the ladder gets twelve rungs (~70 s,
  `RECONNECT_MAX_ATTEMPTS_RESTARTING`, sticky for that outage) and the banner says
  "The server is restarting" without counting — parking at ~16 s drew an error over a thread
  that was about to be fine. Over a durable sandbox the server also skips its fixed 2 s
  shutdown drain (`DURABLE_SETTLE_MS`), which exists only for direct children's SIGKILL
  escalation, and `attach`/`snapshot` wait for a thread held for boot adoption
  (`whenAdopted`, 20 s) so an early reconnect is handed the live thread. What an automatic rung
  does NOT do is put a process back: it opens with `revive: false`, so a live agent gets
  its socket and an idle-retired one is read from its journal and left `read`, sendable,
  with the revive still the user's to ask for. (A retired thread with no journal to read
  is the one rung that stops: there is nothing to reattach to, so it reports the failure
  with a Revive button rather than climbing.) A rung that succeeds clears the ladder even
  when no socket came up, since the `read` outcome never raises `connected`. `revive()` —
  the button, and `ready`'s `parked`/`reconnecting` cases — is unchanged: it clears the
  counters and asks for the process. Editing a queue parked on a socketless thread
  goes through a socket `ensureSocket` opens lazily at that moment. `openNow`'s short-circuit reads
  `isArchived` **and the `read` phase** beside `connected`, so navigating back to the
  route — or a row flipping to `exited` under it — does not re-fetch a transcript the
  store already holds. A failed read
  falls through to the socket rather than failing the open (an older server has no route),
  and the resume point is `max(asked, journalCursors)` — monotonic, so a read that failed
  *part way* continues after what it managed to fold rather than folding it twice.

## Live and replay are one code path

- **Live and replay are one code path.** `attached` and `caught_up` bracket the replay, and
  everything between them is the same event the live socket sends, so the client has no
  second parser. The bracket is
  load-bearing: without it a reload re-fires a desktop — and, with nobody watching, a push —
  notification for every turn in the thread. `session_config` carries **absolute** state,
  which is what makes it safe to journal and broadcast at once; never make it a delta.
  **Where the replay starts has two sources and only one meaning per attach**, which is
  why `attached` states it rather than leaving it to be inferred from `from > 0`: a fresh
  attach starts at 0 and sends the **whole journal**, or at the start of its newest part for a
  client that asked for no more ("Part of a thread", below); a *resume* starts at this device's own
  cursor (`journalCursors` / `resumeCursor` in `actions.ts`, so a dropped socket costs a delta
  and not the thread) — **which has to move with every journaled event, not be written once
  at `caught_up`**, the bug being that a cursor frozen at attach time described a transcript
  an hour out of date, so the resume asked for a delta the device already had and the whole
  hour was folded onto the end of itself a second time (`ThreadSocket.cursor`, raised in
  `handle`). A resume whose cursor lands inside a compacted run is answered from 0, which is
  the case `resumed` exists to say. `attached` also carries `turns`, the journal's
  whole turn list (one `turn_started` + excerpt per turn, oldest first —
  `SessionJournal.turnTicks`), which the turn rail draws its ticks from; omitted on a resume,
  where the client already holds the thread.
  The replay travels in **bulk** — one `replay` frame per `REPLAY_CHUNK_SIZE` events *or*
  `REPLAY_CHUNK_BYTES`, whichever runs out first — because the browser woke, parsed and
  re-rendered once per frame, and that, not the range scan, was what made a long thread
  visibly rebuild itself. The byte budget is the half that matters for a thread full of
  terminal output or large diffs, where 500 events is a multi-megabyte frame held whole on
  both ends. **A run of streamed chunks is replayed as the one event it draws**
  (`SessionJournal.coalescedPage`), which is where most of a long thread went: a model
  streams its reasoning a few characters at a time and every delta is a journaled event, so
  one turn on this install's largest thread is 81,686 `agent_thought_chunk`s holding 0.33MB
  of text inside 15.1MB of envelope — an average of 4.1 characters each — and the client
  folds every one of them straight back into the single item they came from (`appendText`).
  Merged, that replay is 545 events and 1.35MB in place of 82,978 and 17.9MB, and
  the transcript is identical. **An open turn's merge is a read, never a write.** A journal
  that merged on the way in would have to answer a socket resuming *inside* a live run, where
  a merged row is one row for many seqs, and every way of answering that either loses the
  run's tail or repeats its head. Computed per request from rows nothing has touched, a resume
  simply merges what it asked for and the run is cut exactly where the cursor is. **A closed
  turn is compacted in place** (`SessionJournal.compactTurn`, scheduled at `turn_ended`, off
  with `DAEDALUS_JOURNAL_COMPACT=0`): each run becomes the event this read would have sent,
  at the same last seq and with the same `endAt`, plus a journal-only `compactedFrom` that
  the replay strips. It runs in one transaction with the search index, which goes from one row
  per chunk to one per run. Seq then has gaps, so `replayPages` steps by seq and bounds `to`
  in SQL. The one resume it cannot answer, a cursor inside a compacted run, is detected
  (`cutsCompactedRun`) and answered as a fresh window. A replay holds `holdRead` from that
  decision to its last frame, and a compaction that finds a reader backs off rather than
  waiting. Postgres decides the boundaries — `lag` over a signature that is the whole event
  minus what the journal itself added to it (its `seq`, and the `at` stamp `append` writes on
  every row) and minus the text, so a runtime that starts sending a new key on a chunk breaks
  the run instead of being merged away. **The clock is on that list for the same reason the seq
  is.** Left in the signature, `at` made every chunk its own run — two chunks of one run differ
  in it whenever they land in different milliseconds, which is all of them — so a streamed run
  stopped merging into the one event it draws. The merged event stands at the **last** seq of
  its run, because the client advances to `seq + 1` and everything up to there is now in it,
  and it carries an **`endAt`**: where the run stopped being written. That is the half the
  client cannot see for itself — it holds one event per run, and an event's own `at` is when the
  run *began* — so `at` beside `endAt` is a step's measured length, and it replays: a reloaded
  thought says "Thought for 12s" instead of having no end to subtract its start from. A run of
  one row is left exactly as the log wrote it: nothing merged it, so there is no second end to
  state and a replay stays the log.
  So the replay progress bar reads the last event's seq rather than adding up frame lengths. What is *not* merged still
  comes off the payload column **as text** and goes straight on the socket: it is already the
  JSON the browser needs, so parsing it to re-serialize it once per peer is work with no
  reader — the `::text` cast sits inside the `case` that selects it, so a replay pays it for
  the few hundred rows it sends rather than for every row it reads. And the scan is
  paged, so a replay costs a page of
  memory rather than the whole transcript, in **bytes as well as rows**: the DB page is
  sized from the last one's average event, since five hundred rows of terminal output is
  25MB fetched to emit five frames of five, which is the peak the paging exists to bound.
  **The frames are also paced against the socket** (`SessionSocket.sendFrame` awaits each
  write): pushing the whole replay at a slow peer held it in this process's memory until it
  drained, and running the loop to completion meant one attach to a heavy thread got every
  tick before any other thread's turn did. Pacing it means it **yields**, which is a second
  rule and not a detail — a turn can now be journaled between two frames. So the replay is
  bounded at the `to` that `attached` names, everything past that reaches the peer as the
  live event it is, and a peer mid-replay holds its fan-out in `Peer.pending` until
  `caught_up` has gone out. Without the bound the trailing page and the buffer would each
  send that turn; without the buffer it would arrive before the history it follows. The
  attach bracket itself (`attached`, `caught_up`, replies) writes past the buffer, or the
  line that opens the replay would be held until the replay had ended. `session_events`
  carries a **partial index on the turn boundaries** (`session_events_turns`, `where kind =
  'turn_started'`) because every structural read is the same question — where do this
  session's turns begin — and one attach asks it four times: on the busiest thread in a real
  install (97k events) that is 16ms a call against a covering-index lookup's 0.01ms, and the
  scan was reading the terminal output and diffs it was skipping past. The socket is
  compressed above 8KB (`perMessageDeflate`, `threshold`), which is the frames and not the
  streamed `update`s: a frame is self-similar JSON that deflates five to ten times over, so
  this buys window back rather than trimming it, while a few hundred bytes of streamed text
  arriving thousands of times a turn would pay more for zlib than it saves. **The HTTP
  document is compressed too** (`hono/compress`, on `/replay` and
  nowhere else): the read moved off the socket and left the socket's compression behind, on
  the most compressible bytes this server sends — 1.35MB of frames go out as 302KB, and on a
  phone that is the whole of the wait. Scoped to that one because everything else under
  `/api` is a small JSON object, and because a codec must not sit between a line and the
  reader on the streaming routes.
  It is a container, not a sixth journaled kind: `attached`/`caught_up` still bracket it and
  `thread-socket.ts` unrolls it back through the same switch, so there is still one parser.
  It is **opt-in** (`?batch=1`, which `wsUrl` sets): a client that predates the shape would
  drop the frame, and with it the `caught_up` inside, leaving a thread that never finishes
  connecting rather than one that merely renders slowly. The client folds it to match: the
  bracket also opens and closes a **buffer** in `makeCallbacks`, so the history commits in
  `batch` actions — **one per frame** — rather than one render per event of a transcript
  nobody has looked at yet. It used to be one commit for the whole replay, which overshot in
  the other direction: the screen stayed empty for the *entire* wait, so a long thread said
  nothing until it could say everything. A frame is the server's own cut and a handful of
  them carry a window, so committing per frame paints the transcript progressively and still
  costs an order of magnitude fewer renders than an event at a time — `commit` keeps
  buffering where `flush` closes the buffer, and the array is replaced rather than emptied,
  since the actions in it have just been handed to the reducer. Each frame also raises
  `onReplayProgress`, counted against the `to` that `attached` now states — where the replay
  *ends*, which is a real bound on it and not just a reading of the log, so the count cannot
  be outrun by a turn streaming while the client connects — which is what
  turns the wait into a quantity: `ThreadState.replay` drives a bar in `ThreadStatus` instead
  of a line apologising for a length it had no evidence for. Before `attached` the client
  knows nothing about the thread's *size* (the wait is the network, the socket, or a server
  busy with another thread's turn), so that case says so instead, and a replay the server
  never sized — or one too short to be felt — draws no bar at all, on the service worker's
  rule: a spinner is how "not known yet" is said, and a bar against no total is a lie that
  jumps. Which is why everything thread-scoped in there goes through `send`, never
  `dispatch` (a direct dispatch jumps the queue and lands ahead of the `thread-reset` still
  sitting in the buffer — `recordError` takes the sink as an argument for exactly that
  reason), and why a socket that dies mid-replay flushes too: `caught_up` is the ordinary
  exit from the replay, not the only one. It also means a callback cannot read the state its
  own replay is building — `session_config` leaves `configOptions` out to mean *unchanged*
  and the **reducer** resolves it, because the value the callback would have read has not
  been committed yet.

- **Current state is handed over on `caught_up`, never inferred from the replay.** The queue,
  the hold and a staged config change ride there because they are not journaled at all. The
  **context reading** rides there for a harder reason: it *is* journaled — every
  `usage_update` the agent sends is an ordinary `update` event — and folding those was still
  wrong, because a resume's delta can contain no `usage_update` at all and the reading is a
  fact about now — the ring drew "—" for a thread the agent had just said was 80% full. So
  the newest reading is kept on the
  session and written to its row (`sessions.context`, set in `SessionManager.emit` at the one
  place every event passes, persisted by the turn-boundary `persist` that already writes
  `last_activity_at`), and `caught_up` states it after the replay, where it is the last word.
  A subagent's reading is its own step's and never the thread's — the same line the reducer
  draws.

- **A replay that *replaces* a transcript commits once, not per frame** (`ConnectOpts.seamless`).
  The frame-by-frame paint above is right for an open, where there is nothing on screen and
  the alternative is a blank pane; it is wrong for a restart, where what is on screen is a
  correct rendering of this very conversation and the reader would be watching it be cleared
  and redrawn to end up where it started. So the restart path holds the whole rebuild —
  `thread-reset` included, since that is buffered too — and lands it in one commit at
  `caught_up`. The progress still reports, because the *wait* is real even when the change
  is not.
- **A restart is announced, and `kept` says whether it costs the reader anything.** The
  respawn's problem is that `session/load` re-narrates the whole conversation as ordinary
  updates, duplicating what is already journaled. There are two ways to answer that, and
  `restart.kept` is which one was taken.

  `kept: false` is the old bargain and still the fallback: the log is **cleared** and the
  load refills it, so every one of those re-narrated events is fanned out to the sockets
  that are still attached, where they are not news but the transcript already on screen said
  again. `ThreadConnection.restarting` gates `send`/`sendStream` for exactly that window and
  `"ready"` rebuilds from 0, every cursor into the replaced log naming nothing. Before this
  event existed only the device that had asked for the change knew to do any of that, and
  every other one appended the conversation to itself.

  `kept: true` — the ordinary case for a setting change on a live thread — **keeps the log
  and drops the narration instead**. The bridge already knows which updates are narration
  (`historyReplay`, set around the whole `session/load`), so `Session.quietLoad` is read at
  `SessionManager.emit`, the one chokepoint both the journal append and the fan-out pass
  through, and they are dropped where they are produced. Nothing is appended, no seq moves,
  every cursor stays valid, and the socket that was open across the respawn simply carries
  on: the client sets `restarting = false`, does no rebuild, and returns the phase straight
  to `live`. That is what makes a persona or agent change stop reloading the transcript —
  and it is also what stops the clear taking the journaled `turn_started`/`turn_ended` rows
  with it, which `rewindPoint`, the turn rail's ticks and every window are read from and
  which the load never restates. (Before this, changing a persona silently disabled rewind
  on that thread and emptied its turn list.)

  Kept only where the log really is holding this conversation, and the check is
  `restartWith`'s: a live process (so `pruneJournals`, which only touches threads with none,
  has not dropped the archive), a non-empty log, and no second respawn queued behind this
  one. A rewind keeps too, after cutting the log at its turn (`truncateFrom`): a clear and
  refill restated only the agent's store and lost every row the harness wrote itself.
  Stated on `"started"` as well as `"ready"`, because the client's deafness starts there and
  a peer that goes deaf on the kept path drops the new process's `spawn_config` and
  `session_config` with no reattach coming to state them again. And taken back by
  `historyLost` moving across the respawn: a load that came back **without** the
  conversation makes the journal a record of something the process does not hold, so that
  one answers `kept: false` and the rebuild it forces is how the news reaches a peer at all
  (`historyLost` is stated on `attached`).

  **A kept restart still has to be on the open chain, and that is the one thing it left
  behind.** `kept: false` ends in `openFromStore`, which *is* a chain link, so everything
  waiting on `ThreadConnection.settled()` waits correctly. `kept: true` opens nothing — that
  is its whole point — and `markReviving("config")` is raised from the socket callback
  instead, so the chain was idle underneath a phase saying a process was being replaced.
  `ready()`'s `default:` case handles an in-flight phase by awaiting `settled()` on the
  documented grounds that every such phase is raised inside `openNow`; with nothing on the
  chain that resolved in the same tick, the loop saw no progress and reported the thread as
  *stuck waiting for the agent to restart on the new settings*. It was masked only because
  `composerLock` refused to submit during `reviving` — which Retry, the palette and
  queue-send never went through, and which staging then removed on purpose. So the kept path
  takes a chain link of its own (`holdForRestart`, released at `ready`/`failed`/`destroy`,
  with a 60s floor so a socket dying mid-restart cannot wedge the chain forever). `ready()`
  needs no change; a send issued during a config restart waits it out and lands after it.


## Part of a thread

- **A thread is opened on its newest part, and the cut is inside a turn.** The threads that hurt
  are a handful of turns of fifteen thousand events each (87 MB of log, 0.4-0.7 s of folding, 4-9 s
  to open), so "the last turn" is everything. `window=1` on `/ws` and `GET …/replay` answers a
  fresh attach from `windowStart` (`session-window.ts`): the log is read newest first until there
  is enough (90 drawn things, 600 KB or 3,000 rows) **and** a clean seam, the start of a message,
  a prompt or a paragraph with nothing after it that is about something before it. The same
  threads open in about half a second on 1-2 MB.
- **What a page owes is carried, not waited for.** A child that worked for an hour under a silent
  agent has no clean seam. Past the upper budget the cut goes where the least is owed, and the
  page brings how each owed thing began (`standIns`: the call and what it was called since, the
  child's own course). `attached.window.head` is that plus what is said once and stays true: the
  settings, the commands, the plan, the message being answered. `usage`, `durationMs` and
  `toolDurationMs` are what the turns before it spent, so the thread's totals are the thread's.
- **`GET /api/sessions/:id/earlier?before=<from>` is the page before**, same frames, no bracket;
  `through=<seq>` makes it reach back to a turn somebody jumped to (0 is the start). It holds a
  read like a replay does.
- **What is unfinished at the end of the log is kept up, not looked for** (`WindowHead.note`):
  finding out reads the log once per thread per boot, over two partial indexes whose predicates
  are spelled in `schema.ts` exactly as the query spells them. Change one, change both.
- **This is not the window that was removed.** That one could only cut at a turn, widened by
  folding everything again, and put the scroll back by hand. Here a page is folded alone and
  joined (`lib/store/part.ts`, about 4 ms), and `pnpm test:part` holds the result to one fold of
  the whole log.

## Server events

**A thread nobody has open learns its status from `/events`, not from a refetched row.** A
thread's own `/ws` was the only thing that said it was running, so every other thread was read
off the `SessionMeta` row of `GET /api/sessions` — a snapshot refetched on bootstrap, focus and
mutations. A turn started from another device, a schedule, a signal or a workflow step read
idle in the sidebar until something happened to refresh the list, and everything else that had
to notice server-side change without a socket polled instead. `/events` is one socket per
device for the whole server, beside the per-thread ones (`server/src/server-events.ts`, wire
types `ServerEvent` / `ThreadStatus` / `InvalidateHint` at the end of `server/src/protocol.ts`,
feature `serverEvents` in `server/src/compat.ts`). Design and history: `docs/plans/server-events.md`.

- **It is a fourth path on the same `WebSocketServer`, with the same door.** The upgrade
  handler accepts `/events` beside `/ws`, `/terminal` and the browser socket
  (`server/src/index.ts:438`), checks the same `?token=` and runs the same `trackLiveness`
  heartbeat, because a half-open subscriber is the same zombie a half-open peer is. It is
  server-to-client but for one text frame: the client's liveness `ping`, answered `{ev:"pong"}`
  (a browser cannot see the frame-level heartbeat, so without it a path that died without a
  close would hold every poll stood down). Anything else is ignored, and it opens no thread.
- **A subscriber is never a peer.** It lives in `ServerEvents.subscribers` and never in
  `session.peers`. Peer count is load-bearing: a push notification goes out only while a
  thread has no peer (`watchers` in `bridge-host.ts`), so a dashboard counted as one would
  silence every push to the phone. The test pins it: a thread with only a subscriber attached
  reads `peerCount` 0 and its permission still pushes.
- **`hello` first, then absolute frames.** The first frame is one `ThreadStatus` per listed
  (not trashed) thread — the `caught_up` bargain: state is handed over whole, nothing is
  resumed, nothing has a cursor, and a reconnect is just another `hello`. After it,
  `thread_status { id, status }` **replaces** whatever the device held for that id (the
  `session_config` rule — never a delta) and `thread_gone { id }` drops it (trash, purge).
- **The status is the row's, read by one function.** `readThreadStatus`
  (`server/src/sessions.ts:4213`) is spread into `list()` and is what `threadStatus` /
  `threadStatuses` answer, so the row and the socket cannot drift. The field names are the
  row's own — `promptActive`, `backgroundActive`, `waiting`, `held`, `queued`, `exited`, and
  `lastActivityAt` already carrying the `createdAt` fallback — so a client lays a record
  straight over a `SessionMeta`. `exited` is true mid-respawn too (`!s.bridge`), because
  neither can take a prompt.
- **Everything else is a hint, never data.** `invalidate { hints }` names query families to
  re-ask: `sessions`, `pending`, `gitSummary`, and `workflowRun {sessionId,
  runId}`. The GET routes stay the owners of what they answer, so there is still one owner per
  slice, and a frame lost to a reconnect costs a late refresh, never a wrong one.
- **What marks a thread dirty is a short list, and the token stream is not on it.** The hook
  is `publishStatus`, called from `SessionManager.emit` after the fan-out and after the
  `quietLoad`/`loadBuffer` early returns (history moving through a load changes no status):
  `turn_started`, `turn_ended` (plus a `gitSummary` hint), `background`, `paused`, `restart`, `queue`,
  and `permission` / `elicitation` / `request_answered` (plus a `pending` hint — the
  child-to-parent forward re-enters `emit` for the parent, so the parent's row lights too).
  `update` hits no case. Lifecycle marks cover what is not an event: `setRunsActive`,
  `processGone` (collapse, retire, a failed spawn), the process's `exit`, a new bridge in
  `start`, and the bridge nulled during a respawn.
- **Hints are published from the manager's methods, not the routes**, so an MCP tool, a
  workflow child or a scheduled run publishes exactly what an HTTP caller does: `sessions` on
  create, import, fork, the first-prompt title, an agent's `session_title`, rename, pin, hide,
  mute, restore; trash and purge add `thread_gone`. `workflowRun` from inside
  `journalStore()` on every `createRun`, `append` and `setStatus` (`workflows/engine.ts:192`),
  which caches each run's parent until its status is terminal.
- **One reading per tick, said on change only.** Dirty ids, gone ids and hints collect in
  sets and flush once per `setImmediate`, so a burst across a turn's boundary costs one read
  per thread. A reading is published only when it differs field by field from the last one
  *sent* (`sameStatus`); hints are deduplicated per tick (`workflowRun` by run). The flush reads
  the thread, never the event that marked it: a trash and a restore in one tick end as a
  status, not a `thread_gone`.
- **With nobody subscribed it costs nothing and remembers nothing.** Every mark returns early
  at zero subscribers, and the last subscriber leaving clears the readings — a stale one kept
  across the gap would suppress a real change for the next `hello`'s holder.
- **`perf_run` is the one frame sent to a single device** (`server/src/perf-tests.ts`, feature
  `perfTests`). A device that connects with `?perf=1&device=` may be asked to play fixed tests on
  sample data. It is only named the tests, never told what to do, and it answers over HTTP
  (`POST /api/perf/runs/:id/report`) when they end, so nothing is sent while frames are measured.
- **The client** (`deprecated/client/src/lib/server-events.ts`, one socket per connected server, opened
  only where that server's `/api/meta` names `serverEvents`) writes a `state.liveStatus[serverId][id]` slice —
  deliberately not a patch of `state.sessions`, so a slow `refreshSessions` reply cannot lay an
  older snapshot over a newer status — and status reads believe the thread's own live socket,
  then `liveStatus`, then the row. A dropped events socket falls back to the row and the focus
  refresh, which is what an older server gets too. See `docs/client.md`.

**Why a separate socket, and why the others stay separate.** Folding thread, terminal,
browser and events traffic into one multiplexed socket was considered and refused:

- **Head-of-line blocking.** A WebSocket is one TCP stream with no per-stream flow control
  (it is not HTTP/2). A replay page or a screencast frame would sit in
  front of a keystroke or a status frame; today each blocks only itself.
- **Backpressure is per socket.** The browser viewer paces frames by acks and the socket's own
  buffer; on a shared socket a slow canvas throttles every thread on the page.
- **Compression is per connection.** `perMessageDeflate` with an 8 KB threshold suits a
  thread's JSON; JPEG frames and terminal bytes gain nothing from it, and the settings cannot
  differ per message type inside one connection. (A `thread_status` or `invalidate` frame sits
  under the threshold and goes out uncompressed; only a large `hello` is deflated.)
- **Close codes, the ladder and the cursor are per thread.** 4000/4001/4002/4004, the
  reconnect ladder and the replay cursor all ride the browser's per-connection semantics; on
  one socket each becomes an in-band message with its own ladder, a rewrite of
  `thread-socket.ts` and the server's socket layer to get back what a connection gives free.
- **The saving is small.** An idle `ws` is a few KB and one ping per 30 s, the sockets that
  exist are bounded by what is mounted, and the six-connection HTTP/1.1 limit does not apply
  to WebSockets. `/events` is cheap for a different reason: it carries a few small absolute
  records and never bulk data, so it cannot be the stream something else waits behind. If
  socket count ever matters, the move is to let `/events` carry more of what is *not* mounted,
  never to fold mounted transcripts into it.

## ACP schema is the source

- ACP schema is the source for modes/config options/usage — render generically, don't
  hardcode per-agent knowledge in the client.

## The SDK seam

- **The ACP SDK is named in one file per half**: `server/src/acp.ts` and `deprecated/agent/src/acp.ts`
  are barrels over **`@agentclientprotocol/sdk/unstable`** (SDK 2.7.0, which speaks ACP v1 on
  the wire — `protocolVersion` 1 — with the v1.32 schema), and the client reaches the same
  vocabulary through the `@daedalus/acp` tsconfig path onto the server's. **The `/unstable`
  entry is forced, not preferred**: it is the one whose `ClientCapabilities` types
  `subagents`, `plan`, `elicitation`, `session`, `auth` and `_meta` (so the `CLIENT_CAPABILITIES`
  literal is written plain, no cast, and survives the SDK's own parser), whose
  `SessionUpdate` union carries `subagent_update`, and which exports the unstable requests
  the harness now makes — `session/resume`, `session/fork`, `session/archive`/`unarchive`,
  `auth/status`, `SystemPrompt`, `SessionInfo.archived`. Everything else imports `acp` from
  the barrel — type-only in ~40 files, at runtime in exactly five: `acp-bridge.ts`
  (`acp.client()`, `ndJsonStream`, `methods`, `RequestError`, `PROTOCOL_VERSION`),
  `probe.ts` and `session-list.ts` (`acp.client().connectWith`), `deprecated/agent/src/app.ts`
  (`acp.agent()`) and `deprecated/agent/src/index.ts` (`ndJsonStream`). **The server's barrel also
  reads the SDK's published schema as data** (`readSdkSessionUpdateTags`, over
  `@agentclientprotocol/sdk/schema/v1/schema.unstable.json`, resolved by `createRequire`
  there and nowhere else — the client imports the barrel type-only, so the `node:module`
  import is erased for the browser): the set of `sessionUpdate` tags the union carries, the
  one the reroute below is derived from. The version is **pinned exactly** in all three
  manifests, because the behaviour below is version-sensitive and the three installs are
  separate. `test:acp-units` asserts the runtime surface, the method-name table and the tag
  set (20 tags in 2.7.0, `subagent_update` and `prompt_suggestions_update` in, the draft pair and `_daedalus/*` out), so an
  SDK release that moves a symbol or a tag fails there rather than in a spawn.
- **A revive resumes when the journal is whole, and loads when it is not.** ACP
  `session/resume` (stable 2026-04) reattaches a session **without replaying it**, which is
  the whole cost a revive used to pay twice: the agent narrated the conversation and the
  server cleared its journal to make room for the narration. `respawnNow` now keeps the log
  and asks for a resume (`BridgeOptions.load.resume`) whenever `Session.journalClean` says
  the journal *is* the conversation: written live by a handshake that succeeded in this
  server run, not pruned since, and not left behind by a load that fell back to a fresh
  session (`historyLost`). It is false at boot — an unclean stop may have lost the tail —
  so the first revive after a restart still clears and loads, and that load is what makes it
  true again. An agent that does not advertise `sessionCapabilities.resume`, or refuses one,
  gets `session/load` with its narration dropped (`quietLoad`); only if that fails too does
  the thread start fresh. A rewind truncates the journal at its cut and then keeps it,
  and says `restart` with `kept: false` to every peer: the discarded turns are still on the
  other devices' screens. A thread whose log opens with a loaded conversation (a branch, an
  import) has something before its first turn, so rewinding that turn cuts at the load's last
  message instead of starting the agent over (`loadedBefore`).
  **The clear waits for the spawn to be proven**: the load's events are held in
  `Session.loadBuffer` and the journal is emptied and refilled only once `bridge.ready`
  resolves, so a revive that fails (agent missing, handshake timeout) leaves the archive
  whole and readable. Whatever can be checked before the old process is closed — agent,
  profile, install — is checked first, and a failure after it ends `exited`, never a
  half-live session with no bridge.
- **A process is the pool's; a session is the thread's** (`acp-connection.ts`). An
  `AcpConnection` owns the child, its stdio and the one `initialize`; each `AcpBridge` is one
  session on it and routes by id (`ConnectionRoute.ownsSession`: its own id, the id a
  load/resume is asking for, and its subagents' ids). A frame about a session nobody has an
  id for yet — a `session/new` in flight — belongs to whoever is creating, so creations on a
  shared connection are serialised (`AcpConnection.create`). **Sharing is the runtime's to
  say** (`AgentDef.sharedProcess`): only one that takes a thread's env *per session* can
  share, because a process's env is fixed and most of a thread's env is its own (the gateway
  URL names the thread). claude-code does (`_meta.claudeCode.options.env`), so its process is
  spawned with none of the profile's env and every thread in one cwd keys the same one
  (`AcpPool.key` — command, args, cwd, env). Everything else gets a connection of its own and
  behaves exactly as before: the bridge closing is the process dying. On a shared one, a
  bridge closing is `session/close`, and the process is kept warm for `IDLE_TTL_MS` (5 min,
  acpx's default) with nobody on it; the draft's options probe asks on that same pooled
  process, so a thread's first message starts at `session/new` with `initialize` already
  paid. A resume of an id waits for that id's close (`whenClosed`): claude-agent-acp answers
  a resume of a live session from memory, without the new bridge's `_meta`. A crash takes
  every session on the process down (Zed's behaviour); a handshake that cannot finish on a
  shared process kills it, because the pool would hand the wedge to the next thread.
- **A barrel is a rename shim, not an abstraction.** It makes swapping the *package* a
  three-file change; it does nothing for swapping the *shapes*. What a replacement must
  carry is the whole of `protocol.ts`'s vocabulary (`SessionUpdate`, `RequestPermissionRequest`,
  `CreateElicitationRequest`, `SessionConfigOption`, `SessionModeState`, `Usage`, …) plus
  the calls the bridge makes: `initialize` with our capability set (see "Capabilities we
  advertise"), `session/new`, `session/resume` and `session/load` (the two resume paths — see "A revive
  resumes"), `session/close`, `session/list`,
  `session/prompt` twice in flight for steering, `session/cancel`, `session/set_mode`,
  `session/set_config_option`, and the client side of `session/update`,
  `session/request_permission`, `elicitation/create` and `elicitation/complete`. An adapter
  that pre-interprets the update stream into a chat-shaped one — Vercel's
  `@ai-sdk/harness-acp` is the reference case — cannot sit behind this seam: it drops
  steering, compaction, per-turn usage, arbitrary config options, elicitation forms,
  `session/list`, the subagent RFD and `session/load`, requires a network sandbox with an
  exposed port instead of a local binary, and does not export the schema types, so the SDK
  would stay a dependency regardless. It would fit as an *additional* transport (below),
  never as a replacement.
- **The transport is the bridge's constructor argument, not the process.** `AcpBridge`
  takes an `acp.Stream`; `agentStream(proc)` is the ndJSON-over-stdio factory the one
  caller (`SessionManager.spawnAgent`) and the probe build, and it is where the one inbound
  frame rewrite (`rewriteInbound`, below) is applied. A socket to a remote or sandboxed
  agent is a second factory beside it, with the protocol handling untouched. The caller keeps the
  process — stderr, exit, kill — and the bridge keeps only the conversation.
- **One fact, one derived workaround, which any replacement must carry**: the SDK's
  generated `SessionUpdate` schema is a *closed* union, and `acp.client()` validates every
  `session/update` against it in a router that runs before any handler and before the `"*"`
  fallback — an unknown tag is dropped, with a logged "Invalid params". The harness still
  needs foreign tags: the draft subagent pair older adapters send, the AIR `async_task_*`
  lifecycle, and its own `_daedalus/*` records. So `agentStream` applies one pure rewrite to
  every inbound frame (`rewriteInbound`, `acp-bridge.ts`): a `session/update` whose tag is
  **not in `SDK_SESSION_UPDATE_TAGS`** — the set read off the SDK's own schema at module load
  by the barrel, never a hand-kept list — is re-addressed to the one generic method
  `SESSION_UPDATE_EXT_METHOD = "_daedalus/session_update_ext"`, where the SDK has nothing to
  say about it and `AcpConnection` listens with `parseSessionNotification` (the structural
  check `{sessionId, update.sessionUpdate}`, throwing invalid params the way the SDK would).
  A tag the union carries — `subagent_update` included — passes through the typed handler
  untouched. **An SDK release that learns a tag moves it to the typed path by itself; one
  that drops a tag moves it to the extension path; neither is a code change**, and the
  barrel throws at load if the schema no longer has the shape, because a silently empty set
  would reroute every update and blind the typed path. The types follow the same cut:
  `SessionNotification` is `acp.SessionNotification | ExtensionSessionNotification`, the
  latter's `update` being `Exclude<SessionUpdate, acp.SessionUpdate>` — the genuinely foreign
  variants, no cast. **The agent-side workaround is gone**: `/unstable`'s
  `ClientCapabilities` types `subagents` and `plan`, so `deprecated/agent/src/app.ts` registers
  `initialize` on the SDK's own parser (which adds `terminal: false`/`auth` defaults and keeps
  every key we send — `test:handshake` checks per key), and the identity parser that used to
  stop the schema stripping `subagents` is deleted.
- **A request raced against a clock carries a cancellation it rejects on.** The SDK's
  `cancellationSignal` alone sends the agent `$/cancel_request` and *keeps waiting*; paired
  with `stopWaitingOnCancel: true` (SDK 2.4.0) the abort rejects the request at once as
  `-32800` with the reason as `data`, and still tells the agent. Every handshake request —
  `session/new`, `session/resume`, `session/load` — carries the handshake's own controller
  (`handshakeRequestOptions`), aborted when the inactivity clock fires (the budget itself is
  unchanged: re-armed on `initialize` and every frame, "silent for the whole span") and by
  `close()`; the clock latches `handshakeGaveUp` so a `catch` that runs after the controller
  is nulled still reads "abandoned". A second, life-of-bridge controller rides every
  `session/prompt` and is aborted after `conn.detach` in `close()` — on a process of our own
  the connection's reason has already rejected it, on a shared process this is what releases
  the slot. `session/cancel` is untouched: it is the protocol's own notification and the
  prompt it interrupts answers normally. `AcpConnection.initialize` carries a connection-owned
  signal aborted on kill, exit, error and the non-shared detach; the probe's
  `withAgentConnection` has a `giveUp` controller (deadline, `opts.signal`, the process
  dying) on its `initialize`, `session/new` and `set_config_option` sweep, and hands it to
  `fn` as a third argument. **Which failure takes the fallback is decided, not inferred**:
  `loadSession`/`resumeSession` rethrow when the failure is this side's
  (`handshakeAbandoned()`) or the process is dead (`!conn.alive`) — a transport failure takes
  no load-or-fresh fallback and reports no `historyLost` — and otherwise read the refusal
  through `isSessionNotFound(error, sessionId)`: `-32002` whose `data.sessionId` names this
  id (or names nothing, logged — older adapters build the error by hand; `data` naming
  anything else, a `uri` or another id, is some other resource's loss). A `-32002` load
  reports `onHistoryLost({reason: "not_found"})` and anything else `reason: "failed"`
  (`HistoryLost.reason`, additive; the client still draws one headline). The connection's
  `session/close` swallows only `isSessionNotFound` and warns on anything else; the SDK's
  `treatSessionNotFoundAsSuccess` is not re-exported by `/unstable`, so the code check is
  used. The agent answers in kind: an unknown session id on prompt, load, resume, fork or
  delete is `RequestError.sessionNotFound(id)` (-32002, `data.sessionId`), and a request's
  `signal` is chained into the turn through `session.cancel()` — the one door, so pause, hold
  and a booked compaction clear exactly as on `session/cancel`.

## The client mints session ids; threads start as drafts

- **The client mints session ids and threads start as drafts.** "New thread" is a route
  change, not a round trip: `actions.startThreadIn` mints a UUID, puts a `draft: true`
  `SessionMeta` in the store and navigates. `POST /api/sessions` (which accepts that id,
  rejecting non-UUIDs and collisions) is not called — and no agent process is spawned —
  until the first message, in `actions.send` — and that POST does not answer until the
  handshake is done, so a 201 means the thread is genuinely ready. **The first message rides
  that POST** (`prompt: {text, attachmentIds}`): the server starts the turn with no origin
  peer before answering `{id, turnId}`, the client tags its bubble with the turn and attaches
  `fresh` — no HTTP read in front, and the replay's journaled `turn_started` redraws the
  bubble (`seamless`). It used to follow over a socket opened afterwards, and a reload in
  that window lost words the composer had already cleared. A prompt that fails after the
  create is answered (`promptError`), not thrown — the thread exists. **A retry of the same
  id gets the first POST's answer** for ten minutes (the route's `creating` map), so a lost
  201 never becomes a 409 loop or a second prompt; past that a 409 makes the client adopt
  the server's row. **A handshake that fails collapses the thread in `start`, for every
  caller** — create used to leave it `exited:false` on a dead bridge with its child alive
  until the idle sweep. Everything that treats the server's list as
  the authority has to let drafts through: the `sessions` reducer **merges** instead of
  replacing, `refreshSessions` prunes against server ids **plus** draft ids, and
  `connectThread` returns early for a draft since there is nothing to connect to. A route
  for a thread the server has never heard of is adopted as a fresh draft rather than 404ing.
  **A draft's tab also survives a reload**, which the server's list cannot say: the row is
  persisted per device (`lib/draft-sessions.ts`) and `bootstrap` re-mints it before the
  boot's `prunePanels` runs, but only for a draft the saved dock layout still names a tab for
  — a closed tab stays closed, and an id the server now reports is an ordinary thread.
  An empty thread centres its composer over an animated wash (`styles/thread-hero.css`) and
  docks it on the first message — both driven by one `data-empty` flag on a grid whose
  spacer row animates `1fr` → `0fr`.
- **The one thing a draft may have running is a process nobody has claimed.** Typing asks
  `POST /api/prewarm` (`docs/plans/prewarm.md`), which spawns the agent the draft would spawn,
  waits for `initialize` and registers it under the draft id — **no row, no journal, no
  `session/new`, no prompt, no token**, because everything past the handshake is one thread's
  picks and the draft is still changing them. `create` then claims it in `start` only where
  `specKeyFor` over the fully resolved spec matches, so a draft retuned while it was being
  written spawns cold rather than running somebody else's profile; a runtime whose threads
  share one process is warmed in the pool instead (`warmShared`), since its spawn is keyed on
  a spec without the thread's env. The TTL and the cap are the guarantee, a client's `DELETE`
  is only promptness, and under `DAEDALUS_SANDBOX=hosted` nothing is warmed at all.

## An agent session id is earned, not announced

- **An agent's session id is earned, not announced — and a refused `session/load` never
  replaces one.** The conversation lives in the agent's store; `sessions.acp_session_id` is
  the only pointer to it, so what is written there is the one thing a thread cannot get
  wrong. What is written is therefore **ranked, not withheld** — `acp_session_id` plus
  `acp_session_provisional`, both in `AcpBridge` + `SessionManager.hostFor`. An id from
  `session/new` is written down immediately but flagged *provisional*: agents create the
  session in memory and flush their transcript lazily (codex's rollout file appears seconds
  later, and only once a turn records something), so nothing yet proves it loadable. A turn
  settling on it (`onSessionDurable` ← `settleTurn`) or a `session/load` that answers
  (`adoptSession(…, proven)`) clears the flag, and from then on **only another proven id may
  replace it** — a bare `session/new` never can. Withholding the unproven id entirely was
  the older rule and it was worse: a process killed before its first turn settled — a `tsx
  watch` restart, a crash — left the thread pointing at *nothing*, while the agent's rollout
  sat on disk with the whole conversation in it and no id anywhere to reach it by. A blank
  thread with no error, and the only repair a manual hunt through
  `~/.claude/projects/…/*.jsonl` for the orphan. A provisional id costs nothing to keep,
  because the failure it risks is already handled: when `session/load` is refused the bridge
  falls back to `session/new` (the thread has to be usable) and, if the refused id was
  **proven**, it stays on the record and the refusal is reported — `host.onHistoryLost` →
  `Session.historyLost` → the `attached` event → an error row in the transcript
  (`actions.makeCallbacks.onAttached`). That rule was not hypothetical either: the fallback
  used to persist its own fresh id, so one transient refusal overwrote the pointer to a
  transcript still sitting on disk — and because that replacement had no rollout either, the
  *next* revive failed and replaced it in turn. A chain of ghosts, each one the reason for
  the next, with the real conversation orphaned at the head of it. A load can fail for
  reasons that heal (the agent was mid-write, it was upgraded, the cwd moved); keeping the id
  means the next revive tries again instead of burning it. A refused **provisional** id is
  the mirror case — no turn ever committed to it, so there is no transcript to strand: it
  yields to the fallback silently, and `onHistoryLost` drops it rather than putting an error
  on every thread that was interrupted before its first turn.
  Note that the event log does **not** cover this gap, and the distinction is the whole
  reason it can be kept at all: **the journal is a cache for reading, never a source for
  resuming.** It survives a restart now, so a retired thread can be *opened and read* with no
  process at all — `attach` serves the archive and marks it `archived`, `openThread` takes
  that path when `meta.cursor > 0`, and `actions.send` is what revives, because sending is
  the moment a reader becomes a user. But nothing ever reconstructs a thread's state *for the
  agent* out of these rows: the agent restores from its own store, and `respawnNow` either
  clears the log before a `session/load` refills it or keeps the log and has the agent say
  nothing (`session/resume`, or a load whose narration is dropped — `restart.kept`, above) —
  never both accounts at once, so they can never be stitched together. That rule
  used to be enforced by deleting the table at boot, which also made reading yesterday's work
  cost a spawn. Reconnect paths always revive (`ConnectOpts.revive`) — a socket that dropped
  because the process died must not come back silently read-only. Retention is a window in
  days — the saved `app_settings` row behind `GET/PUT /api/settings/journal-retention` (feature
  `journalRetention`), else `sessionJournalRetentionDays` in `data/config.json` (default 30) —
  read on every hourly sweep, so a change in Settings › Retention applies without a restart.
  `-1` turns the sweep off, `0` drops retired archives at the next run. It only ever drops
  **whole** logs of threads
  with **no live process**: trimming the head of a live one would hand the next full attach a
  transcript that silently begins in the middle, and dropping a whole archive is safe because
  the thread just falls back to reviving. `list()` and the respawn route report `liveAcpSessionId ??
  acpSessionId` — "what is this thread on right now" — which is also what `tasks.ts` matches
  transcript directories against.

## Importing a thread

- **Importing a thread writes a pointer, never a transcript** — which is why the feature is
  two routes and no new lifecycle. Work started in `claude`, `codex` or `opencode` outside
  the harness is a real conversation in that agent's own store with nothing here naming it,
  and naming it is the whole of what a thread *is* (the rule above). So
  `POST /api/sessions/import` writes rows — `acpSessionId` set, `acpSessionProvisional`
  false, `exited` true, no process — through `SessionManager.importSession`, which is
  `create()` minus the `start()` (both build the row through the same `blankSession`). The
  row that leaves is exactly the shape an idle-retired thread has after a restart, so
  **opening it is the existing revive path**: `openThread` sees `exited && cursor === 0`,
  respawns, and `session/load` streams the conversation back as ordinary journaled updates
  that index for search and replay from then on. Nothing in the store, the reducer or the
  socket learned a word about imports. One round trip however many are picked, because none
  of them spawns anything. The listing is the other half and it is **ACP's own
  `session/list`** (`server/src/session-list.ts`), never a runtime's files: all three
  runtimes implement it (verified against claude-agent-acp, codex-acp 1.7 and opencode
  1.18), reading `~/.claude/projects/*.jsonl` or a rollout directory would be exactly the
  per-agent knowledge this codebase refuses to carry, and an agent that does not advertise
  `sessionCapabilities.list` — or answers `-32601` — comes back `{supported: false}`, which
  is an answer the dialog prints in words rather than an error. It asks with **no `cwd`
  filter** and follows `nextCursor` inside the one spawned process (`MAX_LIST_PAGES` /
  `MAX_LIST_SESSIONS`, `truncated` when the budget runs out), so the answer is machine-wide
  and each entry carries the directory it ran in: `components/import-threads.tsx` groups by
  that cwd, maps each to a project, and offers "Add project" for a directory the harness has
  never been pointed at — a conversation has to have a cwd to run in, and that is what a
  project is. Rows whose `acpSessionId` a thread already holds come back marked `existing`
  (deleted ones included, so a thread in Trash reads as Trash instead of being imported
  twice). The spawn/handshake/deadline/kill scaffolding is `withAgentConnection` in
  `probe.ts`, shared with the option probe — with one deliberate asymmetry: the probe
  materializes the profile's skills and model allowlist because it is about to open a
  session in that cwd, and the listing, which opens none, materializes nothing. The dialog
  defaults its scan to the agent's **virtual Default profile**: a listing is about the
  machine's own login, and codex filters its thread list by the spawned profile's model
  provider, so a gateway profile can answer with none of the CLI's work. **Archived sessions
  are a filter, and trashing is archiving** (feature `sessionArchive`, ACP v1.29):
  `POST /api/sessions/importable` takes `archived` (`exclude` by default, `include`, `only` —
  `archiveFilterOf`), forwarded to the runtime only when it advertises
  `sessionCapabilities.archive` (the spec says an agent MUST `-32602` an unsupported value;
  `only` on a runtime without it answers an empty list), `SessionListing.archive` says
  whether it could filter and each row carries `SessionInfo.archived` (the dialog's "Include
  archived sessions" switch and its Archived badge). `SessionManager.softDelete` then tells
  the runtime `session/archive` for the thread's session and `restore` `session/unarchive`
  (`server/src/session-archive.ts`): best effort, in the background, batched into one
  `withAgentConnection` per (profile, agent, project) for a whole trashed tree — never on the
  thread's own wire, which `retire` is closing at that moment, and a retired thread has none —
  pre-filtered on the last measured `initialize` so a runtime measured without the door costs
  no spawn, `-32002` read as success, anything else one warning. The id and the history stay,
  which is what a soft delete needs: a restore revives through `session/load` on the same id.
- **The import dialog is also the recovery surface, which is what its filters are for.** The
  agent's own store outlives the harness's rows, so a thread deleted here is still in the runtime and comes back through
  this dialog. A machine-wide listing runs to hundreds of rows, so finding the window that
  went missing is a matter of narrowing: **status** (`Not here yet` is the default, because
  the dialog exists to add what is missing), a **time window** measured against each row's
  `updatedAt`, an order, and the search over title *and* cwd. **A row with no date is never
  filtered out by a window** — the runtimes may answer without one, and "we don't know when"
  is not "older than that". Filters survive a rescan and a change of agent (they are how the
  user is reading, not what was read); the scan's *answer* never does. **A conversation
  already in Trash is restored, never imported**: the row naming it still exists, and a
  second import would be two threads on one conversation — so that row offers
  `actions.restoreThread`, and the dialog remembers what it restored rather than making the
  user pay for another scan to see it. "Select all" spans every group on screen, because the
  question a recovery asks ("everything from Tuesday") is rarely one directory.

## Versioning: client and server builds

- **A client build and a server build are compared by one integer, and features by name.**
  The client is not the server's: it stores several servers (`daedalus.servers`), a desktop
  build lives on a machine for months, and each server is deployed when its owner pulls — so
  any client meets any server, and neither can assume the other's commit.
  `server/src/compat.ts` is the whole contract: `API` (the wire level this build speaks),
  `MIN_SERVER_API` (the oldest server this client still drives), `MIN_CLIENT_API` (the oldest
  client this server still serves) and `FEATURES` (with `type Feature`). Both halves compile
  it in — the client through the `@daedalus/compat` alias, a *value* import like
  `@daedalus/delivery` — so each bundle freezes the numbers it was cut with, and one file is
  what keeps two builds from disagreeing about the same constant. On the wire,
  **`GET /api/health` says `api` and `minClientApi` unauthenticated** (the gate has to be
  able to ask before a token is known to be good, and the connect screen already pings it),
  and **`GET /api/meta` says `features`** behind the token. A server older than the file sends
  no `api` at all, and **a missing `api` reads as 0** — the baseline, never an error.
- **The answer is `compatOf`, and only a definite one blocks.** `deprecated/client/src/lib/compat.ts` is
  pure: `server-old` when the server's `api` is under this build's `MIN_SERVER_API`,
  `client-old` when this build's `API` is under the server's `minClientApi`, else `ok`. The
  server *says* its minimum and refuses nothing; the client blocks itself. The gate is in
  `App.tsx`'s `Connected` and renders `components/incompatible-server.tsx` in place of the
  app **only on `server-old`/`client-old`** — never while the health read is loading and
  never when it failed, because an offline server is the connection's to say (the transcript
  foot, the reconnect ladder) and a gate that read "unknown" as "incompatible" would lock the
  app every time the network blinked. It re-reads on window focus and on network-watch
  recovery (`healthKey(settings)`, scoped per server), which is when a server that was
  upgraded under an open tab is noticed. `client-old` offers an update through
  `lib/client-update.ts` (`requestClientUpdate`); `server-old` can only say what to run on
  the server. The server menu badges each stored server with its own answer, so an outdated
  one is visible before it is switched to.
- **An additive change is a `FEATURES` entry, never a bump; a reader gates on the name.** A
  new route, an optional field, a new event kind: the server lists a name, and
  `useFeature(feature, settings)` (`lib/queries/surfaces.ts`, off the `/api/meta` query) is how
  a surface asks. **Never compare semver or `api` to decide whether something exists** —
  semver (`meta.ts`, the CHANGELOG) is for people, and a level says only what was *removed*.
  Everything that existed when versioning began is the baseline and is not listed.
- **A breaking change is three releases: expand, migrate, contract.** Expand: the client
  learns to read both shapes and ships first. Migrate: the server switches shape and bumps
  `API`. Contract: a later client drops the old reader and raises `MIN_SERVER_API`. **The
  support window is one level** — a client drives servers at `API` and `API - 1` — and
  **raising either minimum is a CHANGELOG line** ("API n"), because it is the moment a build
  in somebody's hands stops working. The **first** bump additionally waits until a desktop
  build that contains the gate is installed: an older desktop build has no gate, so it would
  meet the new server without being told and simply break.
- **The server never updates itself.** It is a pm2 process in someone's checkout, and pulling
  code into a running agent host is the owner's decision; About says `git pull && pnpm
  pm2:start`. The client's two update paths are `docs/pwa-and-notifications.md` "Updates".

## Capabilities we advertise

- **A capability we don't advertise is a feature the agent turns off.** The `initialize`
  handshake in `server/src/acp-bridge.ts` is not a formality: claude-agent-acp puts `AskUserQuestion` on
  the session's `disallowedTools` unless the client claims `elicitation.form`, so without it
  the model cannot ask a question at all — not badly, at all. Same bargain buys codex's
  boolean config options (`session.configOptions.boolean`) and codex's plans (`plan`).
  **Context compaction is the same bargain and the quietest one**
  (`session.compaction`): an agent that runs out of window compacts either way, but without
  the claim it must keep `compaction_update`/`compaction_summary_chunk` to itself, so the
  history simply stops being what the agent can see and the transcript says nothing. The
  updates are ordinary `session/update`s — journaled, replayed, forwarded whole like the
  rest — so the whole client side is one thread item: `CompactionItem` in `lib/store.tsx`,
  an upsert keyed `compaction:<compactionId>` whose **first** update fixes its place in the
  transcript. `summary` and `error` have *patch* semantics (omitted = unchanged, `null` or
  `[]` = cleared, a value = replaced) and `compaction_summary_chunk` appends to the summary,
  which is why absent and empty must not be conflated: agents stream the summary in chunks
  and send the terminal `completed` with no `summary` at all. There is no compaction RPC —
  asking for one is the agent's own `/compact` slash command, which already rides the normal
  prompt path. Questions arrive as `elicitation/create`, NOT as a permission request: a form-mode request
  whose `requestedSchema` is a JSON Schema of primitive properties. Reading that schema —
  titled `oneOf` enums, `items.anyOf` multi-selects, and the two `_meta` conventions the
  AskUserQuestion bridges ride (`_askUserQuestionCustomAnswer`, which pairs a free-text
  "Other" field to a select field, and `_claude/askUserQuestionOption`, which carries an
  option's preview) — is quarantined in `lib/elicitation.ts`, the way `lib/tools.ts`
  quarantines tool-call shapes. `components/elicitation-form.tsx` renders it as a
  `ui/questionnaire` stepper, one field per step. Narrow the request with
  `isFormElicitation`/`isUrlElicitation`, never `mode === "form"`: the union's custom variant
  carries the same tag, so the guards check the payload instead. Answers are `accept` with
  content keyed by field; **`decline` is a real answer** (the bridges read it as "the user
  skipped" and the turn continues) where `cancel` aborts the tool call. The lifecycle mirrors
  `permission` exactly — one pending slot on `ThreadState` keyed by the server's `requestId`,
  cleared by `resolve`, dropped when `request_answered` says somebody else got there first,
  and pushed by the server (`onElicitationRequest`) when no peer is attached. A URL flow that
  completes is accepted **server-side** on `elicitation/complete`: the answer is already in,
  and waiting for a browser meant an agent with no peer attached blocked forever.
- **The claims are one typed literal, and what the agent claims back is measured per
  runtime.** `CLIENT_CAPABILITIES` is a plain `acp.ClientCapabilities` on `/unstable` —
  `subagents: {}` and `plan: {}` written directly, no cast — and the agent's `initialize`
  answer is read for `sessionCapabilities.resume` (the revive path), **`.systemPrompt`** (the
  `"acp-system-prompt"` rules door — presence is the whole test, `null`/omitted is "not
  advertised"), **`.archive`** (`session/archive` on trash), `.list` (the import dialog),
  `agentCapabilities.auth.status` (the `auth/status` reading on Settings › Agents, which
  outranks the adapter's `_auth/status_update` push and the CLI quota probe) and
  `_meta.jetbrains.air.capabilities`. Every `AcpConnection` — a thread's, a shared one, a
  prewarmed one, an adopted one — and the probe's one-shot client record that answer in
  `server/src/agent-capabilities.ts` (in memory, keyed by agent id, lost on restart by
  design), because a spawn's **env** is fixed before any handshake can answer: the last
  measured answer is the only honest reading a spawn can take, and "never measured" reads as
  "not advertised", the conservative half.

## AIR: the dialect we are spoken to in

- **The harness declares `_meta.jetbrains.air` in `CLIENT_CAPABILITIES`, and both adapters
  then treat it as JetBrains AIR** (codex-acp ≥ 2.0.1, claude-agent-acp ≥ 0.84.0; their own
  docs are the adapters' `AIR.md`). It was declared for `asyncTasks` — the background-task
  lifecycle (`async_task_*`, rerouted past the SDK's update union in `acp-bridge.ts`) — and
  the key is a whole dialect, not one feature: it gives things and takes them away. The
  capability list (`AIR_META`) carries, beside `asyncTasks`:
  - `nativeSubagentSessions` — the AIR spelling of the RFD's `clientCapabilities.subagents`,
    which a released SDK may strip. Both are sent; a Claude Code `Agent`/`Task` child now
    gets a session of its own, the way codex's did ("Subagents").
  - `sessionFailure` — a warning or a failed turn is a typed record
    (`protocol.ts` `SessionFailure`: `id`, `revision`, `category`, `severity`, `title`,
    `details?`, `actions`) instead of a `Warning:` text chunk, a JSON-RPC error or
    `_meta.codex.error`. It arrives two ways: on a `session_info_update` at
    `_meta.jetbrains.air.sessionFailure` (an ordinary update, journaled, the server never
    reads it), and — for a failure that ends the running turn, answered `end_turn` — on the
    prompt's *answer*, which the bridge parses (`parseSessionFailure`) and puts on
    `turn_ended.failure`. Journaled with the turn's end, so a replay draws it again. The
    client hands the second door to the first reader (`thread-socket.ts`), so there is one
    rule: **one row per `id`, placed where its first record arrived, replaced only by a
    higher `revision`**. Actions are the agent's and never inferred from `category`; only
    `retry` has a door on a row today. **A `warning` that is not `advisory` is a status, not a
    record** (`ErrorItem.transient`, e.g. Claude's "Reconnecting to Claude, attempt 1 of 10."):
    no transcript row, said by the working line (`workingMessage`) only while it is the newest
    item, gone the moment a step lands after it. A severity `error` still makes the turn's verdict a
    failure.
  - `recommendedValue` — model and effort selectors name the runtime's recommendation, and
    Claude Code replaces its ambiguous `default` row with concrete values. The client reads
    it generically (`session-options.ts` `recommendedValue`, only if it names one of the
    selector's own values) and the config menu and palette draw a muted "Recommended".
  - `planContentDelta` — codex sends a markdown plan whole once, then `plan.content: ""`
    with the appended text at `_meta.jetbrains.air.contentDelta`.
- **What it costs.** **`_meta.terminal_output_delta` must be declared beside `jetbrains`**,
  or an AIR client gets no command output at all — codex sends a Bash step with nothing in
  it, and Claude Code draws no terminal. Claude's `_meta.claudeCode` shrinks to `toolName`,
  `parentToolUseId` and `toolResponse` *markers* (`status`, `isAsync`) — the full tool
  response is gone, so a question's answers, a web search's hits and a workflow launch are
  read from the result text. **Edit's `rawInput` has no `old_string`/`new_string` and
  Write's no `content`: the `diff` content block is the source** (`extractEdits` falls back
  to it), and a permission request carries little more than the id and a title, so the
  approval card reads it together with the transcript's own row (`permissionToolCall`).
  A Bash description is `air.commandTitle`; a subagent call says `air.subagent: true`.
- **An update is a delta.** A `tool_call_update` omits every top-level field unchanged since
  the last report, and `_meta` is filtered per key (the terminal chunks excepted), so the
  client's `mergeMeta` merges plain objects all the way down — a one-level merge wiped the
  rest of `air` on every update.
- **Old journals keep their old shapes.** A thread journaled before the upgrade replays
  `claudeCode.toolResponse`, `claudeCode.title`, `codex.subagent` and the rest verbatim, so
  **no old reader is deleted**; each new source is read beside it, new first. The namespace
  is spelled once, `VENDOR_META.air` in `lib/tools/helpers.ts`, read through `vendorMeta`.
- **ACP's own `notice` update is claimed too** (`session.notices`): warnings, deprecations and
  config problems the agent used to keep to itself. It is live by the spec and journaled by
  us like every update, so the client keys its row on the text and a replay does not draw it
  twice.

## Subagents

- **Subagents: the store is flat, the transcript is a tree, and there are three ways a
  runtime says whose work an update is.** ACP v1 has no subagent concept, so every
  runtime improvised and none agree. Claude Code (`claude-agent-acp`) sends the child's
  work on the *parent's* session, each update stamped `_meta.claudeCode.parentToolUseId`
  = the `toolCallId` of the `Task`/`Agent` call that launched it — but withholds the
  child's prose and thinking unless the client claims
  `clientCapabilities._meta["subagent-transcript"]`, and attributes best-effort: a child's
  `tool_call` can go out unowned and be told its parent on a later update. That is the
  pre-0.84 shape, still read for old journals: since 0.84 a client that negotiates native
  subagent sessions (we do, see "AIR") gets Claude Code's children the way Codex's arrive
  below. Codex
  (`codex-acp` ≥ 1.7) implements the draft **ACP Subagent Sessions RFD** (PR #1992):
  after both sides advertise `subagents`, the parent session gets `subagent_spawned
  {subagentSessionId, name, task, capabilities}`, the child's updates arrive as ordinary
  `session/update`s **whose `sessionId` is the child's**, and `subagent_state_update
  {state: completed|failed|cancelled|disconnected}` closes it on the parent; a
  `session/load` of the parent replays the children in place. Unnegotiated, the same
  runtime folds a child into lifecycle tool calls (`_meta.codex.subagent`,
  `_meta.codex.collaboration`) with no steps in them. OpenCode's shipped ACP bridge drops
  the child session entirely (only the `task` call and its `<task id state>…<task_result>`
  XML arrive — `parseTaskWrapper` unwraps it); its `acp-subagent-events` branch (PR #40654)
  projects the child onto the root with `_meta["opencode/child-session"] = {id, parentID,
  depth, title}` and tool ids namespaced `<childSid>:<callId>`, which is read as a third
  shape. **OpenCode 2 (`@opencode/cli`, 2.0.26) ships it — but OpenCode 1 does not, so
  until the opencode row runs 2.x the harness reads OpenCode's children itself, on the
  server, and there is no fourth shape.** 2.x's `opencode acp` projects a child onto the
  root with `_meta["opencode/child-session"]` and no lifecycle; a client that opts in with
  `clientCapabilities._meta["opencode/child-session-updates"]` (we do) gets the child on an
  extension notification instead — `opencode/session/child_update {rootSessionId,
  childSessionId, parentSessionId, depth, title?, type}`, `status` created/running/completed/
  interrupted/failed or `update` carrying the child's `SessionUpdate`, sent **without**
  ACP's `_` prefix — which `agentStream` translates into the RFD sequence the feed below
  synthesises (`translateOpencodeChildUpdate`). Its `subagent` call names the child only
  on completion (`rawOutput.metadata.sessionID`, a `<subagent sessionID state>` wrapper in
  the content), so the client links a running call to its child by title (= the call's
  `description`). **This is the only OpenCode path** (seed 30): 1.x dropped every child
  event, and the harness used to read them off the process's `/event` bus through a sidecar
  (`subagentFeed: "opencode-http"`, spawned with `--port`/`--hostname`). 2.x's `acp` rejects
  those flags — every thread exited 1 — so the sidecar is gone. 2.x attaches to a shared
  background service (`opencode service`), and a per-thread `OPENCODE_CONFIG_CONTENT` still
  reaches the session (checked against 2.0.29: the env's model is the session's). Not
  covered: children after a revive (`session/load` replays the parent alone). **The
  harness's canonical subagent shape is the RFD's one upsert, `subagent_update`** — the
  shape the SDK's `SessionUpdate` union carries, so it arrives on the typed path and passes
  through untouched: `{sessionId (child), title?, description?, capabilities?, state?, cwd?,
  additionalDirectories?}` on the parent's session, an omitted field unchanged, `null`
  clearing one, `state` a whole snapshot (`running`, `idle` + `stopReason`,
  `requires_action`, `unknown`, or an `_`-prefixed extension). **The draft pair is the
  translated legacy**: everything that still speaks `subagent_spawned`/`subagent_state_update`
  — older adapters, and OpenCode 2's child extension — is translated INTO `subagent_update`
  on the way in (`server/src/subagent-update.ts`, `translateDraftNotification` on the
  connection's extension-method handler, `translateOpencodeChildUpdate` in `rewriteInbound`),
  stateless because a draft spawn restates everything: a spawn is a running snapshot with
  `title`/`description`/`capabilities` (`cancel` → `{cancel: {}}`) and the brief on
  `_meta.daedalus.prompt`, an ending is `idle` + `end_turn`/`error`/`cancelled`, and the
  draft's `disconnected` — a child lost, not finished, which the RFD has no stop reason for —
  is the reserved extension state `_daedalus/disconnected` (`DISCONNECTED_STATE`,
  `protocol.ts` `SubagentDisconnectedState`). The pair stays declared in `protocol.ts`
  because **old journals hold it and still replay** — an old reader is never deleted — and
  the workflow engine's own mirror still writes it straight into the journal; the client
  reads both into one tree (`subagentPatchOf`/`upsertSubagent` in `store/session-update.ts`,
  `subagents.check.mjs` reduces every scenario in both shapes and asserts identical items).
  On the client `running`/`requires_action` → running, `idle` → by `stopReason` (`end_turn`
  → completed, `max_tokens`/`max_turn_requests`/`error`/`refusal` → failed, `cancelled` →
  cancelled, omitted or unknown → the row keeps its state), the idle snapshot's `usage` is
  added once on the running→idle settle, and a bare ending for a child never announced is
  dropped. **`cwd`/`additionalDirectories` are placement, carried as a patch** (feature
  `subagentCwd`): the `SubagentItem` keeps them, and the row's caption and the `/graph`
  node's hint say `in <dir>` relative to the project (`lib/thread/subagent-cwd.ts`). The
  Daedalus agent emits `subagent_update` itself (`runSubagent` in `deprecated/agent/src/turn.ts`: spawn
  running with title, brief, `cwd` and `_meta.daedalus`; `idle` + `end_turn`/`error` (with
  `error {code, message}`)/`cancelled`; a `send_message` resume restates the spawn), and
  deliberately leaves `state.usage` empty — its `_daedalus/subagent_usage` is the one
  usage record, so nothing double-counts. `children` on the bridge (which frames the route
  owns) is learned from `subagent_update.sessionId`. The RFD's `session_message(_chunk)`
  (messages between sessions) passes through unread.
  And the `update` event gains an optional `sessionId`,
  set **only** when the update is a child's, so every event journaled before subagents
  existed keeps its exact shape. On the client, ownership is resolved in one place —
  `applySessionUpdate`'s `owner`: `lib/tools.parentToolIdOf(_meta)` first (the two `_meta`
  shapes; the store still never reads `_meta` itself), else the child session id when the
  event carries one. The meta outranks the session on purpose — **but only when the tool
  row it names exists**: a workflow step's own Task tree arrives mirrored with the step's
  `sessionId` AND the Task attribution, and session-first filed every inner row under the
  step — the tree Claude Code's native transcript nests, flattened. Yet claude-agent-acp
  with native subagent sessions **withholds the Task/Agent row itself** (its "control"
  updates return null) while every child update keeps `parentToolUseId`; meta-first there
  filed the whole child under a head that never arrives and it drew flat. Codex does the
  same with `spawnAgent`. `owner` lands as `parentId` on every item; the first `subagent_update` for a child becomes a
  `SubagentItem` (`subagent:<sessionId>`), later ones patch it, and the spawn's brief
  (`_meta.daedalus.prompt`, or the draft's `prompt`) is kept on it. **One subagent is one step, whatever announced it**: a session whose launch
  call also arrived — ours (`_meta.daedalus.parentToolUseId` on the spawn) or OpenCode's
  `task` (its output names the child session) — is folded with it at view time
  (`sessionLaunches` → `SubagentGroup.launch`: the call gives brief, report and agent type,
  the session the rail, state and usage), and Codex's later `sendInput`/`wait`/`closeAgent`
  rows nest under the child session they name. `deprecated/client/src/lib/subagents.check.mjs` drives
  every shape through the reducer and row builder. The store
  stays **flat** (arrival order, reducer/replay/`settleTools` untouched) and
  `lib/transcript-rows.ts` builds the tree at view time — `buildRows` = nest, then group —
  keyed on the *full* id set because a child can precede its parent; orphans stay flat;
  Codex's legacy lifecycle rows are grouped by thread id best-effort. `appendText`
  coalesces a text chunk only onto a run with the **same owner** (parent prose after a
  subagent is a new bubble, not the tail of the child's), a child's `user_message_chunk`s
  are dropped (tool-result echoes; the brief is on the parent), a child's plan/compaction
  ids carry `@<owner>` so they never replace the thread's, and a child's session-level
  updates (mode, options, usage) never reach `ThreadState`. `SubagentStep` (thread-items)
  draws it: bot icon, brief → rail of `RowView`s → report, open while live. Consumers that
  read `thread.items` must ignore `parentId` items where the thread's own is meant — the
  composer todo shelf, the rail's reply previews and the palette's transcript text do.


## Pause

- **ACP has no pause, so the harness owns one — and only its own runtime takes it.** The
  spec's one interruption is `session/cancel`: the agent stops its model and tool calls,
  the client answers every open permission with `cancelled`, and the prompt returns
  `stopReason: "cancelled"` — the step in flight is gone. `session/resume` and
  `session/load` are reattachment, not un-pausing; the Subagent Sessions RFD advertises
  `cancel`, `prompt` and `close` on a child and nothing else. Claude Code's and Codex's
  adapters therefore cannot be paused, only cancelled and re-prompted (context kept, step
  lost). The `deprecated/agent/` runtime owns its loop, so it can hold: `Session.gate` is awaited at
  the top of `prepareStep` — the boundary between one step's tool results and the next
  model call — in the main turn and in every subagent loop, so a held parent holds its
  workers too. The pair is `_daedalus/session/pause` / `_daedalus/session/resume`
  (extension methods, `_`-prefixed as the spec asks, registered through the SDK's
  string-method `onRequest` overload), advertised as
  `agentCapabilities._meta["daedalus/pause"]` — `_meta` being the slot ACP reserves for
  exactly this, and one the SDK's initialize schema keeps. Both answer at once with
  `{paused, turnActive}`: a pause takes effect when the step in flight ends, and the flag,
  not the step, is what the peers are told. The gate races the turn's abort, so a cancel
  while held ends the turn as `cancelled` (an abort raised inside `prepareStep` reaches the
  stream as an error part, which `pumpStream` folds back into `aborted`) and **a cancel
  clears the pause** on both ends — a pause is part of what a cancel abandons. A paused
  session with no turn open holds its next prompt at its first step, which is why the
  composer's toggle stays while `paused` even after the turn has ended.
  On the wire: `AcpBridge.pause()/resume()` behind the `pause`/`resume` commands, gated on
  `bridge.canPause`, answered with the **absolute, live-only `paused` event** to every peer
  including the one that asked — it is current state like `queue`, never journaled, and
  `caught_up` carries it on attach. `session_config.canPause` is the offer, on the same
  carrier and by the same rules as `promptCapabilities`. The gate itself is
  `deprecated/agent/test/turn.test.ts`.
- **A runtime that owns no loop we reach is held from inside its own hooks** — same API, a
  different mechanism, picked by the agent row (`pauseVia`), never by the agent's id. For
  `"acp-meta"` (Claude Code) the bridge puts
  `_meta.claudeCode.options.settings.hooks` on session/new|load|resume: an HTTP hook on
  `PostToolBatch` (every step's tools are back, the next model call not yet made — the same
  boundary `Session.gate` holds at, subagents included) and on `UserPromptSubmit` (a pause
  with no turn open holds the next prompt), both calling `POST /ph/<key>/<threadId>`. That
  route answers `{}` at once, or — while the thread is paused — when it is resumed. **Late,
  never "no"**: a `block` on `PostToolBatch` ends the turn, which is a cancel. The gate
  follows `setHold` and nothing else, so resume, cancel and a dying process all open it. The
  hook's `timeout` is a week, because a timed-out hook is discarded and the loop goes on — a
  pause lifted by nobody; `HELD_TURN_MAX_MS` is still what gives up on a hold. It fails open
  (a harness that is down is a failed hook, and the turn continues), and a user
  `allowedHttpHookUrls` that misses 127.0.0.1 skips it — ours is not added, because defining
  that key at any tier blocks every other HTTP hook. The runtime's own pair wins where both
  exist: it holds inside a step, the hooks only between. Verified against the CLI
  claude-agent-acp 0.81.0 launches (2.1.280): a hook held 6s held the loop 6s and the turn
  finished normally. Codex is the next door (`"env"`, its `[hooks]` in `CODEX_CONFIG`),
  pending a way past its per-hash hook trust review.

## Goals

- **A goal is the runtime's, and the harness reads it, drives it and draws it** — the AIR goal
  extension v1 (`_session/goal`), spoken by claude-agent-acp 0.108.0 (`set`, `clear`),
  codex-acp 2.7.0 and the Daedalus agent (`set`, `pause`, `resume`, `clear`). Feature
  `sessionGoal` (`compat.ts`); helpers and their tests are `server/src/acp-bridge.ts` and
  `server/test/goal.test.ts`.
- **The offer is read off `initialize`**: the answer's **top-level** `_meta.jetbrains.air.goal`
  = `{version, controlMethod: "_session/goal", actions}` — not `agentCapabilities._meta`.
  `parseGoalActions` takes it only for that control method at version 1 (or absent), drops
  action names outside `GoalAction`, and the result rides `session_config.goalActions` on the
  same carrier as `canPause` (absent = no controls; the client resets it to `[]`).
- **The goal itself is a snapshot on `session_info_update`**, at `_meta.jetbrains.air.goal`:
  the whole goal, or `null` once cleared. The status arrives already in the extension's
  union — codex-acp 2.7.0 maps its own `usageLimited`/`budgetLimited` to `limited` and its
  seconds to ms before sending (`toThreadGoalSnapshot`), so the harness never sees them.
  `parseGoalSnapshot` normalizes both vendors' field sets into `ThreadGoal` (a seconds
  timestamp from anyone else converted), drops a malformed one — any status outside the
  union, `usageLimited` included — rather than repairing it, and `undefined` means the
  update said nothing about a goal. The update journals as any update
  does; the goal is said as the **absolute, live-only `goal` event**, deduped by
  `SessionManager.emit` (`sameGoal`) and kept on `Session.goal`.
- **The newest is the row's, said on `caught_up`**, never the replay's to decide: a resume's
  delta may hold no snapshot. So is the offer:
  `caught_up.goalActions` is the *live* bridge's (`AcpBridge.goalActions`), absent with no
  process, and the client folds it after the replay's `session_config`s, absent as `[]` — a
  retired thread's journal ends on the old process's `set`, with nothing left to set a goal
  on. During `session/load` a snapshot is
  only recorded; when the handshake ends the bridge says **this process's** goal or `null` —
  a goal from the process before is not carried over (Claude's lives in the CLI's memory
  and does not survive one). So **a runtime that restores a goal must re-publish it before
  answering the load**: Codex's load and the Daedalus agent's load and resume do; Codex's
  `session/resume` re-publishes after answering, which peers see as a brief `null`.
- **`set` and `resume` go through the prompt door; so do `pause` and `clear` on an idle
  thread.** The `goal` command is gated by `planGoalAction` (an action the runtime listed;
  `set` needs a trimmed objective of at most 4000 characters, Codex's cap, that is not itself
  a control word). `set`/`resume` start work, so they become a `/goal <objective>` /
  `/goal resume` message through `SessionManager.prompt` — queued behind a running turn, a
  turn the harness started and counts, no persona note appended. With no prompt of ours in
  flight (`!promptActive`) `pause`/`clear` take that door too, as `/goal pause` /
  `/goal clear`: claude-agent-acp 0.108.0's handler steers the command and, refused for want
  of a turn, awaits a whole `session/prompt` of its own (`dist/v1/acp-agent.js:1424`) — a
  turn the harness never started, journaled or settled. Only into a running turn — ours, or
  the runtime's own goal continuation (`goalWorking`, where a `/goal pause` prompt would wait
  for codex-acp's turn slot behind the work it means to stop) — are they
  `connection.agent.request("_session/goal", {sessionId, action})`, **bounded**
  (`GOAL_REQUEST_TIMEOUT_MS`, 10s): past it the reply is an error saying the action may still
  apply, and the request is deliberately not cancelled, since `$/cancel_request` could take
  back the pause it carried. Either way the reply is the decision and the outcome is the next
  snapshot.
- **A `/goal` row is never joined to another.** Both runtimes read the message's whole text as
  the command, so Send now (`sendNowBatch`) sends a `/goal` row at the head alone and
  otherwise stops short of the first one; the rest stay queued and drain a row at a time.
- **An `active` goal with no prompt of ours in flight is background work**
  (`AcpBridge.goalWorking`, ORed into `background` beside async tasks and engine runs).
  codex-acp runs each continuation as a turn of its own after our `session/prompt` answered,
  with no `turn_started`/`turn_ended`, so the thread used to read idle, could be idle-retired
  mid-run and said "Turn finished" early; now the existing `background` event, the idle
  retire's guard and `onTurnEnd`'s push gate all read it. Re-said on a snapshot, at the
  handshake's end, when a prompt opens a turn (cleared), when a join gives its count back, and
  right after `turn_ended` (so it is already true when `onTurnSettled` fires), and on
  `close()`. Keyed on the snapshot and the runtime's own word, no runtime id. Three things
  stand it down, each a goal left `active` with nothing running: a turn of ours that ended
  cancelled or failed (`goalStopped`, until the runtime publishes a different snapshot — a
  Stop leaves the goal `active` where the continuation lives inside the prompt), a closed
  process, and a runtime that advertises `agentCapabilities._meta["daedalus/goal-in-prompt"]`
  (the Daedalus agent, whose `active` goal between prompts is waiting for one — after an
  `end_turn` it did not continue, a cap of 0, or a load's re-publish). Claude's continuation
  is its Stop hook, also inside the prompt, but it does not advertise this, so a Claude goal
  still `active` after its prompt answered reads as background until its snapshot clears.
- **The Daedalus agent's continuation is inside the prompt** (`deprecated/agent/src/goal.ts`,
  `turn.ts`). `_session/goal` never runs the model: it changes the goal, persists a
  `{t:"goal"}` record (last wins) and publishes. A `/goal` prompt runs normally; where it
  would answer `end_turn` with the goal still active, a synthetic continue message joins the
  history and the same `session/prompt` loops — until `update_goal` says complete or
  blocked, a pause or clear is read at a step boundary (`stopWhen`), a cancel, a
  non-`end_turn` stop, a hold, or `DAEDALUS_AGENT_GOAL_MAX_ITERATIONS` (25, per prompt),
  which sets `limited`. Continuation only follows an attempt that succeeded and was saved,
  so holds, retries and "persist nothing unfinished" are unchanged. Subagents get no goal.
  It advertises `daedalus/goal-in-prompt` so the harness never reads its goal as background.

## Held turns — a failure waits at the same boundary

- **A turn that fails does not end; it holds — and "fails" is every way it can.** An error
  part, a call that threw before the stream (`makeModel`, `failNoModel`), and — this is the
  part that was silently wrong — a **finish reason** that says the step did not do what was
  asked. `failedFinish` covers `error`, `content-filter` and `length`; `mapFinishReason` used
  to send an unrecognised reason to `end_turn`, so a provider reporting `finishReason: "error"`
  with no error part ended the turn as a *success* with the answer stopped mid-sentence.
  `other`/`unknown` are still not failures: a provider that has said nothing has not said
  something went wrong. These three are read only when a hold can actually be taken —
  unattended, `max_tokens` and `refusal` stay the legitimate ACP stop reasons they are, so a
  run does not start failing on them.
- **A failed tool call does not hold.** It is drawn as a failed `tool_call_update` and handed
  back to the model, which is the whole point of the `tool-error` path and of `repair.ts`
  beside it: the runtime already recovers from its own bad calls, and stopping the turn to ask
  a human would take that away. The same rule sends a subagent's failure to the parent as an
  ordinary tool error rather than holding anything.
- A provider error — a rate limit, a spent quota, a key that stopped working — used to throw
  the whole turn away, and with it every tool call it had already made. The runtime already owns a step boundary and already knows
  how to wait at it, so a failure holds there instead, and the user changes the model or the
  profile (which the harness does *on the running process*, `applyConfigLive`) and lets it go
  on. `turn.ts` re-reads `session.modelId` on every pass, so the change is the whole of what
  makes the next attempt different. Nothing recovers on its own past the auto-retries: no
  model fallback. Those come first — four, at 2s doubling (~30s), each wait floored by the
  provider's Retry-After and capped at 60s (`retryDelayMs`), and abortable so a Stop is not
  stuck behind one — and the hold is what happens when they are spent. **A wall that will
  still be there in thirty seconds is held at once** (`isRetriableStreamError`): a five-hour
  usage cap, a spent quota, a dead key arrive as 429/403 too, and retrying into them only
  cost the user the wait before the same hold.
- **A retry is said out loud, because the silence was being read as work.** Those two
  auto-retries used to be a line on the agent's stderr and nothing else: a thread would sit
  for three seconds with the working line still shimmering under the name of a tool call that
  had already failed, and if a retry worked the user never learned anything had happened. So
  `turn.ts` announces each one as `_daedalus/session/retry` before the backoff — never after,
  because the backoff *is* the silence being explained — carrying the attempt, the total, the
  delay and the failure itself through the same `describeHold` split a hold uses. Absolute
  and live-only exactly like the hold: `attempt: null` ends it, `caught_up` carries it
  (`session-socket.ts` › `retryFields`), and **nothing about it is journaled** — a retry that
  succeeded is not something a replay should redraw. The clearing notice is owed on every way
  out of the loop, so it hangs off the turn's own `finally` rather than being paired with each
  `return`, and the bridge clears it again at `settleTurn` for the runtime that dies
  mid-backoff and never gets to. Out of retries, the notice is taken back *before* the
  `paused` goes out: it is the same failure one step later, and two live states describing one
  turn is one of them drawn over the other.
- **A backoff can be skipped, and the button for it is the runtime's to offer.** A Retry-After
  of a minute is a wait that reads as the thread sitting still, so a runtime that owns its
  loop answers `_daedalus/session/retry_now` (advertised `_meta["daedalus/retry-now"]`,
  offered as `session_config.canRetryNow`): it wakes the wait the turn is in
  (`Session.waitRetry`) without aborting anything, answers `{woken}` (`false` for a thread
  between no attempts), and the next attempt runs at once. The status line's retrying rung
  draws "Retry now" beside the countdown only where `canRetryNow` said so, and the `retry`
  notice clears itself when the attempt starts — nothing new is journaled.
- **The count is the harness's retries, not the provider's.** The AI SDK does its own
  (`maxRetries`, 3 attempts by default) *inside* one `streamText` call, with no callback to
  hang a notice on — they surface only inside the final message ("Failed after 3 attempts").
  Reporting them per-attempt means owning the retry policy here with `maxRetries: 0`, which is
  a change to what gets retried and not only to what gets said. It was documented before it
  was set: every 9router hold in the log began "Failed after 3 attempts" — three SDK tries
  inside six seconds, then a `RetryError` whose name the classifier did not match, so a 429
  that said "retry after a brief wait" went straight to a hold. `unwrapRetry` reads the
  inner error wherever a failure is read, in case the SDK ever wraps one again.
- **Only a person moves a command to the background; the model cannot**
  (`deprecated/agent/src/background.ts`, `deprecated/agent/src/tools/bash.ts`). `bash` runs until the command
  ends or its `timeout_ms` (default 2 min, at most 10) kills it: there is no
  `run_in_background`, nothing moves on its own, and what a command leaves behind with `&`
  or nohup is killed with its process group when it ends (a daemon that takes a session of
  its own escapes that). Once a command is running the agent marks its call
  `_meta.daedalus.canBackground`, live-only, which is what a client draws the button from
  after two seconds (feature `backgroundCommand`): on the row, and on the header of a
  folded group that holds it. The button is the `background_command` thread command ->
  `_daedalus/session/background_command` (`{sessionId, toolCallId}`, answered `{moved}`;
  without a `toolCallId` it moves every running command, which is the terminal UI's
  `/background`). The act is the consent, so no permission is asked. The call answers at
  once with what was printed so far and a job id, and the process runs on in its own group.
  Its end is a `<task-notification>` — the shape Claude Code and our own runs use, drawn as
  a card — and never an assistant message: the model reads its own turns as things it said,
  and a trailing assistant message is a prefill. Mid-turn it joins at the next step boundary
  (`drainSteers`, sent live and journaled). Between turns it is handed to the harness as
  `notice`, which prompts the thread with it, or with `DAEDALUS_AGENT_BACKGROUND_WAKE` off
  it is written into the session's own history as a journaled `user_message_chunk` that the
  next turn reads. The count on that notification is absolute (`running`), which is what
  makes an idle sweep skip the process the jobs die with. A step child or an ask
  (`subagents: "off"`) and an in-process subagent offer no move: their turn ending is the
  answer. Other runtimes background commands by their own rules; none of this reaches them.
- **A command that holds its turn for a minute is asked about, and a person is told**
  (`server/src/command-watch.ts`, `classify/long-command.ts`, feature `longCommandAdvice`).
  The clock starts on the `canBackground` mark, so waiting for a permission does not count and
  a runtime that cannot move a command is never asked about. The decision lane gets one `noul`
  question about the command and its description, never its output. A yes of 0.7 or more moves
  nothing: a watched thread gets the live-only `background_suggestion` (`{toolCallId, label}`),
  whose button is `background_command`, and one nobody watches gets a `question` notification
  and a push. No lane, a refusal, a timeout or a command that ended meanwhile says nothing. A
  muted thread and a workflow step are never asked about, and a server restart drops the clock.
  `GET/PUT /api/decision/long-commands` (`{enabled, afterMs}`) is the switch, on by default, and
  the minute itself: 10 seconds to 10 minutes, read as each command starts.
- **A background job is drawn, not just counted.** The same notification carries `jobs` —
  each running job's id, command, description, start, `toolCallId` (the `bash` call that
  started it) and `tail`, its newest three lines
  with escape codes stripped and a `\r` rewrite read as its last state — re-said as a job
  prints, at most every 2s (`noteProgress`). The bridge keeps the list
  (`readBackgroundShells` drops a row missing its id, command or start) and says it as the
  absolute live-only `shells` event, on change only, before the `background` it explains;
  `caught_up.shells` hands it to a late peer, and `close()` says `[]` because the jobs die
  with the process. The transcript's foot reads it (`backgroundStatus`, `work: "commands"`)
  and draws each job with its clock and output — its name a button to the call that started
  it, through the same `locate` + `useTranscriptJump` the Agents panel jumps with, only
  where the line is inside a transcript — which is what stopped a thread running its
  test suite from saying "A workflow is still running": that sentence was the fallback for
  any `background` nothing else named, and is now said only where a workflow is.
- **One wait, two reasons.** `Session.held` is `paused || errorHold !== null` and `gate()`
  loops on it, so a new reason to hold never needs a new gate. `holdError()` **resolves**
  with `"released" | "cancelled"` and never throws — a throw would reach the turn's outer
  catch and end a Stop as a red failure instead of the clean `stopReason: "cancelled"` a
  cancel has always had. A resume lets go of both reasons; a user pause never overwrites a
  failure already waiting, because the failure is the more useful of the two to read.
- **The pair grew its one missing direction.** A pause is asked for from the server and
  answered in the same reply; a hold is taken at the agent's end, so it can only arrive as
  `_daedalus/session/paused` — a notification, same capability, handled beside the others in
  `acp-bridge.ts`. It widens the existing event rather than adding one:
  `paused { paused, reason?: "user" | "error", error? }`, still absolute, still live-only,
  still carried on `caught_up` (`session-socket.ts` › `pausedFields`). `RESUME_METHOD` takes
  an options bag from the start (`{ compact? }`) because context length is the one hold a
  model change often cannot fix, and "compact and continue" must not need a second method.
- **A held turn is still `turnActive`.** There is no `turn_ended`, `lastTurnError` stays
  null, no "turn failed" push fires, and the client draws it as an open turn in a stopped
  state — the working line reads `Held — <the provider's own sentence>` and the composer's
  Play button is the Continue. An `ErrorRow` would be the wrong offer: re-sending the prompt
  is exactly what the hold exists to avoid.
- **Nobody in front of the thread means no hold.** `whenTurnSettled` is what workflows
  (`workflows.ts`) and signals (`signals/threads.ts`) await, and a held turn never settles — a
  scheduled run would block forever where it used to fail and report. `spawnAgent` passes
  `DAEDALUS_AGENT_HOLD_ON_ERROR=0` for a session with a `parentSessionId` or an autonomy
  policy, which is exactly the set with no human at a config menu. The idle sweep is the
  backstop: a hold older than `HELD_TURN_MAX_MS` with no peers is cancelled, because a held
  turn keeps `promptActive` true and would otherwise pin its process for good.
- **Subagents do not hold.** `runSubagent` re-sends its whole prompt on every attempt and
  keeps no accumulated messages, so a held-then-continued child would re-run every tool it
  had already run — the opposite of the guarantee. Its failure stays a thrown error, which
  becomes a `tool-error` part, which the parent carries on from. One `errorHold` slot per
  session is the other reason: a step's parallel children would freeze each other.
- **A failed attempt persists only what it finished.** The write of `responseMessages` now
  happens *after* the outcome is known, and on the failing path only down to
  `settledPrefix` — the longest run of messages in which every tool call has its result.
  Written before the check (as it was), a failed attempt left an assistant message carrying
  a call with no result in an append-only file for good, and the next `session/load` handed
  it straight to a provider that rejects it. Steered words are the other exception: they are
  persisted and journaled as they arrive, so a rollback puts them back rather than dropping
  them. Usage is summed across attempts, since a hold makes a multi-attempt turn ordinary
  and the last attempt's tokens would under-report exactly the expensive turns.

## stderr in errors

- The server splices the agent's stderr into errors on the way out
  (`SessionManager.enrichError`, `data.stderr`) — "Internal error" is a code, not an
  explanation, and the explanation was only ever on stderr. When the process dies mid-turn
  the SDK rejects instantly with "ACP connection closed", which explains nothing while the
  stderr that does has not finished arriving — so the bridge **holds** that turn until
  `close(reason)` (called after `EXIT_DRAIN_MS`) has both the reason and the output.
  `GET /api/sessions/:id/stderr` exposes the tail. `app.onError` turns every route throw
  into the `{ error }` shape the client already parses.

## Output speed

**Output speed is measured on the model's writing time, never on the turn's wall clock**
(`tps.ts`, one pure module both halves run, the client through `@daedalus/tps`). A turn's
`TurnGeneration` — output tokens over decode time — rides `turn_ended.generation`. **The runtime's
own reading wins** (`_meta.daedalus.generation` on the prompt answer, `generationFromMeta`): our
runtime times every model call with the SDK, which sees the tool-call arguments it streams. The
bridge's `DecodeClock` (`decode-clock.ts`) is the fallback for a runtime that sends none, and it
answers **only for a turn that made no tool call** — it sees prose, while the usage it divides into
also counts the arguments of every tool call, so a tool turn would be a rate over tokens it never
timed. It counts only the thread's own updates — a subagent's decode is not the parent's.
**The wait between requests rides the same record** (`TurnGeneration.waits`, `Meter.waits()`): the
clock no root-loop request was in flight on, between the first starting and the last ending, with
the parts the runtime could name (held, compacting, retry backoff) — the rest is tools and the
harness. A turn with waits and no measurable speed sends a **zero-token generation**, not `null`:
`null` is "I timed nothing", and a zero record still stops the decode clock from timing it.
**Per request, the same split rides the request's first tool call** (`_meta.daedalus.lead`: the
causes booked since the request before it, `ttftMs`, `writeMs`) — it is what the transcript's gap row
explains itself with (`gapLead`); the gap itself stays the client's own arithmetic.
**Time to first token is the model's first output** (`isModelOutput`: prose, thought or the opening
of a tool call, on the thread's own stream) — never the first update, because the runtime sends the
session title and mode before it has called the model. A turn that throws still reports what it
spent: the runtime rides `usage` and `generation` on the error's `data.daedalus` and
`spendFromError` takes them off before the error is drawn. Tool calls,
prefill, permission waits and holds are never in the denominator — dividing by `durationMs` drew a
tool-heavy turn at a fraction of its real speed. Wall-clock throughput survives only as the
labelled fallback for a turn with no generation, and `TpsStats` switches a thread's extrema over to
generation on its first measured turn rather than mixing the two quantities. Every average is
token-weighted.

## Model calls

**One record per provider request, whoever observed it, and no spans.** A turn's timeline is
already in the journal (`turn_started`/`turn_ended`, every tool call with its `at` and terminal
status); `ModelCall`s fill the gaps between. The harness records no OpenTelemetry of its own,
`session/prompt` carries no `traceparent`, and nothing is propagated or de-duplicated across
processes. The removed design (`git show 032f5c36^`) had four producers — the agent's OTel
spans, Claude Code's OTLP logs, the shim counting every request, the runtimes' session files —
each landing in a different place with a different shape, and the client reconciled them.
What survived is the dialect knowledge in each reader; what did not is the span store and the
four shapes.

### The record

`ModelCall` (`server/src/protocol.ts`, mirrored field for field in `deprecated/agent/src/trace.ts`):
`callId`, `at` (epoch ms sent), `ms` (wall time to the parsed response, when the door saw both
ends), `who` (`turn` | `subagent` + `childId` | `compaction` | `title`), `step` (1-based within
the turn), `model`, `finishReason`, `source` (`acp` | `otlp` | `proxy` | `files` | `usage` —
which door built it), and three readings:

- **`billed`** — exact, the provider's own counters as `acp.Usage` (`inputTokens` is the
  *fresh* part, `cachedReadTokens`/`cachedWriteTokens` beside it — the convention
  `lib/tokens.ts` draws from). `costUsd` only when the runtime said it (Claude Code's
  `cost_usd`); `timing.ttftMs`/`decodeMs` when the door timed them.
- **`prompt`** (`PromptParts`) — ~ where the prompt went: `system`, `tools`, `mcp`, `user`,
  `assistant`, `results`, plus `unknown`. **Anchored, not simulated**: the present parts plus
  `unknown` sum exactly to `billed.inputTokens + cachedReadTokens + cachedWriteTokens`
  (`billedPrompt`). A part the door could not see is `null`, its share is in `unknown`, and
  **`missing`** says why in the door's own words (`"the system prompt"`, `"tool schemas"`,
  `"the conversation"`). The panel draws a null part as "not available", never a smaller
  prompt and never "overhead" as if measured.
- **`output`** — ~ `text` / `reasoning` / `toolCalls`; `reasoning` exact when reported.

**`items`** (`PrefixItems`: named `PrefixItem { name, tokens }` lists for `system`, `tools`,
`mcp`) says which system section and which tool definition is the big one, as raw local counts
— proportions only. It rides the first record and any record after the prefix changed (the
agent keys on sha1 of instructions text + tool names; the server doors on the name list), never
every step: the prefix is byte-identical between the steps of a turn, and a turn is the
smallest window a reader ever loads.

**`toolUse`** (`ToolUse { name, calls, args, results }[]`) is ~ each tool's footprint in the
request's conversation: how many of its calls the history held, their arguments (inside
`assistant`) and their results (inside `results`), scaled by the factor each part was anchored
with (`anchorToolUse`, repeated in the agent's `trace.ts`) — so they are billed tokens and never
exceed their part. A message is attributed by the tool it names, a result by its call's id.
Every step carries it, because the history is the thing that grows; a reader takes the **newest**
call's, never a sum (one result is re-sent on every later step). **`called`** is the tools the
*response* asked to run, one entry per call: the agent reads its own content, the proxy reads
the reply's tool-call events (`calledOf`, per dialect), the Claude files door the message's
`tool_use` blocks. Both are absent where the door could not see that half, and both are ledger
columns (`tool_use`, `called`), read back whole. **`toolCallIds`** is `called`'s ACP ids, where
the door can name them (the agent's own content, a proxied reply's tool-use ids via
`toolCallsOf`, only when every call named one, and Claude Code's OTLP `api_response_body` — the
reply as an assistant message, read for its `tool_use` blocks and deleted; the OTLP record waits
for it beside the request body, up to `PAIR_WAIT_MS`); it is what draws a record on the transcript step
it produced (`callsByStep`, `deprecated/client/src/lib/trace.ts`): the last of those rows, else the row
that was last when the record landed (`ThreadCall.tailId`) — a step late for a door that batches,
which the step's popover says. It rides the journaled record and is not a ledger column, so a
cold read of the route joins nothing. The proxy door's `ttftMs` is to the first frame carrying
output (`OUTPUT_FRAME`, `gateway-shim.ts`), never the first byte: a keepalive or a
`message_start` arrives before the model has written anything.

### The event

One wire event, **`sessionUpdate: "_daedalus/model_call"`** with the record under **`call`**
(`ModelCallUpdate`), a journaled `update` on the session it belongs to — a subagent's on the
child's session id. Its tag is outside the SDK's union, so `rewriteInbound` re-addresses it
to `SESSION_UPDATE_EXT_METHOD` like every name the closed union would otherwise reject as
"Invalid params" (see "The SDK seam"). A record the
runtime sent itself and one the server built take the same path, so the bridge, the journal
and the client cannot tell who built it — decision 1 of the plan: **`source` and `missing` are
drawn, never branched on.** The feature gate is `FEATURES` `modelCalls` (`compat.ts`, no API
bump; the client reads it with `useFeature("modelCalls")`).

The client files each one under the open turn (`ThreadState.calls`, `lib/trace.ts`), merges a
cold read of `GET /api/sessions/:id/calls` (newest first, paged by `?before=<at>&limit=`;
answers for a retired thread too, because the ledger is the install's and not the process's)
with the socket's records by `callId`, and draws them in the **Trace** panel
(`components/thread-view/trace-panel.tsx`): a `ThreadSectionKind`/`InspectorTab`/
`ThreadPanelKind` `"trace"` in the thread dock's side slot and the inspector sheet, reached
also from the context ring's popover ("Open Trace panel"). One `Notice` names the door
(`DOOR_WORDS`, keyed by `session_config.callsVia`) and the `missing` words; a `StatStrip`, a
stacked prompt bar with null parts hatched, and one `DataTable` of calls whose fold is the
parts, the billed facts and the prefix items. A pre-door journal with no records at all draws
billed-only rows off `usage_update` (`rowsFromStepUsage`).

### The doors

**Which door a runtime has is a column on its row — `AgentDef.callsVia: CallDoor[]`, ordered,
data not code**, seeded and backfilled like `quotaProbe` (seed 36, `CALLS_VIA` in
`registry.ts`; a user's row keeps its own value):

```ts
type CallDoor =
  | { kind: "acp" }                                                        // the runtime sends the record itself
  | { kind: "otlp"; dialect: "claude-otlp"; env: Record<string, string> }  // templated OTEL_* switches
  | { kind: "proxy"; dialect: "anthropic-messages" | "openai-chat" | "openai-responses" }
  | { kind: "files"; format: "claude-jsonl" | "codex-rollout" | "opencode-sqlite" };
type CallsVia = CallDoor["kind"] | "usage";
```

Seeds: `daedalus: [acp]`; `claude-code: [otlp, proxy(anthropic-messages), files(claude-jsonl)]`;
`codex: [proxy(openai-responses), files(codex-rollout)]`; `opencode: [proxy(openai-chat),
files(opencode-sqlite)]`. **The implicit last door is `usage`** — every runtime's own
`usage_update`, billed only, never listed. A fifth door is a union member in `protocol.ts`, an
entry in `sources` (`model-calls/index.ts`) and a seed — nothing else.

**One door per thread, chosen by what can attach — once per process.** `SessionManager.start`
calls `chooseDoor(thread, agent.callsVia)` right after `resolveAgentSpawn`, before the env is
final, because the `otlp` door's switches *are* env (`Attached.spawnEnv`, merged over the
resolved template the way `{gatewayUrl}` is placed in it). The first source whose
`attach(thread, door)` answers is the thread's (`Session.calls: ChosenDoor`), the rest are not
tried, a source that throws is one that did not attach, and the choice is said on
`session_config.callsVia`. A respawn stops the old door (`attached.stop()`) and chooses again;
`processGone` nulls it. **The double-count guard is this choice**: `usageFallback(door, model,
update)` answers a draft only when `door.kind === "usage"` and the update is a `usage_update`
with a bill (our runtime's exact per-step `_meta.daedalus.step`, else `used` as one undivided
number) — so an `acp`/`otlp`/`proxy`/`files` thread never rows its `usage_update`s.

What each source sees is a **`CallThread`** (`makeCallThread` in `bridge-host.ts`): readings
only — `id`, `agentId`, `profileId`, `projectId`, `cwd`, `viaGateway`, `acpSessionId()` (the
*proven* id or null), `turn()` (the bridge's `currentTurnId` and `nextCallStep()`), `names()`
(the ledger's snapshot names) and `emit()`. **A source never touches the bridge, the journal
or the database.**

- **`acp`** (`sources/acp.ts`) — the degenerate door: the runtime sends `_daedalus/model_call`
  itself. Always attaches; nothing to watch. Our agent's `Tracer` (`deprecated/agent/src/trace.ts`) joins
  the SDK's `onLanguageModelCallStart` (the request exactly as sent) to `onLanguageModelCallEnd`
  (the bill) by `callId`, counts with gpt-tokenizer and anchors with the same `anchor` formula —
  the one duplicated piece, because the agent cannot import the server. `traced` in
  `deprecated/agent/src/turn.ts` composes it with the meter at the four `streamText` sites and returns
  the emit's promise so the SDK awaits it: the record is journaled before the step's tools run.
  → `deprecated/agent/docs/managing.md` "What a turn reports about each model call".
- **`otlp`** (`sources/otlp.ts`, Claude Code, logs only) — `configureOtlp({port})` at boot
  makes the receiver and wipes `DATA_DIR/otlp-bodies`; until it ran the door does not attach.
  `attach` makes the thread's own `0o700` body directory and resolves the door's templated
  `env` (`resolveEnvValue` with `{otlpUrl}` = `/otlp/<derive("otlp")>/<threadId>` and
  `{otlpBodies}`) into `spawnEnv` — every value resolves empty when there is no receiver, so
  the keys prune and the exporter is never turned on blind. `handleOtlp` (mounted `/otlp/*`
  in `routes/misc.ts`) pairs `api_request` (billed, `cost_usd`, `duration_ms`, `ttft_ms`,
  `model`) with `api_request_body` (the file, shaped by `fromAnthropicMessages`, deleted) by
  request id — the body event's `request_id`, else Claude Code's own `index.jsonl`; after
  `PAIR_WAIT_MS` (3 s) a lone request files without `prompt` and a lone body billed-less.
  `/v1/traces` and `/v1/metrics` are 200-and-drop.
- **`proxy`** (`sources/proxy.ts`, any runtime behind the shim) — attaches only when
  `door.kind === "proxy" && thread.viaGateway`. The shim (`gateway-shim.ts`) has one
  `GatewayTap`, registered at the door's module load (`setGatewayTap`); `wants(sessionId)` is
  the per-thread switch, and for a wanted thread the forward reads the JSON body and `tee()`s
  the reply — one branch piped to the child byte for byte, the other drained and handed to
  `ended(sessionId, requestBody, {contentType, body}, {at, ms, ttftMs})` only after the stream
  ended. **The shim spells no dialect**: the door's `dialect` picks the prompt-parts adapter
  and the bill reader (`message_start`+`message_delta` merged number-wise for Messages SSE, the
  last `usage` chunk for chat, `response.usage` for Responses, or the JSON body). A reply with
  no bill (a listing, an error) is not a record.
- **`files`** (`sources/files.ts`, a runtime's own store, read-only) — attaches when the
  format's store root is on this machine (`CLAUDE_CONFIG_DIR`/`~/.claude/projects`,
  `CODEX_HOME`/`~/.codex/sessions`, `XDG_DATA_HOME`/`opencode/opencode.db`), polls
  `thread.acpSessionId()` every `filesTiming.pollMs` until the id is earned and the file found,
  reads from where it stopped, then hands off to a debounced `fs.watch` (falling back to the
  poll if the watch refuses). Reads are serialised so steps land in file order; a bill stamped
  before attach is a previous life's and is folded into state but not re-rowed. Three readers,
  one draft: `claude-jsonl` (the latest `prompt_snapshot` plus the instructions / environment /
  skills / agent-listing / MCP-instruction attachments, a bill per `requestId` off the assistant
  lines' `message.usage`, `who: "subagent"` for `isSidechain`), `codex-rollout` (a draft per
  `token_count` with a non-zero `last_token_usage`, the conversation and `session_meta`),
  `opencode-sqlite` (`node:sqlite` opened read-only per read, a draft per completed assistant
  `message` row, `instruction_state` + `instruction_blob`). A locked or unknown store is
  logged once and treated as nothing, tried again next tick.

### One filing path

Every door hands a **draft** (`ModelCallDraft`: the record less `step`, `prompt`, `missing`,
`items`, plus an optional `shape` and an `items: boolean`) to **`recordCall(thread, draft)`**,
which counts `shape`, anchors to `billedPrompt(billed)` and emits `_daedalus/model_call` onto
the thread. The thread's `emit` is `SessionManager.emit`, and that is where **`fileCall`** runs
for every live, non-mirrored, non-replay `_daedalus/model_call` — whoever built it: it fills
`step` where the source left it 0 (`turn().nextStep()`, the bridge's per-turn `callSteps`
counter, reset where `currentTurnId` is set), **mutating the record before the journal writes
it** so the replay carries the step the ledger does, and writes the `model_calls` row with the
open `turnId` and the snapshot names. One entry for a runtime-sent record and a server-built
one; a `recordCall` that also wrote the row would have double-written on its own emit. **Two
stores, one source**: the journal is the thread's (replay, the panel), `model_calls` is the
install's (Spend) — → `docs/ops.md` "The model-call ledger".

### Counting

**One counting path for every server-built record** (`model-calls/prompt-parts.ts`), and it is
never on a request's path. A door reduces what it saw to a `RequestShape` — `system[]` and
`tools[]` *named*, `messages[]` by role (`user` | `assistant` | `results`), `unseen` (the parts
this door could not see) and `missing` (the same in words) — through one of six pure adapters:
`fromAnthropicMessages`, `fromOpenAiChat`, `fromOpenAiResponses`, `fromClaudeSnapshot`,
`fromCodexRollout`, `fromOpencodeInstructions`. `countShape` counts with gpt-tokenizer
(`o200k_base`, so only exactly right when OpenAI's model is serving — hence the anchor),
remembers every text of 256 characters or more by sha1 so a step pays for what is new, and yields the loop
every ~4 ms (`tick`); a tool is MCP when its name matches `/(^|[._])mcp__/`. `partsOf(total,
counts)` applies **`anchor`**: seen parts are scaled by one factor to the billed total (always
when all are seen or the local count overshoots; a blind part keeps the seen ones at face value
and the rest is `unknown`), the last seen part takes the rounding remainder when nothing is
blind, so all-seen parts sum exactly up or down; a null part stays null. The same fifteen lines
are in `deprecated/agent/src/trace.ts`, tested in both halves.

### Trust

A door trusts nothing it is handed. The `otlp` key in the path is the credential
(`derive("otlp")` on `data/loopback-secret`, as `/gw/`): a wrong key or an unattached thread is
a 404, protobuf 415, bad JSON 400; a body path is resolved against the thread's own directory
under `DATA_DIR` before it is read or unlinked, and only the named fields are read off an event,
so identity attributes (`user.email`, `organization.id`, `session.id`) land nowhere. The
`proxy` door reads the body the shim is already forwarding and stores none of it. The `files`
door opens read-only and never writes to a runtime's store. Counting is after the reply ended
in every door — the shim's only cost on a tapped thread is a body read and a tee.

## Durable agent processes (`DAEDALUS_SANDBOX=hosted`)

Goal: `pm2 restart` of the server does not kill running agents. Off by default
(`direct`: children of the server, killed on shutdown, as before).

- **The seam is `server/src/sandbox/`.** The bridge only sees a `Handle` (stdin/stdout/stderr,
  `exited`, `kill`, `detach`, `offset`, `lossy`). `DirectSandbox` is a child process;
  `HostedSandbox` launches a detached **per-agent host** (`src/agent-host.ts`, stdlib only) that
  owns the child's pipes, buffers numbered stdout lines in a ring (8 MB, `lossy` on overflow) and
  serves `data/agents/<id>.sock` (ndJSON: attach/write/kill in; attached/data/stderr/exit out;
  one client, a new one replaces the old). Stderr is **live**: pushed per chunk while attached, and
  its 64 KB tail is replayed once on attach, marked `replay`. `<id>.json` (0600, dir 0700) is written
  last and carries `error` / `exited` and a **redacted** spec (command, args, cwd, env *names* — never
  values: the full spec lives only in memory). A host lingers 60 s after an unattended child exit so a
  returning server reads the replay and exit code. `attach` is bounded (5 s,
  `DAEDALUS_HOST_ATTACH_TIMEOUT_MS`), because boot adoption awaits it before the server listens.
- **pm2 must not treekill** (`treekill: false` in `ecosystem.config.cjs`): a detached host is still the
  server's child, and pm2 walks the descendant tree on stop/restart.
- **The persisted offset means "host lines consumed"**, never lines seen, and the JSON-RPC counter is
  persisted as a *reservation* ahead of use, so a crash can never hand an old id out again.
  The `WireLedger` exists only for a durable sandbox (or an adopt); under `direct` it is plain `ndJsonStream`.
- **Shutdown detaches, it does not retire** (`SessionManager.shutdown`, hosted only): retiring
  would reject the in-flight prompt and journal a `turn_ended` that `adoptTurn` must write
  itself. Explicit stop, trash, idle sweep, restart route and respawn still `kill()`.
  `pnpm pm2:kill-agents` is the "stop everything" command. Switching hosted to direct: run it first.
- **Adopt on boot** (`src/adopt-boot.ts`, after `recoverAtBoot`, before `serve`): `agent_processes`
  rows x `sandbox.list()`; no row kills the host, no host drops the row, lossy kills both.
  **Only under a durable sandbox** (`Sandbox.durable`). `DirectSandbox.list()` is empty by
  construction, so reconciling on it read every row as "its host is gone" and dropped it: a
  second server started under `direct` on the same database (a dev instance, a route test)
  deleted the rows of every agent the real server was running, and the next restart ended those
  agents as hosts with no saved state. Under `direct` adoption now returns at once and touches
  nothing, which also means stale rows are no longer swept there.
- **A row deleted under a live process is written again.** The progress write is an UPDATE, and
  it used to match nothing forever once its row was gone. `saveProcessProgress` now says whether
  a row was there, and a connection that finds none inserts the whole row again
  (`AcpConnection.rowOf`: the saved `initialize` answer, the counters, the sessions), unless the
  process has exited or was killed. A server from before this cannot heal: its agents stay
  unadoptable until they are next spawned.
  `AcpConnection.adopt` skips `initialize` from the saved result. JSON-RPC ids are shifted by the
  persisted high-water mark (`WireLedger`), and the ledger's offset is in **host lines**, counting
  the blank and non-JSON lines the parser refuses. A prompt whose reply arrived while the server
  was down ends through `bridge.adoptTurn`.
- **An adopted session is attached, never re-opened.** `session/resume` and `session/load` are
  doors for a process that does *not* hold the session; sent at one that does, a runtime may
  answer by replacing it. Ours does (`deprecated/agent/src/app.ts` `openSession`: `prior.cancel()`, then
  every MCP server reconnected), so binding through the revive path ended the turn adoption
  exists to keep, and took 5-30 s doing it. The bind now sends the agent nothing: each
  connection writes the sessions its bridges hold to `agent_processes.sessions`
  (`SavedSession`: the thread id, modes, config options, and the hold, goal and child session
  ids when there are any), and `bindAdopted` hands the saved one to the bridge as
  `BridgeOptions.attach` (`attachSession`). No setting is applied either (`restore`,
  `configChoices`, `agentOwned` are skipped): the session never stopped having them, so the
  persona, MCP list and env it was opened with stand until the next real respawn. The sessions
  are **read off the bridges when the row is written** (`ConnectionRoute.savedSession`), never
  kept beside them, and ride only the writes that follow a change (`sessionChanged`), because
  the counters move on every frame and the sessions are kilobytes. The claim is found by the
  saved **thread id**, not by matching the agent session id against `sessions.acp_session_id`,
  which two threads can share and a thread on a fallback session does not carry. The id is
  recorded *unproven*: an attach learned nothing about the agent's store. Everything saved is
  put back before the handshake's first await, since the held wire opens as soon as every
  bridge exists and what the agent says from then on is newer than the row. **A row with no
  saved session** (written by a server from before the column) is bound by re-opening, as
  before, so the first restart onto this code still re-opens; `direct` persists nothing.
- **An idle thread keeps its process too.** `adoptAgents` claims every session the row names,
  not only those with a prompt in flight, and each is attached the same way. Before, an idle
  thread on a process of its own had its host ended at boot ("serves no thread") and paid a
  cold spawn and a `session/load` on its next message. A row that names no session still
  claims only its in-flight prompts; a process left serving no thread is still ended, and the
  idle sweep retires an adopted thread nobody opens, on a clock that restarts at boot.
- **A workflow step's turn survives with its agent.** Three things used to end it. At
  shutdown the step's `finally` retired its child even for a detached run, which dropped the
  process row, so the next boot ended the host as a stray: a step now leaves its child alone
  when `ctx.detached()`. At boot a recovered `onRestart: "resume"` step cancelled the open turn
  (`quiesce`) to send "Continue where you left off": it now takes the turn adoption took back
  (`SessionManager.takeAdoptedTurn`, registered in `bindOne` before `adoptTurn` so a turn that
  finished while the server was down is not missed) and waits on it as the attempt in flight.
  And its output is read from the journal (`SessionJournal.turnEnd`, the reader the signal
  engine's reconcile already had, now shared), because what streamed before the restart
  reached no subscriber of this process. A turn that was not taken back (the bind failed, the
  thread was revived onto a new process) is cancelled and re-prompted as before.
- **An adopted turn's file changes stay measured.** `closeOrphans()` runs before adoption and
  closes every open `session_turn_changes` row, since it cannot know yet which turns survived.
  `TurnChangesRecorder.reopen` opens the adopted turn's row again and resumes attribution, so
  its real `turn_ended` records the end tree and the turn can be reverted. Paths written while
  the server was down were seen by no watcher and read as shared where a peer overlapped.
- **Loopback credentials are stable** (`loopback-secret.ts`, `data/loopback-secret`, HMAC-derived),
  because a surviving agent still holds the old URLs. Deleting that file strands every adopted agent.
- **An adopted turn keeps its duration.** The old turn timer died with the old server, so
  `adoptTurn` takes the journal's `turn_started.at` as `startedAt` and reports `durationMs` as
  wall clock from there — downtime included, ending at the settle (for a reply that arrived
  while down, that is adoption, the real finish is not recorded). `toolDurationMs` is left
  **unset**, not 0: the per-tool timings died with the process, and a figure covering only the
  part seen since adoption would be wrong. Time to first token is unknown and not emitted.
- **A question the agent is blocked on survives a restart.** The `WireLedger` tracks inbound
  `session/request_permission` and `elicitation/create` frames whole, by id, until the matching
  outbound response (same id, `result`/`error`) goes out, and persists them with the process
  (`agent_processes.pending_requests`, saved urgently on add and remove). After the bridges
  exist, `bindOne` calls `ledger.reinject()`, which puts each saved frame into the inbound
  stream, so the SDK dispatches it to the ordinary handler: `bridge.pending` is rebuilt, peers
  see it on attach, and the answer leaves with the id the agent waits on (agent→client ids are
  never shifted). If the host's replay from the saved offset delivers the same id too, it is
  delivered once (whichever comes first wins, the other is dropped). A request whose session has
  no bridge reaches the connection's `SINK` and is answered `cancelled`. `fs/*` and `terminal/*`
  are not tracked: they are answered by the machine in milliseconds and re-running one (a
  write) is not safe.
- **Known limits**: a second server on the same database is still unsafe in ways adoption does
  not cover (its boot closes every open `session_turn_changes` row and starts a second signals
  tick; under `hosted` with the same data directory it would also take over the hosts); a retry
  in its backoff and the queue's held steers are not saved, so an
  attached thread reads as running until the agent's next frame; a thread's autonomy grant is
  memory only, so an adopted ask or step child parks a permission it would have auto-answered
  (repeated on its parent); a crash between writing an answer and
  persisting its removal re-asks a question the agent already has the answer to (the stale
  answer is ignored by the agent); after SIGKILL some updates can journal twice (progress is
  persisted at most 500 ms late). Terminals (node-pty) are not hosted and still die with the server.
- **A prewarmed draft has no row until a thread claims it** (`AcpConnection.holdRow` /
  `releaseRow`, `server/src/prewarm.ts`): boot adoption reattaches a surviving agent by the
  `agent_processes` row that names it, so an unowned warm host writes none. The ledger still
  counts its lines, and the claim writes the whole row at once, so a claimed process is adopted
  like a cold one. Shutdown ends every unclaimed one first (`drainPrewarm`), and one that escapes
  the drain (a crash, a handshake still in flight) is a host with no saved state, which the next
  boot's reconcile ends. Never a process adopted with no thread.
