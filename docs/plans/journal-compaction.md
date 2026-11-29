# Turn-end compaction of streamed chunk runs

Status: implemented (`SessionJournal.compactTurn`, scheduled from `SessionManager.emit` at
`turn_ended`). The backfill of turns that closed before it shipped is not yet written.

## Why

`session_events` is 6.2 GB of an 8.5 GB database, and almost all of it is streamed deltas.
Measured on 2026-11-28:

- 7.56M journal rows across 1,035 threads; a 1% sample puts ~6.5M of them (~1.7 GB of
  payload) at `agent_thought_chunk` and ~0.7M at `agent_message_chunk`.
- The largest thread (`6bae0a73`, 4 turns) is 236,747 rows and 60 MB stored, holding
  991 kB of chunk text. Collapsing each run with `coalescedPage`'s own signature leaves
  **1,358 rows** (234,062 thought rows are 156 runs), roughly 3 MB.
- `session_events_fts` mirrors every chunk: 234,463 index rows for that one thread, and
  2.2 GB in total.
- `windowStart` on that thread takes 454 ms and spills a 43 MB sort to disk, because it
  sums sizes over every row.

`coalescedPage` already merges runs, but only when they are read, so every replay pays
the scan and the disk keeps the whole envelope of every delta.

## The rule this changes

`docs/protocol.md` says **the merge is a read, never a write**, because a journal that
merges on the way in cannot answer a socket that resumes *inside* a run. That reasoning
still holds for a run that is still streaming. It does not have to hold for a turn that
has ended:

> **An open turn is merged when it is read; a closed turn is compacted in place.**
> A run is rewritten only once its `turn_ended` is journaled, and it keeps its seq
> positions: the compacted row stands at the run's **last** seq, which is exactly where
> `coalescedPage` already stands the merged event. Seq gets gaps; it is never renumbered.

Because the row lands where the read-side merge already put it, a fresh replay of a
compacted turn sends the same events at the same seqs as it does today.

## What a compacted row is

It is the run's head envelope, rewritten:

- `seq` = last seq of the run (the row key of the surviving row).
- `at` = the head's `at`; `endAt` = the last chunk's `at` (the field `coalescedPage`
  already adds).
- `update.content.text` = the run's text joined.
- `compactedFrom` = the head's seq. This is new and journal-only: it says which seqs this
  row stands for, and it is what lets a resume detect that it landed inside the row.

A run is split every `REPLAY_CHUNK_BYTES` of text, the same cap `coalescedPage` applies,
so a turn that thinks for an hour becomes several rows and never one giant string.

Only runs that `RUN_CHUNK` / `RUN_SIGNATURE` would merge are touched: text
`agent_thought_chunk` and `agent_message_chunk`, with the same signature, so
a subagent's mirrored chunks (`sessionId` on the payload) still form their own runs.

## When

1. **At turn end.** `settleTurn` emits `turn_ended`. After the journal flushes it,
   `SessionJournal.compactTurn(sessionId, turnStartedSeq, turnEndedSeq)` runs off the hot
   path (on a `setImmediate`, unawaited, errors logged). A held turn is still
   `turnActive` with no `turn_ended`, so it is never compacted; it is compacted when it
   finally ends.
2. **Backfill.** A one-off batch (a script, or a boot task gated on a flag) walks every
   closed turn of every thread, one turn per transaction, newest threads last, then runs
   `VACUUM (ANALYZE)` on both tables. Live threads are skipped; their turns are compacted
   when they next end.

One transaction per turn:

```sql
-- runs: lag(sig) over (order by seq) as in coalescedPage, limited to
--       session_id = $1 and seq between $turnStart and $turnEnd
update session_events set payload = <merged envelope> where session_id = $1 and seq = <run last>;
delete from session_events where session_id = $1 and seq in (<run seqs except last>);
delete from session_events_fts where session_id = $1 and seq in (<run seqs>);
insert into session_events_fts (text, session_id, seq, at) values (<joined text>, $1, <run last>, <at>);
```

The FTS rows are rebuilt in the same commit, so the search index never disagrees with the
log. `indexEventRow` is the one place that decides what is indexed.

