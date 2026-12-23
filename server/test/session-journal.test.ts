// Self-check for the replay reader in src/session-journal.ts, pinned as behavior:
//   - `replayFrames` cuts frames on count or bytes, respects the `to` bound the
//     `attached` event names, and degrades to one event per message for a
//     client that did not opt into bulk
// Run: pnpm test:session-journal
import "./require-temp-data.js";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";

rmSync(process.env.DAEDALUS_DATA_DIR!, { recursive: true, force: true });

const { db, schema } = await import("../src/db/index.js");
const { SessionJournal } = await import("../src/session-journal.js");
type JournalOwner = import("../src/session-journal.js").JournalOwner;
const { REPLAY_CHUNK_BYTES, REPLAY_CHUNK_SIZE } = await import(
  "../src/protocol.js"
);
type ThreadEvent = import("../src/protocol.js").ThreadEvent;
type JournaledEvent = import("../src/protocol.js").JournaledEvent;

let passed = 0;
const failures: string[] = [];
async function test(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (error) {
    failures.push(name);
    console.log(`  ✗ ${name}\n    ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
  }
}

const journal = new SessionJournal();

/** `replayFrames` is an async generator now, so a spread cannot drain it. */
async function collect(frames: AsyncIterable<string>): Promise<string[]> {
  const out: string[] = [];
  for await (const frame of frames) out.push(frame);
  return out;
}

let sessions = 0;
/** A fresh session row (the events table cascades off it) plus its owner. */
async function owner(): Promise<JournalOwner> {
  const id = `sj-${++sessions}`;
  await db.insert(schema.sessions)
    .values({ id, profileId: "p", projectId: "w", agentId: "a", model: "", effort: "", title: id, createdAt: 1 })
    ;
  return { id, eventCount: 0 };
}

const update = (text: string): ThreadEvent =>
  ({ ev: "update", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } }) as ThreadEvent;

/** An update no run can swallow: the frame budgets are measured in events, and
    a chunk is no longer one of those on the wire — consecutive chunks are the
    one item they draw (`coalescedPage`). A tool call is what a frame full of
    events actually looks like now. */
const solid = (text: string, id = "c"): ThreadEvent =>
  ({
    ev: "update",
    update: {
      sessionUpdate: "tool_call_update",
      toolCallId: id,
      content: [{ type: "content", content: { type: "text", text } }],
    },
  }) as ThreadEvent;

/** A chunk that cannot be merged with the plain `update` ones: same shape, one
    field different. Every field but the text and the seq is part of the run's
    identity. */
const tagged = (text: string, messageId: string): ThreadEvent =>
  ({
    ev: "update",
    update: { sessionUpdate: "agent_message_chunk", messageId, content: { type: "text", text } },
  }) as ThreadEvent;

/** The events a replay of `[from, to)` puts on the wire, unbatched. */
async function replayed(sessionId: string, from = 0, to?: number): Promise<JournaledEvent[]> {
  const out: JournaledEvent[] = [];
  for await (const line of journal.replayFrames(sessionId, from, false, to)) {
    out.push(JSON.parse(line) as JournaledEvent);
  }
  return out;
}

/** The text of a chunk event, however many chunks it was journaled as. */
const chunkText = (event: JournaledEvent): string =>
  ((event as { update?: { content?: { text?: string } } }).update?.content?.text ?? "");

/** One whole turn: turn_started, `chunks` updates of `size` chars, turn_ended. */
function turn(session: JournalOwner, n: number, chunks = 1, size = 10): void {
  journal.append(session, { ev: "turn_started", turnId: `t${n}` } as unknown as ThreadEvent);
  for (let i = 0; i < chunks; i += 1) journal.append(session, update("x".repeat(size)));
  journal.append(session, { ev: "turn_ended", turnId: `t${n}`, stopReason: "end_turn" } as unknown as ThreadEvent);
}

console.log("session-journal");

await test("append stamps a monotonic seq and reads flush the buffer first", async () => {
  const s = await owner();
  const first = journal.append(s, update("a"));
  const second = journal.append(s, update("b"));
  assert.equal((first as { seq?: number }).seq, 0);
  assert.equal((second as { seq?: number }).seq, 1);
  // No tick has passed — the rows are still buffered, and the read must not
  // be able to observe a log missing its newest events.
  const events = await journal.eventsFrom(s.id, 0);
  assert.equal(events.length, 2);
  assert.deepEqual((await events).map((e) => e.seq), [0, 1]);
});

await test("replayFrames respects the `to` bound the attached event names", async () => {
  const s = await owner();
  for (let n = 0; n < 3; n += 1) turn(s, n);
  const to = 6; // three rows a turn, so turn 2 opens at seq 6
  const frames = await collect(journal.replayFrames(s.id, 0, true, to));
  const events = frames.flatMap((f) => (JSON.parse(f) as { events: { seq: number }[] }).events);
  assert.equal(events.length, to, "everything before the bound");
  assert.ok(events.every((e) => e.seq < to), "and nothing past it — that is the live stream's");
  // The frame is the wire shape the client's `handle` switch unrolls.
  assert.match(frames[0], /^\{"ev":"replay","events":\[/);
});

await test("replayFrames cuts a frame on the byte budget", async () => {
  const s = await owner();
  for (let i = 0; i < 3; i += 1) journal.append(s, solid("y".repeat(Math.ceil(REPLAY_CHUNK_BYTES * 0.6)), `c${i}`));
  const frames = await collect(journal.replayFrames(s.id, 0, true));
  assert.equal(frames.length, 3, "no two of these fit one frame");
  for (const frame of frames) {
    assert.equal((JSON.parse(frame) as { events: unknown[] }).events.length, 1);
  }
});

await test("replayFrames cuts a frame on the count budget", async () => {
  const s = await owner();
  const total = REPLAY_CHUNK_SIZE + 10;
  for (let i = 0; i < total; i += 1) journal.append(s, solid("z", `c${i}`));
  const frames = (await collect(journal.replayFrames(s.id, 0, true))).map(
    (f) => (JSON.parse(f) as { events: unknown[] }).events.length,
  );
  assert.deepEqual(frames, [REPLAY_CHUNK_SIZE, 10]);
});

await test("a client that did not opt into bulk gets bare events, not a replay frame", async () => {
  const s = await owner();
  turn(s, 0);
  const rows = await collect(journal.replayFrames(s.id, 0, false));
  assert.equal(rows.length, 3);
  for (const row of rows) {
    const parsed = JSON.parse(row) as { ev: string };
    assert.notEqual(parsed.ev, "replay", "it would drop a frame it does not know");
  }
  assert.equal((JSON.parse(rows[0]) as { ev: string }).ev, "turn_started");
});

await test("turnTicks returns one entry per turn, oldest first, with excerpts", async () => {
  const s = await owner();
  for (let n = 0; n < 3; n += 1) turn(s, n, 2, 10);
  const ticks = await journal.turnTicks(s.id);
  assert.equal(ticks.length, 3);
  assert.deepEqual((await ticks).map((t) => t.turnId), ["t0", "t1", "t2"]);
  // Each turn is 4 events (started, 2 chunks, ended), so the seqs are the
  // turn_started rows — what a client paging backwards walks towards.
  assert.deepEqual((await ticks).map((t) => t.seq), [0, 4, 8]);
  assert.equal(ticks[0].reply, `${"x".repeat(10)}\n${"x".repeat(10)}`);
});

await test("turnTicks skips a subagent's chunks and caps a build-log turn", async () => {
  const s = await owner();
  journal.append(s, { ev: "turn_started", turnId: "t0" } as unknown as ThreadEvent);
  journal.append(s, update("plain"));
  journal.append(
    s,
    { ev: "update", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "child" } }, sessionId: "sub-1" } as unknown as ThreadEvent,
  );
  journal.append(s, update("y".repeat(REPLAY_CHUNK_BYTES)));
  const ticks = await journal.turnTicks(s.id);
  assert.equal(ticks.length, 1);
  assert.ok(!ticks[0].reply.includes("child"), "the child's prose is its report, not the answer");
  assert.ok(ticks[0].reply.length <= 240, "a build-log turn costs its prefix, not its megabytes");
});

/* ---- coalescing: a run of streamed chunks is the one event it draws ---- */

await test("a run of chunks replays as one event, standing at the run's last seq", async () => {
  const s = await owner();
  journal.append(s, { ev: "turn_started", turnId: "t0" } as unknown as ThreadEvent);
  for (const piece of ["Let", " me", " think", " about", " this"]) journal.append(s, update(piece));
  journal.append(s, { ev: "turn_ended", turnId: "t0", stopReason: "end_turn" } as unknown as ThreadEvent);
  const events = await replayed(s.id);
  assert.deepEqual(events.map((e) => e.ev), ["turn_started", "update", "turn_ended"]);
  assert.equal(chunkText(events[1]), "Let me think about this", "the text is whole, in order");
  /* The cursor rule: a client folds this event and moves to `seq + 1`, so the
     seq has to be the last chunk's — the first would make a reconnect ask for
     chunks it already holds. */
  assert.equal(events[1].seq, 5, "the run's last chunk, not its first");
  assert.equal(events[2].seq, 6, "and the log's own numbering is untouched");
});

await test("a merged run carries both its ends, so its length is measured", async () => {
  /* The whole point of `endAt`: `at` alone is when a run began, and a run the
     read merged into one event has no continuation left for a client to read an
     end off. A step's length is the gap, and this read is the only place that
     can see it — a replayed thought that could not say it said nothing at all. */
  const s = await owner();
  /* A gap between the chunks, because a run is not a millisecond long: before
     `at` was struck out of the signature these three replayed as three events
     and this read had nothing to merge at all. */
  for (const piece of ["Let", " me", " think"]) {
    journal.append(s, update(piece));
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  journal.append(s, solid("a tool"));
  journal.append(s, update("alone"));
  const rows = await journal.eventsFrom(s.id, 0);
  const events = await replayed(s.id);
  assert.equal(events.length, 3, "one event for the run, then the tool, then the lone chunk");
  const run = events[0] as { at?: number; endAt?: number };
  assert.equal(run.at, (rows[0] as { at?: number }).at, "the run's start is its head row's stamp");
  assert.equal(run.endAt, (rows[2] as { at?: number }).at, "and its end the last chunk's");
  assert.ok((run.endAt ?? 0) > (run.at ?? 0), "which is where the length comes from");
  /* Nothing merged the other two: a tool call is not a run, and a chunk with no
     run behind it is the row the log holds. Neither gains an end it never had,
     which is what keeps a replay the log. */
  assert.equal((events[1] as { endAt?: number }).endAt, undefined, "no run, no end");
  assert.equal((events[2] as { endAt?: number }).endAt, undefined, "a run of one stands as written");
});

await test("a run cut at the size cap still ends where it really ended", async () => {
  /* Split into two events, a client merges them back into one item: the first
     supplies the start and the second the end, so each piece's own end has to
     be the run's progress and not the whole run restated twice. */
  const s = await owner();
  /* Three pieces, because the cut is made on the row that busts the budget
     rather than before it: the first two are one event and the third is the
     piece that reopens from the same head. */
  const piece = "y".repeat(Math.ceil(REPLAY_CHUNK_BYTES * 0.6));
  for (let i = 0; i < 3; i += 1) {
    journal.append(s, update(piece));
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  const rows = await journal.eventsFrom(s.id, 0);
  const events = await replayed(s.id);
  assert.equal(events.length, 2, "one run, cut in two on the byte budget");
  const [first, second] = events as { at?: number; endAt?: number }[];
  assert.equal(first.at, (rows[0] as { at?: number }).at, "the first piece began with the run");
  assert.equal(first.endAt, (rows[1] as { at?: number }).at, "and ended where it was cut");
  assert.equal(second.at, (rows[0] as { at?: number }).at, "the second reopens from the same head");
  assert.equal(second.endAt, (rows[2] as { at?: number }).at, "and ends with the run");
});

await test("a resume inside a run gets the tail of it, exactly once", async () => {
  // The reason this is a read and not a write: the journal still holds one row
  // per chunk, so a cursor landing mid-run cuts the run where the cursor is.
  const s = await owner();
  for (const piece of ["aa", "bb", "cc", "dd"]) journal.append(s, update(piece));
  assert.equal(chunkText((await replayed(s.id, 2))[0]), "ccdd", "from seq 2 on, and nothing before it");
  assert.equal(chunkText((await replayed(s.id, 0, 2))[0]), "aabb", "and the bound holds on the other side");
  const whole = (await replayed(s.id)).map(chunkText).join("");
  const split = [...(await replayed(s.id, 0, 2)), ...(await replayed(s.id, 2))].map(chunkText).join("");
  assert.equal(split, whole, "a resume rebuilds exactly what one read would have");
});

await test("a run is only what is identical apart from its text", async () => {
  const s = await owner();
  journal.append(s, update("one"));
  journal.append(s, tagged("two", "m1")); // a messageId the first chunk did not carry
  journal.append(s, tagged("three", "m1"));
  journal.append(s, tagged("four", "m2")); // a different message
  journal.append(s, solid("a tool"));
  journal.append(s, update("five"));
  const events = await replayed(s.id);
  assert.deepEqual(events.map(chunkText), ["one", "twothree", "four", "", "five"]);
  assert.equal(events.length, 5, "a field that differs breaks the run, and a tool call ends it");
});

await test("a run never crosses a turn boundary", async () => {
  const s = await owner();
  turn(s, 0, 3);
  turn(s, 1, 3);
  const events = await replayed(s.id);
  assert.deepEqual(
    events.map((e) => e.ev),
    ["turn_started", "update", "turn_ended", "turn_started", "update", "turn_ended"],
  );
});

/* ---- seq is a position, not a count: a log may have gaps ---- */

/** Delete rows by seq, the way compacting a closed turn will: what survives
    keeps its own seq, and nothing is renumbered. */
async function punch(sessionId: string, seqs: number[]): Promise<void> {
  await journal.flush();
  const { and, eq, inArray } = await import("drizzle-orm");
  await db.delete(schema.sessionEvents)
    .where(and(eq(schema.sessionEvents.sessionId, sessionId), inArray(schema.sessionEvents.seq, seqs)));
}

await test("replayFrames honours `to` across a gap and stops", async () => {
  const s = await owner();
  for (let i = 0; i < 10; i += 1) journal.append(s, solid(`e${i}`, `c${i}`));
  await punch(s.id, [2, 3, 4, 5]);
  assert.deepEqual((await replayed(s.id, 0, 8)).map((e) => e.seq), [0, 1, 6, 7], "nothing at or past the bound");
  assert.deepEqual((await replayed(s.id, 3)).map((e) => e.seq), [6, 7, 8, 9], "a cursor inside the gap resumes after it");
});

await test("paging across gaps never sends a row twice", async () => {
  /* The regression: the cursor used to move by the page's row count, so a page
     that spanned a gap left the cursor behind the rows it had already read and
     the next page sent them again. */
  const s = await owner();
  const total = REPLAY_CHUNK_SIZE * 2 + 50;
  for (let i = 0; i < total; i += 1) journal.append(s, solid("z", `c${i}`));
  await punch(s.id, Array.from({ length: total }, (_, i) => i).filter((i) => i % 3 === 1));
  const seqs = (await replayed(s.id)).map((e) => e.seq);
  const expected = Array.from({ length: total }, (_, i) => i).filter((i) => i % 3 !== 1);
  assert.deepEqual(seqs, expected, "every surviving row once, in order");
  const bounded = (await replayed(s.id, 0, REPLAY_CHUNK_SIZE + 7)).map((e) => e.seq);
  assert.deepEqual(bounded, expected.filter((i) => i < REPLAY_CHUNK_SIZE + 7), "and a bound past the first page holds");
});

/* ---- compaction: a closed turn's runs are written as the events they draw ---- */

/** A thought chunk, the row compaction exists for. */
const thought = (text: string): ThreadEvent =>
  ({ ev: "update", update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text } } }) as ThreadEvent;

/** A replay as data: key order is jsonb's on one side and the merge's on the
    other, so two replays are compared parsed, never as bytes. */
const asData = (events: JournaledEvent[]) => JSON.parse(JSON.stringify(events)) as unknown[];

/** One closed turn of 12 rows — started 0, a thought run 1..3, a tool call 4,
    a message run 5..8, a tool call 9, a lone chunk 10, ended 11 (offset by
    the log's length) — answering the `turn_ended` seq. */
async function mixedTurn(s: JournalOwner, n: number): Promise<number> {
  journal.append(s, { ev: "turn_started", turnId: `t${n}` } as unknown as ThreadEvent);
  for (const piece of ["Let", " me", " think"]) {
    journal.append(s, thought(piece));
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  journal.append(s, solid("a tool", `tool${n}`));
  for (const piece of ["The", " answer", " is", " 42"]) journal.append(s, update(piece));
  journal.append(s, solid("another", `tool${n}b`));
  journal.append(s, update("alone"));
  const ended = journal.append(s, { ev: "turn_ended", turnId: `t${n}`, stopReason: "end_turn" } as unknown as ThreadEvent);
  return (ended as { seq: number }).seq;
}

async function ftsRows(sessionId: string): Promise<{ seq: number; text: string }[]> {
  await journal.flush(); // the index is written with the rows, at the flush
  const { sql } = await import("drizzle-orm");
  const result = await db.execute<{ seq: number; text: string }>(
    sql`select seq, text from session_events_fts where session_id = ${sessionId} order by seq`,
  );
  return result.rows.map((row) => ({ seq: Number(row.seq), text: row.text }));
}

await test("a compacted turn replays exactly as the read-merged one did", async () => {
  const s = await owner();
  await mixedTurn(s, 0);
  const end = await mixedTurn(s, 1);
  const before = await replayed(s.id);
  const result = await journal.compactTurn(s.id, "t1", end);
  assert.deepEqual(result, { runs: 2, removed: 5, stripped: 0 }, "two runs of 3 and 4 rows, one survivor each");
  const after = await replayed(s.id);
  assert.deepEqual(asData(after), asData(before), "same events, same seqs, same text and ends");
  assert.ok(after.every((e) => !("compactedFrom" in e)), "the journal's own field never reaches the wire");
  assert.equal((await journal.eventsFrom(s.id, 0)).length, 24 - 5, "and the rows are gone");
});

await test("compaction is idempotent and leaves other turns alone", async () => {
  const s = await owner();
  await mixedTurn(s, 0);
  const end = await mixedTurn(s, 1);
  await journal.compactTurn(s.id, "t1", end);
  const rows = (await journal.eventsFrom(s.id, 0)).map((e) => e.seq);
  assert.deepEqual(await journal.compactTurn(s.id, "t1", end), { runs: 0, removed: 0, stripped: 0 }, "nothing left to merge");
  assert.deepEqual((await journal.eventsFrom(s.id, 0)).map((e) => e.seq), rows);
  assert.equal(rows.filter((seq) => seq < 12).length, 12, "turn 0 still has every row");
});

await test("a stale schedule compacts nothing", async () => {
  /* The log was cleared and refilled between the turn ending and the
     compaction running, so the seq now names a different conversation. */
  const s = await owner();
  const end = await mixedTurn(s, 0);
  assert.deepEqual(await journal.compactTurn(s.id, "other", end), { runs: 0, removed: 0, stripped: 0 }, "another turn's id");
  assert.deepEqual(await journal.compactTurn(s.id, "t0", end - 1), { runs: 0, removed: 0, stripped: 0 }, "a row that is not a turn_ended");
  assert.equal((await journal.eventsFrom(s.id, 0)).length, 12);
});

await test("a run past the size cap compacts into the same pieces the read cuts", async () => {
  const s = await owner();
  journal.append(s, { ev: "turn_started", turnId: "t0" } as unknown as ThreadEvent);
  const piece = "y".repeat(Math.ceil(REPLAY_CHUNK_BYTES * 0.6));
  for (let i = 0; i < 3; i += 1) journal.append(s, thought(piece));
  const ended = journal.append(s, { ev: "turn_ended", turnId: "t0", stopReason: "end_turn" } as unknown as ThreadEvent);
  const before = await replayed(s.id);
  assert.equal(before.length, 4, "turn_started, two pieces, turn_ended");
  assert.deepEqual(await journal.compactTurn(s.id, "t0", (ended as { seq: number }).seq), { runs: 2, removed: 1, stripped: 0 });
  assert.deepEqual(asData(await replayed(s.id)), asData(before));
});

await test("a subagent's chunks stay their own run through compaction", async () => {
  const s = await owner();
  journal.append(s, { ev: "turn_started", turnId: "t0" } as unknown as ThreadEvent);
  const child = (text: string) =>
    ({ ev: "update", sessionId: "sub-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } }) as unknown as ThreadEvent;
  journal.append(s, update("mine "));
  journal.append(s, update("too"));
  journal.append(s, child("child "));
  journal.append(s, child("says"));
  const ended = journal.append(s, { ev: "turn_ended", turnId: "t0", stopReason: "end_turn" } as unknown as ThreadEvent);
  await journal.compactTurn(s.id, "t0", (ended as { seq: number }).seq);
  const events = await replayed(s.id);
  assert.deepEqual(events.map(chunkText), ["", "mine too", "child says", ""]);
  assert.equal((events[2] as { sessionId?: string }).sessionId, "sub-1");
});

await test("the search index moves with the log", async () => {
  const s = await owner();
  const end = await mixedTurn(s, 0);
  assert.equal((await ftsRows(s.id)).filter((row) => row.text === "The" || row.text === "answer").length, 2, "one row a chunk, before");
  await journal.compactTurn(s.id, "t0", end);
  const rows = await ftsRows(s.id);
  assert.ok(rows.some((row) => row.text === "The answer is 42" && row.seq === 8), "one row the run, at its last seq");
  assert.ok(rows.some((row) => row.text === "Let me think" && row.seq === 3));
  assert.ok(!rows.some((row) => row.text === "answer"), "and the chunk rows are gone");
  assert.ok(rows.some((row) => row.text === "alone"), "a lone chunk keeps its own");
});

await test("a compaction does not run under a reader, and waits out none", async () => {
  const s = await owner();
  const end = await mixedTurn(s, 0);
  const release = await journal.holdRead(s.id);
  assert.equal(await journal.compactTurn(s.id, "t0", end), "busy");
  release();
  release(); // idempotent
  assert.deepEqual(await journal.compactTurn(s.id, "t0", end), { runs: 2, removed: 5, stripped: 0 });
});

await test("an unfinished replay holds compaction off until it is returned", async () => {
  const s = await owner();
  for (let i = 0; i < REPLAY_CHUNK_SIZE * 2; i += 1) journal.append(s, solid("z", `c${i}`));
  const end = await mixedTurn(s, 0);
  const frames = journal.replayFrames(s.id, 0, true);
  await frames.next(); // one page out, the rest still to come
  assert.equal(await journal.compactTurn(s.id, "t0", end), "busy");
  await frames.return(undefined as never);
  assert.notEqual(await journal.compactTurn(s.id, "t0", end), "busy");
});

await test("a cursor inside a compacted run is detected; one on its edge is not", async () => {
  const s = await owner();
  const end = await mixedTurn(s, 0); // thought run 1..3, message run 5..8
  assert.equal(await journal.cutsCompactedRun(s.id, 2), false, "nothing is compacted yet");
  await journal.compactTurn(s.id, "t0", end);
  assert.equal(await journal.cutsCompactedRun(s.id, 2), true, "mid-run: holds the head, the row holds it all");
  assert.equal(await journal.cutsCompactedRun(s.id, 3), true, "on the survivor itself");
  assert.equal(await journal.cutsCompactedRun(s.id, 1), false, "at the run's start, the row is all news");
  assert.equal(await journal.cutsCompactedRun(s.id, 4), false, "just past it");
  assert.equal(await journal.cutsCompactedRun(s.id, 6), true, "inside the second run");
  assert.deepEqual(
    (await replayed(s.id, 4)).map((e) => e.seq),
    [4, 8, 9, 10, 11],
    "a resume past a run reads the gap as a position",
  );
});

await test("an event carrying a NUL is journaled, not dropped", async () => {
  const s = await owner();
  journal.append(s, update("before\0after"));
  await journal.flush();
  const [back] = await journal.eventsFrom(s.id, 0);
  assert.ok(back, "the row landed — unscrubbed, Postgres refuses it with 22P05");
  assert.ok(!JSON.stringify(back).includes("\\u0000"), "and the NUL is gone");
});

await test("prune drops a log whose newest event predates the cutoff, never a live or a fresh one", async () => {
  const stale = await owner();
  const live = await owner();
  const fresh = await owner();
  const empty = await owner();
  for (const s of [stale, live, fresh]) journal.append(s, update("x"));
  await journal.flush();
  /* `at` is the write stamp, so age two of the logs by hand: the retention
     sweep reads it per thread, the newest row deciding. */
  const { inArray } = await import("drizzle-orm");
  await db.update(schema.sessionEvents).set({ at: 1_000 }).where(inArray(schema.sessionEvents.sessionId, [stale.id, live.id]));
  const dropped = await journal.prune(2_000, [live.id]);
  assert.ok(dropped.includes(stale.id), "the stale log is dropped");
  assert.ok(!dropped.includes(live.id), "a live thread's log is kept however old");
  assert.ok(!dropped.includes(fresh.id), "a log written after the cutoff is kept");
  assert.ok(!dropped.includes(empty.id), "a thread with no log is not stale");
  assert.equal((await journal.eventsFrom(stale.id, 0)).length, 0, "and its rows are gone");
  assert.equal((await journal.eventsFrom(live.id, 0)).length, 1);
});

/* ---- superseded tool-call bodies: a closed turn keeps only what the fold reads ---- */

/** A `tool_call_update` for one call; `content` is the large body, `status` the
    small part the fold keeps per row. */
const toolUpdate = (
  id: string,
  content: string | null,
  status = "in_progress",
  extra: Record<string, unknown> = {},
): ThreadEvent =>
  ({
    ev: "update",
    update: {
      sessionUpdate: "tool_call_update",
      toolCallId: id,
      status,
      ...(content === null
        ? {}
        : { content: [{ type: "diff", path: "a.txt", oldText: "", newText: content }] }),
      ...extra,
    },
  }) as unknown as ThreadEvent;

/** The update object of the row at `seq`, as the client's fold sees it. */
async function updateAt(sessionId: string, seq: number): Promise<{ update: Record<string, unknown> }> {
  const rows = await journal.eventsFrom(sessionId, seq, 1);
  return rows[0] as unknown as { update: Record<string, unknown> };
}

await test("compaction strips a tool_call_update body the next update for the call superseded", async () => {
  const s = await owner();
  journal.append(s, { ev: "turn_started", turnId: "t0" } as unknown as ThreadEvent);
  journal.append(s, toolUpdate("call-1", "first draft", "in_progress", { title: "Write a.txt" }) as ThreadEvent);
  journal.append(s, toolUpdate("call-1", "second draft", "in_progress") as ThreadEvent);
  journal.append(s, toolUpdate("call-1", null, "completed") as ThreadEvent);
  const ended = journal.append(s, { ev: "turn_ended", turnId: "t0", stopReason: "end_turn" } as unknown as ThreadEvent);
  const result = await journal.compactTurn(s.id, "t0", (ended as { seq: number }).seq);
  assert.deepEqual(result, { runs: 0, removed: 0, stripped: 1 }, "one superseded body, no chunk runs");
  // The earlier body is gone; the latest body, and every status/title, stays.
  const first = await updateAt(s.id, 1);
  assert.equal(first.update.content, undefined, "the superseded content was dropped");
  assert.equal(first.update.status, "in_progress", "its status stays");
  assert.equal(first.update.title, "Write a.txt", "and its title");
  const second = await updateAt(s.id, 2);
  assert.ok(Array.isArray(second.update.content), "the latest body before a content-less completion stays");
  assert.equal((second.update.content as { newText: string }[])[0].newText, "second draft");
  const last = await updateAt(s.id, 3);
  assert.equal(last.update.status, "completed");
  assert.equal(last.update.content, undefined, "the completion carried none and gains none");
  // Idempotent: a second compaction finds nothing left to strip.
  assert.deepEqual(await journal.compactTurn(s.id, "t0", (ended as { seq: number }).seq), { runs: 0, removed: 0, stripped: 0 });
});

await test("a superseded body is stripped only when a LATER update of the same call carries content", async () => {
  const s = await owner();
  journal.append(s, { ev: "turn_started", turnId: "t0" } as unknown as ThreadEvent);
  journal.append(s, toolUpdate("call-1", "only draft", "in_progress") as ThreadEvent);
  // A later row for another call, and a content-less completion for this one.
  journal.append(s, toolUpdate("call-2", "other", "in_progress") as ThreadEvent);
  journal.append(s, toolUpdate("call-1", null, "completed") as ThreadEvent);
  const ended = journal.append(s, { ev: "turn_ended", turnId: "t0", stopReason: "end_turn" } as unknown as ThreadEvent);
  assert.deepEqual(await journal.compactTurn(s.id, "t0", (ended as { seq: number }).seq), { runs: 0, removed: 0, stripped: 0 });
  assert.ok(Array.isArray((await updateAt(s.id, 1)).update.content), "the only body a call ever sent is kept");
});

await test("a body is stripped only inside its own closed turn", async () => {
  const s = await owner();
  journal.append(s, { ev: "turn_started", turnId: "t0" } as unknown as ThreadEvent);
  journal.append(s, toolUpdate("call-1", "early draft", "in_progress") as ThreadEvent);
  journal.append(s, { ev: "turn_ended", turnId: "t0", stopReason: "end_turn" } as unknown as ThreadEvent);
  journal.append(s, { ev: "turn_started", turnId: "t1" } as unknown as ThreadEvent);
  journal.append(s, toolUpdate("call-1", "later body", "in_progress") as ThreadEvent);
  const end1 = journal.append(s, { ev: "turn_ended", turnId: "t1", stopReason: "end_turn" } as unknown as ThreadEvent);
  await journal.compactTurn(s.id, "t1", (end1 as { seq: number }).seq);
  assert.ok(Array.isArray((await updateAt(s.id, 1)).update.content), "a later turn's update does not strip an earlier turn's body");
});

await test("compaction sweeps the gap after the previous turn's end", async () => {
  /* A workflow step mirrors its child's updates onto the parent's log between
     turns (no turn boundaries). A floor at this turn's start never reached
     them; the previous turn's end does. */
  const s = await owner();
  journal.append(s, { ev: "turn_started", turnId: "t0" } as unknown as ThreadEvent);
  journal.append(s, update("first answer"));
  journal.append(s, { ev: "turn_ended", turnId: "t0", stopReason: "end_turn" } as unknown as ThreadEvent);
  // Mirrored step chunks in the gap, carrying a child session id.
  const mirrored = (text: string) =>
    ({ ev: "update", sessionId: "child-1", update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text } } }) as unknown as ThreadEvent;
  for (let i = 0; i < 5; i += 1) journal.append(s, mirrored(`step thought ${i}`));
  journal.append(s, { ev: "turn_started", turnId: "t1" } as unknown as ThreadEvent);
  journal.append(s, update("second answer"));
  const ended = journal.append(s, { ev: "turn_ended", turnId: "t1", stopReason: "end_turn" } as unknown as ThreadEvent);
  const before = await replayed(s.id);
  const result = await journal.compactTurn(s.id, "t1", (ended as { seq: number }).seq);
  assert.notEqual(result, "busy");
  if (result === "busy") return;
  assert.equal(result.runs, 1, "the five mirrored chunks merge as one run");
  assert.equal(result.removed, 4, "the gap's run rows collapse to one");
  assert.deepEqual(asData(await replayed(s.id)), asData(before), "and the replay is unchanged");
  assert.equal((await journal.eventsFrom(s.id, 0)).filter((e) => (e as { sessionId?: string }).sessionId === "child-1").length, 1);
});

await test("the flush writes a batch in one statement and indexes its prose with it", async () => {
  const s = await owner();
  for (const piece of ["one", "two", "three"]) journal.append(s, update(piece));
  journal.append(s, solid("tool"));
  await journal.flush();
  const rows = await ftsRows(s.id);
  assert.deepEqual(rows.map((r) => r.text), ["one", "two", "three"], "every chunk's prose indexed, none dropped by batching");
  assert.equal((await journal.eventsFrom(s.id, 0)).length, 4);
});

await test("a rewind's truncation keeps every row before the cut, harness-written ones included", async () => {
  const s = await owner();
  const turn = (n: number, last: string) => {
    journal.append(s, { ev: "turn_started", turnId: `t${n}` } as unknown as ThreadEvent);
    journal.append(s, update(`answer ${n}`));
    journal.append(s, { ev: "turn_ended", turnId: `t${n}`, lastMessageId: last } as unknown as ThreadEvent);
  };
  turn(1, "m1");
  // A workflow beat between turns: written by the harness, not the agent's store.
  journal.append(s, { ev: "update", update: { sessionUpdate: "_daedalus/workflow_state", runId: "r1", paused: false } } as unknown as ThreadEvent);
  turn(2, "m2");
  turn(3, "m3");
  await journal.flush();
  const point = await journal.rewindPoint(s.id, "t3");
  assert.ok(point?.before, "t3 has a turn before it");
  journal.append(s, update("buffered after the cut")); // still in the write buffer
  await journal.truncateFrom(s, point.turnSeq);
  const kept = await journal.eventsFrom(s.id, 0);
  assert.ok(kept.every((e) => (e.seq ?? 0) < point.turnSeq), "nothing at or past the cut survives");
  assert.ok(kept.some((e) => JSON.stringify(e).includes("workflow_state")), "the workflow beat is kept");
  assert.equal(s.eventCount, point.turnSeq, "the counter restarts at the cut");
  assert.equal((await journal.rewindPoint(s.id, "t2"))?.before?.messageId, "m1", "an earlier turn can still be rewound");
  assert.equal((await journal.forkPoint(s.id, "t2"))?.messageId, "m2", "and branched");
  assert.equal(await journal.rewindPoint(s.id, "t3"), null, "the cut turn is gone");
  assert.ok((await ftsRows(s.id)).every((r) => !r.text.includes("answer 3")), "its search entries went with it");
});

await test("a rewind of a steered turn cuts at its first turn_started, not at a steer inside it", async () => {
  const s = await owner();
  const start = (turnId: string) => journal.append(s, { ev: "turn_started", turnId } as unknown as ThreadEvent) as JournaledEvent;
  start("a");
  journal.append(s, { ev: "turn_ended", turnId: "a", lastMessageId: "ma" } as unknown as ThreadEvent);
  const first = start("b");
  journal.append(s, solid("work"));
  start("b"); // a steer: the same turn, said again
  await journal.flush();
  /* Rewritten so the steer's row comes first in the heap: without an order the
     database is free to answer with either. */
  const { sql } = await import("drizzle-orm");
  await db.execute(sql`update session_events set at = at where session_id = ${s.id} and seq = ${first.seq}`);
  assert.deepEqual(await journal.rewindPoint(s.id, "b"), { turnSeq: first.seq, before: { messageId: "ma" } });
  assert.equal((await journal.forkPoint(s.id, "b"))?.turnSeq, first.seq);
});

await test("the first turn after a loaded conversation has something before it", async () => {
  const loaded = (sessionUpdate: string, messageId?: string, extra: object = {}): ThreadEvent =>
    ({ ev: "update", historyReplay: true, update: { sessionUpdate, content: { type: "text", text: "x" }, ...(messageId ? { messageId } : {}) }, ...extra }) as unknown as ThreadEvent;
  const branch = await owner();
  journal.append(branch, loaded("user_message_chunk", "u1"));
  journal.append(branch, loaded("agent_message_chunk", "m1"));
  journal.append(branch, loaded("agent_message_chunk", "child", { sessionId: "sub" }));
  const start = journal.append(branch, { ev: "turn_started", turnId: "t" } as unknown as ThreadEvent) as JournaledEvent;
  assert.deepEqual(await journal.rewindPoint(branch.id, "t"), { turnSeq: start.seq, before: { messageId: "m1" } }, "cut at the loaded conversation's own last message");

  const unnamed = await owner();
  journal.append(unnamed, loaded("user_message_chunk"));
  journal.append(unnamed, { ev: "turn_started", turnId: "t" } as unknown as ThreadEvent);
  assert.deepEqual((await journal.rewindPoint(unnamed.id, "t"))?.before, { messageId: null }, "no id to cut at is a refusal, never a start over");

  const fresh = await owner();
  journal.append(fresh, { ev: "turn_started", turnId: "t" } as unknown as ThreadEvent);
  assert.equal((await journal.rewindPoint(fresh.id, "t"))?.before, null, "a thread that began here still starts over");
});

await test("rows written while a truncation runs land after the cut, once", async () => {
  const s = await owner();
  for (let i = 0; i < 6; i += 1) journal.append(s, solid(`old ${i}`, `o${i}`));
  await journal.flush();
  journal.append(s, solid("old buffered", "ob"));
  const cut = journal.truncateFrom(s, 3);
  journal.append(s, solid("new 0", "n0")); // a workflow beat on the parent, mid-cut
  void journal.flush();
  await Promise.resolve();
  journal.append(s, solid("new 1", "n1"));
  await cut;
  journal.append(s, solid("new 2", "n2"));
  const rows = await journal.eventsFrom(s.id, 0);
  assert.deepEqual(rows.map((e) => e.seq), [0, 1, 2, 3, 4, 5]);
  const text = JSON.stringify(rows);
  for (const kept of ["new 0", "new 1", "new 2"]) assert.ok(text.includes(kept), `${kept} survives`);
  assert.ok(!text.includes("old 3") && !text.includes("old buffered"), "the discarded rows are gone");
  assert.equal(s.eventCount, 6);
});

/* ---- the newest part of a log, and the pages before it (session-window.ts) ---- */

const { SeamFinder } = await import("../src/session-window.js");
type SeamRow = import("../src/session-window.js").SeamRow;

const call = (id: string, child?: string): ThreadEvent =>
  ({ ev: "update", ...(child ? { sessionId: child } : {}), update: { sessionUpdate: "tool_call", toolCallId: id, title: id, status: "in_progress", rawInput: { path: "x".repeat(400) } } }) as unknown as ThreadEvent;
const result = (id: string, child?: string): ThreadEvent =>
  ({ ev: "update", ...(child ? { sessionId: child } : {}), update: { sessionUpdate: "tool_call_update", toolCallId: id, status: "completed", content: [{ type: "content", content: { type: "text", text: "y".repeat(2_000) } }] } }) as unknown as ThreadEvent;
const spawned = (id: string): ThreadEvent =>
  ({ ev: "update", update: { sessionUpdate: "subagent_update", sessionId: id, title: id, state: { state: "running" } } }) as unknown as ThreadEvent;
const settled = (id: string): ThreadEvent =>
  ({ ev: "update", update: { sessionUpdate: "subagent_update", sessionId: id, state: { state: "idle", stopReason: "end_turn" } } }) as unknown as ThreadEvent;

/** One turn that never says a second message: `steps` of prose, a call, its result and now and then a child. */
function work(s: JournalOwner, name: string, steps: number, end = true): void {
  journal.append(s, { ev: "turn_started", turnId: name, text: name } as unknown as ThreadEvent);
  for (let i = 0; i < steps; i += 1) {
    journal.append(s, update(`step ${i} `));
    journal.append(s, update("goes on"));
    journal.append(s, call(`${name}-${i}`));
    if (i % 7 === 3) {
      const child = `${name}-kid-${i}`;
      journal.append(s, spawned(child));
      journal.append(s, call(`${child}-a`, child));
      journal.append(s, result(`${name}-${i}`));
      journal.append(s, update("meanwhile"));
      journal.append(s, result(`${child}-a`, child));
      journal.append(s, settled(child));
    } else journal.append(s, result(`${name}-${i}`));
  }
  if (end) journal.append(s, { ev: "turn_ended", turnId: name, stopReason: "end_turn", durationMs: 5_000, usage: { inputTokens: 10, outputTokens: 1, totalTokens: 11 } } as unknown as ThreadEvent);
}

type Page = { from: number; head: JournaledEvent[]; frames: { events: JournaledEvent[] }[] };
const earlierPage = async (id: string, before: number, through?: number): Promise<Page> =>
  JSON.parse((await collect(journal.earlier(id, before, through))).join("")) as Page;

/** What an event is about, and what it begins. */
const names = (event: JournaledEvent): { begins: string[]; about: string[] } => {
  const e = event as { sessionId?: string; update?: Record<string, unknown> };
  const u = e.update ?? {};
  const about = e.sessionId ? [`child:${e.sessionId}`] : [];
  if (u.sessionUpdate === "tool_call") return { begins: [`call:${u.toolCallId}`], about };
  if (u.sessionUpdate === "tool_call_update") return { begins: [], about: [...about, `call:${u.toolCallId}`] };
  if (u.sessionUpdate === "subagent_update") return u.title ? { begins: [`child:${u.sessionId}`], about } : { begins: [], about: [...about, `child:${u.sessionId}`] };
  return { begins: [], about };
};

await test("a window and the pages before it are the whole log, once, and each stands on its own", async () => {
  const s = await owner();
  journal.append(s, { ev: "session_config", configOptions: [{ id: "model" }], modes: null } as unknown as ThreadEvent);
  journal.append(s, { ev: "update", update: { sessionUpdate: "available_commands_update", availableCommands: [{ name: "one" }] } } as unknown as ThreadEvent);
  work(s, "first", 260);
  journal.append(s, { ev: "session_config", canPause: true } as unknown as ThreadEvent);
  work(s, "second", 300, false);
  /* A run is merged per page of rows, so where it splits is not the log's. */
  const joined = (events: JournaledEvent[]): unknown[] =>
    events.reduce<{ about?: string; text: string }[]>((all, event) => {
      const kind = (event as { update?: { sessionUpdate?: string } }).update?.sessionUpdate;
      const last = all.at(-1);
      if (kind !== "agent_message_chunk") all.push({ text: JSON.stringify(event) });
      else if (last?.about === "words") last.text += chunkText(event);
      else all.push({ about: "words", text: chunkText(event) });
      return all;
    }, []);
  const whole = await replayed(s.id);

  const window = await journal.window(s.id, s.eventCount);
  assert.ok(window && window.from > 0, "a long log is cut");
  const parts = [{ from: window.from, events: await replayed(s.id, window.from) }];
  assert.ok(parts[0].events.length < whole.length / 3, `the window is a part (${parts[0].events.length} of ${whole.length})`);
  assert.deepEqual(
    window.head.map((event) => event.ev === "update" ? event.update.sessionUpdate : event.ev),
    ["session_config", "available_commands_update", "session_config", "turn_started"],
    "the settings, the commands and the message being answered, oldest first",
  );
  assert.equal((window.head.at(-1) as { turnId?: string }).turnId, "second");
  assert.equal(window.usage?.totalTokens, 11, "what the turns before it spent");
  assert.equal(window.durationMs, 5_000, "and how long they took");

  for (let from = window.from; from > 0; ) {
    const page = await earlierPage(s.id, from);
    assert.ok(page.from < from, "a page always makes progress");
    parts.unshift({ from: page.from, events: page.frames.flatMap((frame) => frame.events) });
    assert.ok(page.head.length <= 1 && page.head.every((event) => event.ev === "turn_started"));
    from = page.from;
  }
  assert.ok(parts.length > 3, `several pages (${parts.length})`);
  assert.deepEqual(joined(parts.flatMap((part) => part.events)), joined(whole), "nothing twice, nothing missing");
  for (const { from, events } of parts.slice(1)) assert.notEqual(chunkText(events[0]), "goes on", `the page at ${from} begins where the words do`);
  for (const { from, events } of parts) {
    const begun = new Set<string>();
    for (const event of events) {
      const { begins, about } = names(event);
      for (const name of about) assert.ok(begun.has(name), `${name} at ${event.seq} begins before the page at ${from}`);
      for (const name of begins) begun.add(name);
    }
  }
});

await test("a page asked to reach a turn holds it, and no more than it has to", async () => {
  const s = await owner();
  work(s, "one", 200);
  const wanted = s.eventCount;
  work(s, "two", 500);
  work(s, "three", 200);
  const window = await journal.window(s.id, s.eventCount);
  assert.ok(window && window.from > wanted);
  const page = await earlierPage(s.id, window.from, wanted);
  assert.equal(page.from, wanted, "cut at the turn itself, which is a seam");
  assert.equal(page.head.length, 0);
});

await test("what is said between two halves of a message does not make them two", () => {
  const row = (seq: number, update: string): SeamRow => ({
    seq, kind: "update", size: 100, update, about: null, reports: null, announces: false, appends: false, child: null, parentCall: null, parentChild: null,
  });
  const finder = new SeamFinder();
  const rows = Array.from({ length: 700 }, (_, i) => row(i, i % 7 === 6 ? "agent_thought_chunk" : i % 7 === 3 ? "usage_update" : "agent_message_chunk"));
  let cut: { from: number } | null = null;
  for (const r of rows.reverse()) if ((cut = finder.read(r))) break;
  assert.ok(cut && (cut.from % 7 === 0 || cut.from % 7 === 6), `${cut?.from}`);
});

await test("what is still at work where the log ends is told how it began", async () => {
  const s = await owner();
  journal.append(s, { ev: "turn_started", turnId: "t", text: "go" } as unknown as ThreadEvent);
  for (let i = 0; i < 40; i += 1) { journal.append(s, update(`before ${i}`)); journal.append(s, call(`b${i}`)); journal.append(s, result(`b${i}`)); }
  const child = journal.append(s, spawned("slow")) as JournaledEvent;
  for (let i = 0; i < 300; i += 1) { journal.append(s, update(`after ${i}`)); journal.append(s, call(`a${i}`)); journal.append(s, result(`a${i}`)); }
  const window = await journal.window(s.id, s.eventCount);
  assert.ok(window && window.from > child.seq, "a child that has run for long does not hold the window open");
  assert.deepEqual(window.head.map((event) => event.seq), [0, child.seq], "the message, and the child's own announcement");
  /* Kept up from here without reading the log again. */
  journal.append(s, settled("slow"));
  for (let i = 0; i < 120; i += 1) { journal.append(s, update(`then ${i}`)); journal.append(s, call(`d${i}`)); journal.append(s, result(`d${i}`)); }
  const later = await journal.window(s.id, s.eventCount);
  assert.deepEqual(later?.head.map((event) => event.seq), [0], "and is not once it has ended");
});

await test("a stretch with no place of its own is cut anyway, and carries what it is cut through", async () => {
  const s = await owner();
  journal.append(s, { ev: "turn_started", turnId: "t", text: "go" } as unknown as ThreadEvent);
  journal.append(s, call("launch"));
  for (const child of ["one", "two"]) journal.append(s, spawned(child));
  for (let i = 0; i < 900; i += 1) for (const child of ["one", "two"]) { journal.append(s, call(`${child}-${i}`, child)); journal.append(s, result(`${child}-${i}`, child)); }
  for (const child of ["one", "two"]) journal.append(s, settled(child));
  journal.append(s, result("launch"));
  const window = await journal.window(s.id, s.eventCount);
  assert.ok(window && window.from > 4, "silent for 1,800 calls, and still cut");
  assert.deepEqual(window.head.map((event) => event.seq), [0, 1, 2, 3], "the message, the call that launched them and both children");
  const page = await earlierPage(s.id, window.from);
  const events = page.frames.flatMap((frame) => frame.events);
  assert.ok(events.length < 1_200, `and so are the pages before it (${events.length})`);
  assert.ok(page.from === 0 || page.head.length >= 3, "each with its own");
});

await test("a short log has no window, and a rewind is not answered from what stood before it", async () => {
  const s = await owner();
  turn(s, 1, 5);
  assert.equal(await journal.window(s.id, s.eventCount), null);
  const said = (name: string) => ({ ev: "update", update: { sessionUpdate: "available_commands_update", availableCommands: [{ name }] } }) as unknown as ThreadEvent;
  journal.append(s, said("kept"));
  work(s, "a", 150);
  const cut = s.eventCount;
  work(s, "b", 60);
  journal.append(s, said("dropped"));
  work(s, "c", 60);
  await journal.window(s.id, s.eventCount);
  await journal.truncateFrom(s, cut);
  const head = JSON.stringify((await journal.window(s.id, s.eventCount))?.head);
  assert.ok(head.includes("kept") && !head.includes("dropped"), head);
});

await test("a cut is where words begin, never inside them, and falls back to a call when there are none", () => {
  const row = (seq: number, update: string | null, extra: Partial<SeamRow> = {}): SeamRow => ({
    seq, kind: update ? "update" : "turn_started", size: 100, update, about: null, reports: null, announces: false, appends: false, child: null, parentCall: null, parentChild: null, ...extra,
  });
  const cutOf = (rows: SeamRow[]) => {
    const finder = new SeamFinder();
    for (const r of [...rows].sort((a, b) => b.seq - a.seq)) {
      const cut = finder.read(r);
      if (cut !== null) return cut.from;
    }
    return 0;
  };
  const words = Array.from({ length: 400 }, (_, i) => row(i, i % 4 === 3 ? "agent_thought_chunk" : "agent_message_chunk"));
  assert.equal(cutOf(words) % 4, 0, "at the first chunk of a paragraph");
  const calls = Array.from({ length: 1_200 }, (_, i) => row(i, i % 2 ? "tool_call_update" : "tool_call", { about: `c${i >> 1}` }));
  assert.ok(cutOf(calls) > 0 && cutOf(calls) % 2 === 0, "a run of nothing but calls is cut at one");
  const plan = [...Array.from({ length: 300 }, (_, i) => row(i, i % 2 ? "agent_thought_chunk" : "agent_message_chunk")), row(300, "plan_update", { about: "p", appends: true })];
  plan[100] = row(100, "plan_update", { about: "p" });
  assert.ok(cutOf(plan) <= 100, "what is appended to a plan is kept with it");
});

console.log(`\n${passed} passed${failures.length ? `, ${failures.length} failed: ${failures.join(", ")}` : ""}`);
process.exit(failures.length ? 1 : 0);