## What has to change for seq gaps

Today seq is contiguous, and two readers depend on that:

- **`replayFrames` advances by rows** (`cursor += page.rows`). It must advance by seq:
  `cursor = lastSeqOfPage + 1`. `coalescedPage` returns the last seq it read.
- **`coalescedPage` is bounded by `limit` alone**, and `replayFrames` derives that limit
  from `to - cursor`. With gaps, a row limit no longer stops at `to`, so the query gains
  `and seq < ${to}` and the short-page break compares against the range rather than the
  count.

Everything else already reads seq as a position, not a count:

- `nextSeqBySession` uses `max(seq) + 1`, and the last seq survives compaction.
- The socket's `cursor > eventCount` clamp is unaffected.
- `turnStartsBefore`, `countTurnsBefore`, `turnEndBefore`, `rewindPoint`, `forkPoint`,
  `firstShell` and `turnTicks` read `turn_started`, `turn_ended` and shell rows, which
  compaction never touches. `turnTicks` reads fewer, longer `agent_message_chunk` rows.
  It used to join pieces with `\n`, which a merged run no longer does, so the excerpt
  gets more accurate.
- Search's `turn.seq <= f.seq` boundary lookup still works, because the FTS row moves
  with the event to the run's last seq.

## The two races, and how each is closed

**A resume whose cursor lands inside a compacted run.** A device dropped mid-stream with
cursor `c`, the turn ended, and compaction ran. The client holds the text up to `c - 1`,
and the surviving row holds all of it. A partial suffix cannot be cut out without
per-chunk offsets, and storing those would cost back most of the savings. So `attach`
and `snapshotBody` check the first row at or after `c`. If it has
`compactedFrom < c`, the socket answers as a fresh windowed attach (`resumed = false`,
`from = windowStart(...)`), and `attached.from` tells the client to replace its
transcript. That is the same path a respawn already uses. It costs one rebuild, and only
for a device that was disconnected during exactly that run.

**A paged replay racing compaction of the same session.** If page 1 is read before the
compaction and page 2 after it, page 2's cursor can sit inside a run that no longer
exists as rows, and the head of that run would be sent twice. The server runs as one
instance in fork mode, so a per-session reader/writer gate inside `SessionJournal` is
enough: `replayFrames` holds it shared for the whole generator, and `compactTurn` takes
it exclusively, which briefly delays new replays of that one thread. No database lock
is needed.

## Not changed

- The open turn is still merged on read, so live streaming, steering and a held turn
  behave as they do today.
- `clear`, `prune` and rewinds are unchanged. A rewind clears and reloads, so it never
  sees a compacted turn from before the rewind point.
- The wire format is unchanged. `compactedFrom` is stripped from what is sent, or left
  as an unknown field the client ignores; decide at implementation.

## Expected effect (to measure after, not assumed)

On the largest thread, rows go 236,747 → 1,358 and stored bytes ~60 MB → ~3 MB. Across
the install, ~7.2M of the 7.56M rows are chunk deltas, so the table should drop by an
order of magnitude, and FTS with it. The disk space only comes back with a
`VACUUM FULL` or `pg_repack`, which take locks: plain `VACUUM` makes the space reusable
without returning it. Re-measure `windowStart` and the attach time on the largest thread
before and after.

## Tests

- `test:session-journal`: replay of a compacted turn is byte-identical to the
  read-merged replay of the same rows before compaction.
- A resume with a cursor inside a compacted run gets a windowed attach with
  `from < cursor`. A cursor on a compacted row's boundary resumes normally.
- `replayFrames` across a seq gap honours `to` and terminates.
- Compaction concurrent with a paged replay sends no duplicated text.
- Search still finds a phrase that spans chunk boundaries, which today it cannot.
- A held turn is not compacted until its `turn_ended`.

## Docs to update with the implementation

The `AGENT.md` rule "A run of streamed chunks is replayed as the one event it draws, and
the merge is a read", the matching paragraph in `docs/protocol.md`, and the
`coalescedPage` doc comment. Each becomes the open/closed rule in
[The rule this changes](#the-rule-this-changes).
