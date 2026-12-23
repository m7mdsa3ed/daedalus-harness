import { and, asc, desc, eq, gt, gte, inArray, lt, or, sql, type SQL } from "drizzle-orm";
import { db as defaultDb, scrubJson, sessionEvents as eventsTable, type Tx } from "./db/index.js";
import { deleteSearchIndex, indexEventRow, indexEventRows } from "./search.js";
import { WindowHead, windowStart, type Noted } from "./session-window.js";
import {
  REPLAY_CHUNK_BYTES,
  REPLAY_CHUNK_SIZE,
  TURN_TICK_REPLY,
  TURN_TICK_TEXT,
  type JournaledEvent,
  type ThreadEvent,
  type ThreadWindow,
  type TurnTick,
} from "./protocol.js";

/** The one thing an append needs from its session: identity and the monotonic
    seq counter it stamps from. `Session` satisfies it; the counter is mutated
    in place so the manager's copy is always the truth. */
export interface JournalOwner {
  id: string;
  eventCount: number;
}

type DbHandle = typeof defaultDb;

/** A settled turn as the journal has it (`SessionJournal.turnEnd`). */
export interface TurnEnd {
  error: string | null;
  /** The thread's own prose in the turn, trimmed. */
  text: string;
  tokens: number;
}

/**
 * The event-journal concern, on its own: the buffered writes, the reads that
 * flush first, the turn-boundary math and the replay framing. The manager owns
 * one instance and decides *when* — this class only knows the table.
 */
export class SessionJournal {
  private readonly head: WindowHead;

  constructor(private db: DbHandle = defaultDb) {
    this.head = new WindowHead(db);
  }

  /**
   * Journaled events not yet written to Postgres.
   *
   * The seq is assigned synchronously in `append` and the row is written a
   * tick later, which is safe because nothing reads the log through anything but
   * `flush` first — and worth doing because a streaming turn is thousands
   * of events. One INSERT each is one transaction each: cheap individually,
   * but the surrounding work (building the statement, serializing the
   * payload) is per-event too, and a turn's worth of it lands on the same tick
   * as the fan-out the browser is waiting for. Batched, a turn is a handful of
   * commits and the serialization happens off the emit path.
   *
   * The exposure is one tick of events on a hard crash. That was always the
   * bargain, and the journal is a cache for reading, not the conversation — the
   * agent still has that, and a revive re-reads it.
   */
  private pendingWrites: (typeof eventsTable.$inferInsert)[] = [];
  private flushScheduled = false;
  /**
   * The flush currently in the air, or null.
   *
   * The driver is asynchronous now, so two flushes can overlap where the
   * SQLite one could not: a read's `await this.flush()` lands on the same tick
   * as the `setImmediate` one an append scheduled, and both take the same rows
   * off `pendingWrites`. Chaining on this makes the second wait for the first
   * — which is also what makes `await flush()` mean what every reader below
   * assumes it means: *the log is written*, not *a write has started*.
   */
  private flushing: Promise<void> | null = null;
  /** Sessions whose log is being truncated: their buffered rows wait for the
      delete, or it would take rows written after the cut (`truncateFrom`). */
  private readonly cutting = new Set<string>();

  /** Append one event to the session's log and stamp it with its seq. */
  append(session: JournalOwner, event: ThreadEvent): ThreadEvent {
    const seq = session.eventCount++;
    const stamped = { ...event, seq, ...((event.ev === "update" || event.ev === "turn_started") && { at: Date.now() }) } as ThreadEvent;
    /* Postgres cannot represent a NUL in `text` or inside a `jsonb` string
       (22P05), and a transcript quoting code carries them as data - a NUL
       separator in a tool result is enough. Unscrubbed, the insert throws, the
       batch rolls back and the row-by-row retry drops the event: the turn plays
       on screen and is gone on reload. Scrubbed here rather than at the insert
       so the search index, built from this same payload, is clean too; the
       peers' copy keeps the character, because JSON over a socket can carry it.

       The test is `scrubJson`'s own and never `includes("\\0")`: once
       serialised the character is the six-character escape, not a NUL byte, and
       only the former is what reaches the driver. */
    const raw = JSON.stringify(stamped);
    const clean = scrubJson(raw);
    this.pendingWrites.push({
      sessionId: session.id,
      seq,
      kind: event.ev,
      payload: clean === raw ? stamped : (JSON.parse(clean) as ThreadEvent),
      at: Date.now(),
    });
    this.head.note(session.id, stamped as Noted);
    if (!this.flushScheduled) {
      this.flushScheduled = true;
      setImmediate(() => void this.flush()).unref();
    }
    return stamped;
  }

  /**
   * Land the buffered rows. Called before every read of the log and before every
   * delete from it, so no caller can observe a journal that is missing its most
   * recent events — and on the next tick after an append, so an idle server is
   * never holding one.
   */
  flush(): Promise<void> {
    this.flushScheduled = false;
    const previous = this.flushing ?? Promise.resolve();
    const next = previous.then(() => this.flushOnce());
    this.flushing = next;
    // Whoever finishes last clears the chain, so an idle journal is not holding
    // a settled promise for the life of the process.
    void next.finally(() => {
      if (this.flushing === next) this.flushing = null;
    });
    return next;
  }

  private async flushOnce(): Promise<void> {
    const rows = this.pendingWrites.filter((row) => !this.cutting.has(row.sessionId));
    if (rows.length === 0) return;
    this.pendingWrites = this.pendingWrites.filter((row) => this.cutting.has(row.sessionId));
    try {
      await this.db.transaction(async (tx) => {
        /* One multi-row insert for the batch and one for its prose. A turn is
           thousands of events buffered across a few flushes, and one INSERT
           each was a round trip each — the whole reason the buffer exists. */
        await tx.insert(eventsTable).values(rows);
        // The search index rides the same commit: a streaming turn indexes
        // at the flush cadence, and a rolled-back event indexes nothing.
        await indexEventRows(tx, rows);
      });
    } catch {
      /* One bad row must not cost every other thread its tick. A batch is a
         transaction, so a single failure rolls the whole thing back — and the
         rows in it belong to whatever threads happened to be streaming at the
         same moment, which is the wrong blast radius for a fault that is always
         about one session. The usual cause is a thread purged between the
         append and this flush: its rows went with it (the foreign key cascades)
         and nothing is owed an error, because the log they belonged to no
         longer exists. So retry row by row and report only what actually fails.
         A throw here would be an uncaught exception — this runs on a
         setImmediate, with no caller to catch it. */
      for (const row of rows) {
        try {
          await this.db.insert(eventsTable).values(row);
          // Only after the event landed — a row refused above (its session
          // purged between append and flush) must not leave an index orphan,
          // since the index table has no foreign key to cascade it away.
          await indexEventRow(this.db, row);
        } catch (error) {
          console.error(
            `[journal] dropped event ${row.seq} of session ${row.sessionId.slice(0, 8)}`,
            error,
          );
        }
      }
    }
  }

  /** Attachment refs from the turn boundaries, in conversation order. Used
      before a load clears the journal so restored user chunks can retain their
      attachment chips without copying the whole event log into memory. */
  async turnAttachments(
    sessionId: string,
  ): Promise<{ text: string; attachments: NonNullable<Extract<ThreadEvent, { ev: "turn_started" }>["attachments"]> }[]> {
    await this.flush();
    const rows = await this.db
      .select({ payload: eventsTable.payload })
      .from(eventsTable)
      .where(and(
        eq(eventsTable.sessionId, sessionId),
        or(
          eq(eventsTable.kind, "turn_started"),
          sql`${eventsTable.payload}->>'historyAttachments' is not null`,
        ),
      ))
      .orderBy(asc(eventsTable.seq));
    const turns: { text: string; attachments: NonNullable<Extract<ThreadEvent, { ev: "turn_started" }>["attachments"]> }[] = [];
    for (const row of rows) {
      const event = row.payload as JournaledEvent;
      if (event.ev === "turn_started") {
        turns.push({ text: event.text, attachments: event.attachments ?? [] });
      } else if (
        event.ev === "update" &&
        event.update.sessionUpdate === "user_message_chunk" &&
        event.historyAttachments?.length
      ) {
        const text = event.historyText ?? (event.update.content.type === "text" ? event.update.content.text : "");
        if (text && !turns.some((turn) => turn.text === text && turn.attachments.length > 0)) {
          turns.push({ text, attachments: event.historyAttachments });
        }
      }
    }
    return turns;
  }

  /** Up to `limit` events from seq `from` on, in order. A range scan on
      (session_id, seq). Parsed — the replay path deliberately does not use this; see
      `replayFrames`. */
  async eventsFrom(sessionId: string, from: number, limit?: number): Promise<JournaledEvent[]> {
    await this.flush();
    const query = this.db
      .select({ payload: eventsTable.payload })
      .from(eventsTable)
      .where(and(eq(eventsTable.sessionId, sessionId), gte(eventsTable.seq, from)))
      .orderBy(asc(eventsTable.seq));
    const rows = limit === undefined ? await query : await query.limit(limit);
    return rows.map((row) => row.payload as JournaledEvent);
  }

  /* ---- coalescing ---- */

  /**
   * A journaled event that is one delta of a streamed run: an
   * `agent_message_chunk` or `agent_thought_chunk` carrying text.
   *
   * These are the rows a replay is made of and almost none of its meaning. A
   * model streams its reasoning a few characters at a time, and every delta is
   * journaled as a whole event — on this install's largest thread, one turn is
   * 81,686 thought chunks holding 0.33MB of text inside 15.1MB of envelope, an
   * average of 4.1 characters each. The client folds every one of them back
   * into the single item they came from (`appendText`), so the entire cost is
   * paid to rebuild something the log already knows the shape of.
   */
  private static readonly RUN_CHUNK = sql`kind = 'update'
      and payload->'update'->>'sessionUpdate' in ('agent_message_chunk', 'agent_thought_chunk')
      and payload->'update'->'content'->>'type' = 'text'`;

  /**
   * What makes two chunks the same run: everything about the event except what
   * the journal itself added to it — `seq` and `at` — and the text.
   *
   * **`at` belongs on that list for the same reason `seq` does, and it is the
   * one that was missed.** It is the write stamp `append` puts on every row, so
   * of course it differs between two chunks; left in the signature it made
   * every chunk its own run, and a real streamed run — one chunk per
   * millisecond at best — stopped merging the moment a chunk landed in the next
   * millisecond. Which is all of them. The run is identical apart from the text
   * and the clock it was written at, and nothing else may enter this.
   *
   * Spelled as three fragments rather than a list of fields because the list is
   * the thing that goes stale — a runtime that starts sending a new key on a
   * chunk (`messageId` was one, `_meta` another) would otherwise merge two
   * chunks that differ in it. Each fragment serializes only what is left after
   * the text is removed, so the comparison never touches the bytes it exists to
   * avoid moving: the top level minus `seq`, `at` and `update` (`ev`,
   * `historyReplay`, a subagent's `sessionId`), the update minus its content
   * (`sessionUpdate`, `messageId`, `_meta`), and the content minus its text
   * (`type`, `annotations`, its own `_meta`).
   */
  private static readonly RUN_SIGNATURE = sql`(payload - 'seq' - 'at' - 'update')::text
      || ((payload->'update') - 'content')::text
      || ((payload->'update'->'content') - 'text')::text`;

  /**
   * One page of the log, with each run of streamed chunks merged into the one
   * event it draws.
   *
   * The merge is computed per request from rows nothing has touched, which is
   * the whole reason it is done here and not at `append`. A journal that
   * merged on the way in would have to answer a socket resuming *inside* a run
   * — the cursor is an event count, and a merged row is one row for many of
   * them — and every way of answering that either loses the tail of the run or
   * repeats its head. Reading from `from` forward, a resume simply merges what
   * it is asking for: the run is cut where the cursor is, exactly.
   *
   * Postgres decides the boundaries (`lag` over the signature), so the only
   * rows that ship their envelope are the ones that open a run and the ones
   * that are not runs at all — the rest send their text and 32 bytes of
   * comparison. On that same thread the page goes from 17.9MB to 1.3MB, and
   * from 82,978 events to 282: the transcript is identical, and it is the
   * client's `JSON.parse` and 82,978 reducer folds that stop happening.
   */
  private async coalescedPage(
    sessionId: string,
    from: number,
    limit: number,
    to?: number,
  ): Promise<{ rows: number; lastSeq: number; bytes: number; events: string[] }> {
    const page = await this.db.execute<{ seq: number; at: string | null; txt: string | null; body: string | null }>(sql`
      select seq, at, txt,
             /* The envelope, and only where one is needed: a row that is not a
                chunk at all, or the first chunk of a run. A continuation ships
                its text alone. The case is out here, past the subquery, so the
                cast a replay used to pay for on every row is evaluated only for
                the few hundred that are actually sent. */
             case when sig is null or sig is distinct from lag(sig) over (order by seq)
                  then (payload - 'compactedFrom')::text end as body
        from (
          select seq, payload,
                 /* The row's own stamp, read off the payload rather than the
                    at column: the column is defaulted to 0 on every row that
                    predates it, while a payload only carries at when it was
                    written with one. Read, never sent — what ships is the run's
                    end, stamped on the merged event below. */
                 payload->>'at' as at,
                 case when ${SessionJournal.RUN_CHUNK} then ${SessionJournal.RUN_SIGNATURE} end as sig,
                 case when ${SessionJournal.RUN_CHUNK} then payload->'update'->'content'->>'text' end as txt
            from session_events
           where session_id = ${sessionId} and seq >= ${from}
                 ${to === undefined ? sql.empty() : sql`and seq < ${to}`}
           order by seq
           limit ${limit}
        ) chunks
       order by seq
    `);

    const events: string[] = [];
    let bytes = 0;
    /* The open run's head, still parsed, and the text it has collected. Held
       apart from `template` so a run that hits the size cap can be closed and
       reopened from the same envelope — its continuations carry no envelope of
       their own and would otherwise have nothing to be folded into. */
    let run: { head: JournaledEvent; texts: string[]; lastSeq: number; lastAt: string | null; size: number } | null = null;
    let template: string | null = null;
    const close = () => {
      if (!run) return;
      /* The merged event stands at the seq of its LAST chunk, because the
         client advances its cursor to `seq + 1` and everything up to that seq
         is now in this event. Stamping the run's first seq would make a
         reconnect ask for chunks it already holds. */
      const head = run.head as JournaledEvent & { seq: number; update: { content: { text: string } } };
      /* Whether this event stands for more than the one row it was built from.
         A run of one is left exactly as the log wrote it, which is what keeps
         the read's one rule honest — a replay is the log, up to the merge — and
         only a merge has something to add. */
      const merged = run.lastSeq !== head.seq;
      head.seq = run.lastSeq;
      /* And it carries where the run ENDED, which the head's own `at` cannot
         say: `at` is the head row's stamp — when the run began — and the
         chunks that continue it carry no envelope of their own for the client
         to read an end off. A step's length is the gap between the two, and
         only the read that merged the run knows it. */
      if (merged && run.lastAt !== null) (head as { endAt?: number }).endAt = Number(run.lastAt);
      head.update.content.text = run.texts.join("");
      events.push(JSON.stringify(head));
      run = null;
    };
    for (const row of page.rows) {
      if (row.body !== null) bytes += row.body.length;
      if (row.txt !== null) bytes += row.txt.length;
      // Not a chunk: it ends whatever run was open and goes out as it is.
      if (row.txt === null) {
        close();
        template = null;
        if (row.body !== null) events.push(row.body);
        continue;
      }
      // A chunk carrying an envelope opens a run; one without continues the
      // open one, or reopens the template a size cut just closed.
      if (row.body !== null) {
        close();
        template = row.body;
      }
      if (!run) {
        if (template === null) continue; // unreachable: a page's first row always ships a body
        run = { head: JSON.parse(template) as JournaledEvent, texts: [], lastSeq: row.seq, lastAt: row.at, size: 0 };
      }
      run.texts.push(row.txt);
      run.lastSeq = row.seq;
      if (row.at !== null) run.lastAt = row.at;
      run.size += row.txt.length;
      /* A run is still bounded. A turn that thinks for an hour is one item on
         screen either way, but it must not become one string this process
         holds whole, and a frame is cut on this budget anyway. */
      if (run.size >= REPLAY_CHUNK_BYTES) close();
    }
    close();
    /* Where the page stopped, as a position in the log rather than a count of
       rows: seq is a position, and a log is not promised to be contiguous (a
       compacted turn keeps only the last seq of each run). -1 on an empty page. */
    const lastSeq = page.rows.length > 0 ? Number(page.rows[page.rows.length - 1].seq) : -1;
    return { rows: page.rows.length, lastSeq, bytes, events };
  }

  /**
   * The replay, as frames ready to put on a socket.
   *
   * Three things are deliberate here. Runs of streamed chunks are **merged**
   * into the event they draw (`coalescedPage`) — the transcript is the same and
   * the wire is two orders of magnitude smaller. Everything else comes back as
   * **text**, not as parsed objects: the payload column already holds exactly
   * the JSON the browser needs, so parsing it to re-serialize it once per peer
   * is work with no reader. And the scan is **paged**, so a long thread's
   * replay is bounded by a page rather than by the thread — `.all()` over the
   * whole range put the entire transcript in memory at attach time, which is
   * the cost the table was introduced to remove, merely moved from
   * steady-state to connect-time.
   *
   * A frame is cut on whichever budget runs out first, count or bytes. Bytes is
   * the one that matters for a thread full of terminal output or large diffs;
   * count is what keeps a chatty-but-small thread from being one frame.
   */
  async *replayFrames(
    sessionId: string,
    from: number,
    batch: boolean,
    to?: number,
    /** The caller already holds a read on this log (`holdRead`) — taken before
        it decided `from`, so no compaction can land between that decision and
        this replay. Not re-taken: a second hold queued behind a waiting
        compaction would wait on the first, which waits on this. */
    held = false,
  ): AsyncGenerator<string> {
    await this.flush();
    /* Held for the whole replay, not per page: a compaction landing between
       two pages would leave the second page's cursor inside a run the first
       page already sent the head of (`compactTurn`). */
    const release = held ? () => {} : await this.holdRead(sessionId);
    try {
      yield* this.replayPages(sessionId, from, batch, to);
    } finally {
      release();
    }
  }

  /**
   * The newest part of a log, for a client that asked for no more than that
   * (`session-window.ts`): where it begins, and what it has to be told because it
   * was said before. Null when the part is the whole. The caller holds a read
   * (`holdRead`) from here to the end of the replay.
   */
  async window(sessionId: string, to: number): Promise<({ from: number } & ThreadWindow) | null> {
    await this.flush();
    const cut = await windowStart(this.db, sessionId, to, { going: await this.head.going(sessionId) });
    return cut.from === 0 ? null : { from: cut.from, ...(await this.head.read(sessionId, cut)) };
  }

  /** The page that ends at `before`, and goes back at least `through` when that is
      named, as the pieces of one JSON document. */
  async *earlier(sessionId: string, before: number, through?: number): AsyncGenerator<string> {
    await this.flush();
    const release = await this.holdRead(sessionId);
    try {
      const { from, owed } = await windowStart(this.db, sessionId, before, { through });
      const head = from === 0 ? [] : await this.head.standIns(sessionId, { from, owed });
      yield `{"from":${from},"head":${JSON.stringify(head)},"frames":[`;
      let first = true;
      for await (const frame of this.replayPages(sessionId, from, true, before)) {
        yield first ? frame : `,${frame}`;
        first = false;
      }
      yield "]}";
    } finally {
      release();
    }
  }

  private async *replayPages(
    sessionId: string,
    from: number,
    batch: boolean,
    to?: number,
  ): AsyncGenerator<string> {
    let cursor = from;
    let frame: string[] = [];
    let bytes = 0;
    /* How many rows to ask Postgres for at a time. It starts at the frame's own
       count budget and then follows what the thread turns out to be made of:
       the frame cut already knows a page of events can be worth far more than
       `REPLAY_CHUNK_BYTES`, and the DB page — which is where the memory
       actually lands — was the one place that still counted only rows. Five
       hundred rows of streamed text is a page worth two frames; five hundred
       rows of terminal output is 25MB fetched to emit five frames of five, and
       the peak the paging exists to bound is back. So each page is sized from
       the last one's average row: enough rows for about two frames' worth of
       bytes, never fewer than a handful (a single enormous event must still
       make progress) and never more than the count budget. */
    let pageSize = REPLAY_CHUNK_SIZE;
    const cut = function* (): Generator<string> {
      if (frame.length === 0) return;
      yield `{"ev":"replay","events":[${frame.join(",")}]}`;
      frame = [];
      bytes = 0;
    };
    for (;;) {
      /* `to` bounds the replay to the range the `attached` event named, so the
         events a turn journals *while* the archive is going out are left to
         reach the peer as the live events they are (see `Peer.pending`) instead
         of being sent twice — once by this trailing page and once by the
         buffer. Unbounded when the caller names none. */
      if (to !== undefined && cursor >= to) break;
      const limit = pageSize;
      /* Rows in, events out — a page of chunk deltas comes back as the handful
         of events it draws, and everything else comes back as the text it is
         stored as (`coalescedPage`). The cursor moves to the seq after the last
         row read, never by the row count: seq is a position in the log, and a
         log with gaps in it would make a count walk back over rows already sent.
         The `to` bound is applied in the query for the same reason — a row limit
         derived from `to - cursor` overshoots `to` across a gap. */
      const page = await this.coalescedPage(sessionId, cursor, limit, to);
      if (page.rows === 0) break;
      cursor = page.lastSeq + 1;
      pageSize = Math.max(
        8,
        Math.min(REPLAY_CHUNK_SIZE, Math.ceil((2 * REPLAY_CHUNK_BYTES) / Math.max(1, page.bytes / page.rows))),
      );
      for (const event of page.events) {
        // A client that did not ask for bulk gets the events one at a time; it
        // would drop a `replay` frame it does not know, and `caught_up` rides
        // inside that frame, so the thread would never finish connecting.
        if (!batch) {
          yield event;
          continue;
        }
        if (frame.length >= REPLAY_CHUNK_SIZE || bytes + event.length > REPLAY_CHUNK_BYTES) {
          yield* cut();
        }
        frame.push(event);
        bytes += event.length;
      }
      // Short page: the range is exhausted. Compared against the limit that was
      // actually used, not the constant — the page size moves now.
      if (page.rows < limit) break;
    }
    yield* cut();
  }

  /**
   * Every turn the log holds, oldest first, with preview excerpts — the
   * thread's table of contents, carried on `attached` so the turn rail can
   * draw all its ticks without paging history in first.
   *
   * One scan, and only over the rows that can contribute: the tool calls,
   * diffs and terminal pages that make a replay heavy are refused by the SQL
   * below and never reach this process. Reply text stops accumulating per turn
   * once the excerpt is full, so a build-log turn costs its prefix, not its
   * megabytes. A subagent's chunks carry the
   * child's session id on the event and are skipped — the rail counts the
   * thread's own answers, the way it skips `parentId` items client-side.
   */
  async turnTicks(sessionId: string): Promise<TurnTick[]> {
    await this.flush();
    const rows = await this.db
      .select({ payload: eventsTable.payload })
      .from(eventsTable)
      .where(
        and(
          eq(eventsTable.sessionId, sessionId),
          /* The only `update` this reads is an `agent_message_chunk`, and on a
             long thread it is one row in a hundred — the rest are tool calls,
             diffs and terminal pages, fetched whole and JSON.parsed here only
             to be dropped by the loop below. The `like` is a superset of what
             the loop keeps (every chunk names the discriminant in its payload)
             and it is decided inside Postgres, over bytes, instead of in V8 over
             objects: on this install's largest thread it is 1.2k rows in place
             of 97k, and ~50ms in place of ~300ms of the attach. Everything the
             loop refuses — a subagent's chunks, a non-text content block — it
             still refuses, because the filter only ever removes rows the loop
             was going to remove too. */
          or(
            eq(eventsTable.kind, "turn_started"),
            and(
              eq(eventsTable.kind, "update"),
              /* The jsonb extraction, not a `payload::text` cast: the cast
                 serialised every row of the thread just to substring-match it.
                 Spelled to match `session_events_agent_chunks`' predicate so
                 the planner can use the partial index. */
              sql`${eventsTable.payload}->'update'->>'sessionUpdate' = 'agent_message_chunk'`,
            ),
          ),
        ),
      )
      .orderBy(asc(eventsTable.seq));
    const ticks: TurnTick[] = [];
    for (const row of rows) {
      const event = row.payload as JournaledEvent;
      if (event.ev === "turn_started") {
        ticks.push({
          turnId: event.turnId,
          seq: event.seq,
          text: (event.text ?? "").slice(0, TURN_TICK_TEXT),
          reply: "",
        });
      } else if (event.ev === "update" && ticks.length > 0) {
        if (event.sessionId) continue;
        const update = event.update as {
          sessionUpdate?: string;
          content?: { type?: string; text?: string };
        };
        if (update.sessionUpdate !== "agent_message_chunk" || update.content?.type !== "text") continue;
        const tick = ticks[ticks.length - 1];
        if (tick.reply.length >= TURN_TICK_REPLY) continue;
        const piece = update.content.text ?? "";
        tick.reply = (tick.reply ? `${tick.reply}\n${piece}` : piece).slice(0, TURN_TICK_REPLY);
      }
    }
    return ticks;
  }

  /**
   * A turn's end as the journal has it: its error, its tokens and the thread's
   * own prose between its `turn_started` and `turn_ended`, up to `maxChars`.
   * Null when no `turn_ended` was journaled for it. For a caller that was not
   * listening when the turn ran: a turn that ended, or began, under a server
   * that has since restarted. A subagent's chunks carry the child's session id
   * and are skipped, as everywhere else.
   */
  async turnEnd(sessionId: string, turnId: string, maxChars: number): Promise<TurnEnd | null> {
    await this.flush();
    const bound = (kind: "turn_started" | "turn_ended") =>
      this.db
        .select({ seq: eventsTable.seq, payload: eventsTable.payload })
        .from(eventsTable)
        .where(and(eq(eventsTable.sessionId, sessionId), eq(eventsTable.kind, kind), sql`${eventsTable.payload}->>'turnId' = ${turnId}`))
        .limit(1);
    const [[end], [start]] = await Promise.all([bound("turn_ended"), bound("turn_started")]);
    if (!end) return null;
    const p = end.payload as { error?: { message?: string }; usage?: { totalTokens?: number } | null };
    const rows = await this.db
      .select({ payload: eventsTable.payload })
      .from(eventsTable)
      .where(and(
        eq(eventsTable.sessionId, sessionId),
        eq(eventsTable.kind, "update"),
        gt(eventsTable.seq, start?.seq ?? -1),
        lt(eventsTable.seq, end.seq),
        /* The same narrowing `turnTicks` does: only an own agent message chunk
           with text can contribute to the answer, and most rows of a long turn
           are tool calls and diffs. Decided in Postgres so they never reach V8. */
        sql`${eventsTable.payload}->'update'->>'sessionUpdate' = 'agent_message_chunk'`,
        sql`${eventsTable.payload}->'update'->'content'->>'type' = 'text'`,
        sql`${eventsTable.payload}->>'sessionId' is null`,
      ))
      .orderBy(asc(eventsTable.seq));
    let text = "";
    for (const { payload } of rows) {
      const e = payload as { sessionId?: string; update?: { sessionUpdate?: string; content?: { type?: string; text?: string } } };
      if (e.sessionId || e.update?.sessionUpdate !== "agent_message_chunk" || e.update.content?.type !== "text") continue;
      if (text.length < maxChars) text += e.update.content.text ?? "";
    }
    return { error: p.error?.message ?? null, text: text.trim(), tokens: p.usage?.totalTokens ?? 0 };
  }

  /* ---- rewind ---- */

  /**
   * What a rewind TO `turnId` needs: the seq where that turn's own
   * `turn_started` sits, and — from the turn immediately before it, if any —
   * the ACP messageId a conversation fork should cut at.
   *
   * The messageId is read off the earlier turn's `turn_ended`
   * (`lastMessageId`, the last content chunk that turn produced), because the
   * two fork-point dialects this serves both cut *inclusive* of the id they
   * are given — Claude up to the message, Codex up to its turn — so forking at
   * the previous turn's last id is what leaves the previous turn in and the
   * target turn out. `before: null` means `turnId` is the thread's very first
   * turn, with no loaded conversation in front of it either (`loadedBefore`): there is nothing to fork from, and a rewind there means starting
   * over, not forking. A `before` whose `messageId` is null is a real answer
   * too — the earlier turn predates the field, or never produced an assistant
   * chunk — and the caller refuses on it rather than forking at nothing.
   *
   * Null on the whole call: no such turn in this log (the route answers 404).
   * The `turnId` is inside the payload, not a column, so the lookups reach it
   * with `->>` — turn boundaries are the one place a value other than
   * `seq`/`kind` has to be queried, and the table has no index worth adding an
   * expression index for at a rate of one rewind per click.
   */
  async rewindPoint(
    sessionId: string,
    turnId: string,
  ): Promise<{ turnSeq: number; before: { messageId: string | null } | null } | null> {
    await this.flush();
    const [started] = await this.db
      .select({ seq: eventsTable.seq })
      .from(eventsTable)
      .where(
        and(
          eq(eventsTable.sessionId, sessionId),
          eq(eventsTable.kind, "turn_started"),
          sql`${eventsTable.payload}->>'turnId' = ${turnId}`,
        ),
      )
      // A steer says the running turn's id again; the turn begins at the first.
      .orderBy(asc(eventsTable.seq))
      .limit(1);
    const turnSeq = started?.seq;
    if (turnSeq === undefined) return null;
    const [prev] = await this.db
      .select({ payload: eventsTable.payload })
      .from(eventsTable)
      .where(
        and(
          eq(eventsTable.sessionId, sessionId),
          eq(eventsTable.kind, "turn_started"),
          lt(eventsTable.seq, turnSeq),
        ),
      )
      .orderBy(desc(eventsTable.seq))
      .limit(1);
    if (!prev) return { turnSeq, before: await this.loadedBefore(sessionId, turnSeq) };
    const prevTurnId = (prev.payload as { turnId?: string } | null)?.turnId;
    if (!prevTurnId) return { turnSeq, before: { messageId: null } };
    const [ended] = await this.db
      .select({ payload: eventsTable.payload })
      .from(eventsTable)
      .where(
        and(
          eq(eventsTable.sessionId, sessionId),
          eq(eventsTable.kind, "turn_ended"),
          sql`${eventsTable.payload}->>'turnId' = ${prevTurnId}`,
        ),
      );
    const lastMessageId = (ended?.payload as { lastMessageId?: string } | null)?.lastMessageId;
    return { turnSeq, before: { messageId: lastMessageId ?? null } };
  }

  /**
   * What stands before a log's first `turn_started`, for a thread that did not
   * begin here: a branch, an import, or a log a `session/load` refilled holds
   * its conversation as replayed updates with no turn boundaries. Null only
   * when there is none — read as "the very first turn", such a thread's rewind
   * started the agent over and dropped everything it had been handed. The cut
   * is the last message the load named; none named is a refusal.
   */
  private async loadedBefore(sessionId: string, turnSeq: number): Promise<{ messageId: string | null } | null> {
    const kind = sql`${eventsTable.payload}->'update'->>'sessionUpdate'`;
    const messageId = sql<string | null>`${eventsTable.payload}->'update'->>'messageId'`;
    const [last] = await this.db
      .select({ messageId: sql<string | null>`case when ${kind} <> 'user_message_chunk' then ${messageId} end` })
      .from(eventsTable)
      .where(
        and(
          eq(eventsTable.sessionId, sessionId),
          eq(eventsTable.kind, "update"),
          lt(eventsTable.seq, turnSeq),
          sql`${eventsTable.payload}->>'historyReplay' = 'true'`,
          sql`${eventsTable.payload}->>'sessionId' is null`,
          sql`${kind} in ('user_message_chunk', 'agent_message_chunk', 'agent_thought_chunk')`,
        ),
      )
      .orderBy(sql`(${kind} <> 'user_message_chunk' and ${messageId} is not null) desc`, desc(eventsTable.seq))
      .limit(1);
    return last ? { messageId: last.messageId } : null;
  }

  /* ---- fork ---- */

  /**
   * What a fork AT `turnId` needs: the ACP messageId that turn's own
   * `turn_ended` recorded, or null when it recorded none.
   *
   * The mirror image of `rewindPoint`, and the difference is the whole point:
   * a rewind *discards* `turnId`, so it cuts at the messageId of the turn
   * *before* it; a fork *keeps* `turnId` — the branch carries turns 1..N
   * inclusive — so it cuts at the turn's own last id. Both fork-point dialects
   * cut inclusive of the id they are given, which is what makes the same
   * extension serve both.
   *
   * A null messageId is a real answer — the turn predates the field, or ended
   * without ever producing an assistant chunk — and the caller refuses on it
   * rather than forking at nothing. Null on the whole call: no such turn.
   */
  async forkPoint(
    sessionId: string,
    turnId: string,
  ): Promise<{ turnSeq: number; messageId: string | null } | null> {
    await this.flush();
    const [started] = await this.db
      .select({ seq: eventsTable.seq })
      .from(eventsTable)
      .where(
        and(
          eq(eventsTable.sessionId, sessionId),
          eq(eventsTable.kind, "turn_started"),
          sql`${eventsTable.payload}->>'turnId' = ${turnId}`,
        ),
      )
      // A steer says the running turn's id again; the turn begins at the first.
      .orderBy(asc(eventsTable.seq))
      .limit(1);
    const turnSeq = started?.seq;
    if (turnSeq === undefined) return null;
    const [ended] = await this.db
      .select({ payload: eventsTable.payload })
      .from(eventsTable)
      .where(
        and(
          eq(eventsTable.sessionId, sessionId),
          eq(eventsTable.kind, "turn_ended"),
          sql`${eventsTable.payload}->>'turnId' = ${turnId}`,
        ),
      );
    const lastMessageId = (ended?.payload as { lastMessageId?: string } | null)?.lastMessageId;
    return { turnSeq, messageId: lastMessageId ?? null };
  }

  /**
   * Cut one session's log at `fromSeq`: every row at or after it goes, its
   * buffered rows and search entries included, and the counter restarts there.
   *
   * A rewind's truncation. It used to be `clear` plus a `session/load` refill,
   * and the load restates only what the agent's own store holds — so every row
   * the harness wrote itself went with the turns being discarded: the turn
   * boundaries `rewindPoint`/`forkPoint` read (no earlier turn could be rewound
   * or branched again) and the workflow cards the engine journals on the
   * parent. Everything before the cut is the conversation the fork keeps, so it
   * stays exactly as written.
   *
   * The counter restarts at the cut for `clear`'s reason: a cursor past the end
   * of the log is how an attach knows the log shrank under it (`attach`'s
   * clamp), and that only holds if the next seq is not past the old end.
   */
  async truncateFrom(session: JournalOwner, fromSeq: number): Promise<void> {
    /* All in one tick, before the first await: a workflow of this thread may
       write a beat onto it at any moment, and that beat belongs after the cut.
       Stamped from the old counter it would be deleted with the discarded rows,
       or land on a seq the counter then hands out again. */
    this.cutting.add(session.id);
    this.head.forget(session.id);
    this.pendingWrites = this.pendingWrites.filter((row) => row.sessionId !== session.id || row.seq < fromSeq);
    session.eventCount = Math.min(session.eventCount, fromSeq);
    try {
      await this.flush(); // whatever was already in the air lands before the delete
      await this.db
        .delete(eventsTable)
        .where(and(eq(eventsTable.sessionId, session.id), gte(eventsTable.seq, fromSeq)));
      await this.db
        .execute(sql`delete from session_events_fts where session_id = ${session.id} and seq >= ${fromSeq}`)
        .catch((error) =>
          console.warn(`[${session.id.slice(0, 8)}] couldn't drop the search index of a truncated log`, error),
        );
    } finally {
      this.cutting.delete(session.id);
    }
    await this.flush(); // the rows that waited
  }

  /** Wipe one session's log — its buffered rows included — and zero its
      counter. The revive path (`respawnNow`) is the caller that matters. */
  async clear(session: JournalOwner): Promise<void> {
    /* Drop this session's buffered rows rather than writing them: they belong
       to the log being thrown away, and landing them after the delete would
       leave orphans that the next append then collides with on seq. */
    this.head.forget(session.id);
    this.pendingWrites = this.pendingWrites.filter((row) => row.sessionId !== session.id);
    await this.db.delete(eventsTable).where(eq(eventsTable.sessionId, session.id));
    /* The counter is the correctness half and the index is a cache, so the
       cache is never allowed to cost the counter: a failed delete here used to
       skip the reset below, and the conversation the respawn then reloaded was
       journaled from the old high-water mark — a transcript every client is
       told to attach to from 0, starting at seq 56 with nothing before it. */
    session.eventCount = 0;
    await deleteSearchIndex([session.id]).catch((error) =>
      console.warn(`[${session.id.slice(0, 8)}] couldn't drop the search index of a cleared log`, error),
    );
  }

  /**
   * One number per session, driven from the `sessions` table rather than from
   * a GROUP BY over the events.
   *
   * Its callers (`reload`, and the retention sweep's `prune`) read the answer
   * by session row — so the only ids that can ever be looked up are the ones
   * this drives from, and an orphaned event's group was work with no reader. The difference is what the
   * shape costs: `group by session_id` is a walk of all 1M index entries to
   * emit 466 rows, while a correlated `max()` over the same index's leading
   * column is 466 seeks straight to the last entry of each range. Sub-millisecond
   * against ~600ms for the pair, on a boot path that blocks the first spawn.
   *
   * `max(seq)` rides the (session_id, seq) index and `max(at)` the
   * (session_id, at) one, both index-only.
   */
  private async perSessionMax(agg: SQL): Promise<Map<string, number>> {
    const rows = await this.db.execute<{ id: string; value: number | null }>(sql`
      select s.id as "id",
             (select ${agg} from session_events e where e.session_id = s.id) as "value"
        from sessions s
    `);
    const out = new Map<string, number>();
    for (const row of rows.rows) if (row.value !== null) out.set(row.id, Number(row.value));
    return out;
  }

  /** Where each session's log left off — `max(seq) + 1` per session, which is
      what `eventCount` restarts from on reload. Restoring it is not
      bookkeeping: `append` stamps from it and the (session_id, seq) index is
      unique, so a count that restarted at 0 would collide on the first event
      of the revive. */
  async nextSeqBySession(): Promise<Map<string, number>> {
    await this.flush();
    return this.perSessionMax(sql`max(seq) + 1`);
  }

  /** When each session's log was last written — `max(at)` per session. What
      backfills `Session.lastActivityAt` for a thread whose row predates that
      column, so ordering by activity is right for threads that existed before
      anything recorded it. One query at boot, not per thread — see
      `perSessionMax` for why it is not a GROUP BY. */
  async lastActivityBySession(): Promise<Map<string, number>> {
    await this.flush();
    return this.perSessionMax(sql`max(at)`);
  }

  /* ---- compaction: a closed turn's runs, written as the events they draw ---- */

  /**
   * Who is reading a session's log right now, and whether a compaction is
   * rewriting it. One process owns the journal (fork mode, one instance), so
   * this is the whole lock: a replay holds a read for its length, and a
   * compaction runs only when nobody does. A compaction that finds a reader
   * does not wait — it reports `"busy"` and is retried — so a replay that is
   * abandoned without being returned costs that thread its compaction, never
   * a hang.
   */
  private gates = new Map<string, { readers: number; writing: Promise<void> | null }>();

  /** Take a read on a session's log; the answer is its release. Waits out a
      compaction in flight, which is one short transaction. Idempotent. */
  async holdRead(sessionId: string): Promise<() => void> {
    let gate = this.gates.get(sessionId);
    while (gate?.writing) {
      await gate.writing;
      gate = this.gates.get(sessionId);
    }
    if (!gate) {
      gate = { readers: 0, writing: null };
      this.gates.set(sessionId, gate);
    }
    const held = gate;
    held.readers += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      held.readers -= 1;
      if (held.readers === 0 && !held.writing && this.gates.get(sessionId) === held) this.gates.delete(sessionId);
    };
  }

  private async exclusive<T>(sessionId: string, fn: () => Promise<T>): Promise<T | "busy"> {
    let gate = this.gates.get(sessionId);
    while (gate?.writing) {
      await gate.writing;
      gate = this.gates.get(sessionId);
    }
    if (gate && gate.readers > 0) return "busy";
    if (!gate) {
      gate = { readers: 0, writing: null };
      this.gates.set(sessionId, gate);
    }
    const held = gate;
    let done!: () => void;
    held.writing = new Promise<void>((resolve) => (done = resolve));
    try {
      return await fn();
    } finally {
      held.writing = null;
      done();
      if (held.readers === 0 && this.gates.get(sessionId) === held) this.gates.delete(sessionId);
    }
  }

  /**
   * Whether a resume from `cursor` would land inside a compacted run: the
   * first row at or after it stands for seqs before it. Such a cursor cannot
   * be answered as a delta — the client holds the run's head and the row holds
   * the whole run — so the attach answers it as a fresh replay instead.
   * A compacted row whose run begins at or after the cursor is all news, so
   * the test is `compactedFrom < cursor`, not the field's presence.
   */
  async cutsCompactedRun(sessionId: string, cursor: number): Promise<boolean> {
    await this.flush();
    const result = await this.db.execute<{ cut: boolean }>(sql`
      select coalesce((payload->>'compactedFrom')::int < ${cursor}, false) as cut
        from session_events
       where session_id = ${sessionId} and seq >= ${cursor}
       order by seq
       limit 1
    `);
    return result.rows.at(0)?.cut === true;
  }

  /**
   * Compact the turn whose `turn_ended` is journaled at `endSeq`: every run
   * of streamed chunks in it is rewritten as the event `coalescedPage` would
   * have merged it into, standing at the run's **last** seq, and the rest of
   * the run's rows are deleted. The open turn is still merged on read; only a
   * closed one is rewritten, and seq is never renumbered — it gets gaps, which
   * every reader counts as positions (`replayPages`).
   *
   * Idempotent, and a no-op when the row at `endSeq` is not this turn's
   * `turn_ended` — the log was cleared and refilled since it was scheduled,
   * and those seqs now name a different conversation.
   */
  async compactTurn(
    sessionId: string,
    turnId: string,
    endSeq: number,
  ): Promise<{ runs: number; removed: number; stripped: number } | "busy"> {
    await this.flush();
    return this.exclusive(sessionId, () =>
      this.db.transaction(async (tx) => {
        const none = { runs: 0, removed: 0, stripped: 0 };
        const [ended] = await tx
          .select({ kind: eventsTable.kind, payload: eventsTable.payload })
          .from(eventsTable)
          .where(and(eq(eventsTable.sessionId, sessionId), eq(eventsTable.seq, endSeq)));
        if (ended?.kind !== "turn_ended" || (ended.payload as { turnId?: string }).turnId !== turnId) return none;
        const [started] = await tx
          .select({ seq: eventsTable.seq })
          .from(eventsTable)
          .where(and(
            eq(eventsTable.sessionId, sessionId),
            eq(eventsTable.kind, "turn_started"),
            lt(eventsTable.seq, endSeq),
          ))
          .orderBy(desc(eventsTable.seq))
          .limit(1);
        /* Start at the PREVIOUS turn's end, not at this turn's start: a
           workflow step mirrors its child's updates onto the parent's log with
           nothing wrapping them (no turn boundaries — a child's turn would cut
           the parent's windows), so they land after the last `turn_ended` and
           before the next `turn_started`, where a floor at `started.seq` never
           looked. They are the parent's largest rows (1.1M mirrored step rows,
           ~500 MB measured). A `turn_started` row is not a chunk, so `lag(sig)`
           is null across it and no run merges from the gap into the turn. */
        const [prevEnded] = await tx
          .select({ seq: eventsTable.seq })
          .from(eventsTable)
          .where(and(
            eq(eventsTable.sessionId, sessionId),
            eq(eventsTable.kind, "turn_ended"),
            lt(eventsTable.seq, started?.seq ?? endSeq),
          ))
          .orderBy(desc(eventsTable.seq))
          .limit(1);
        const floor = prevEnded?.seq ?? -1;
        // The same boundaries `coalescedPage` draws, over the turn and the gap before it.
        const rows = await tx.execute<{ seq: number; at: string | null; written: string; txt: string | null; body: string | null }>(sql`
          select seq, at, written, txt,
                 case when sig is not null and sig is distinct from lag(sig) over (order by seq)
                      then payload::text end as body
            from (
              select seq, payload,
                     payload->>'at' as at,
                     at as written,
                     case when ${SessionJournal.RUN_CHUNK} then ${SessionJournal.RUN_SIGNATURE} end as sig,
                     case when ${SessionJournal.RUN_CHUNK} then payload->'update'->'content'->>'text' end as txt
                from session_events
               where session_id = ${sessionId} and seq > ${floor} and seq < ${endSeq}
            ) chunks
           order by seq
        `);
        /* Superseded tool-call bodies: a runtime streams a `tool_call_update` per
           edit step and the client's fold takes `content` and `rawOutput` from
           the LATEST update for a call (`content: update.content ?? i.content`),
           so every earlier update's body is dead weight — 22.8k rows and ~1.8 GB
           on the install this was measured on. Only the kind's content-bearing
           key is dropped, and only when a LATER update of the same call in this
           turn carries the same key; a call's terminal update is untouched.
           Reported as `stripped` and done in the same transaction as the chunk
           pass; a turn with chunks only takes this path when pieces is empty. */
        const stripped = await this.stripSupersededToolBodies(tx, sessionId, floor, endSeq);
        const pieces = compactionPieces(rows.rows);
        if (pieces.length === 0) return { runs: 0, removed: 0, stripped };
        let removed = 0;
        /* Batched by count to keep one statement bounded: a piece is up to
           `REPLAY_CHUNK_BYTES` of text, so twenty is a few MB at worst. */
        for (const batch of batches(pieces, 20)) {
          await tx.execute(sql`
            update session_events as e set payload = v.payload::jsonb
              from (values ${sql.join(batch.map((piece) => sql`(${piece.lastSeq}::int, ${JSON.stringify(piece.payload)}::text)`), sql`, `)})
                as v(seq, payload)
             where e.session_id = ${sessionId} and e.seq = v.seq
          `);
          const spans = batch.filter((piece) => piece.firstSeq < piece.lastSeq);
          if (spans.length > 0) {
            const gone = await tx.execute(sql`
              delete from session_events
               where session_id = ${sessionId}
                 and (${sql.join(spans.map((piece) => sql`seq between ${piece.firstSeq} and ${piece.lastSeq - 1}`), sql` or `)})
            `);
            removed += gone.rowCount ?? 0;
          }
          /* The search index moves with the log, in the same commit: one row
             per piece instead of one per chunk, which is also what lets a
             phrase that spanned two chunks be found at all. Bounded by `at`
             as well as seq because the index is (session_id, at, seq): by seq
             alone every delete walked the thread's whole index, ~50s a batch
             on the largest thread. An index row's `at` is its event's column,
             written by the same `indexEventRow`. */
          await tx.execute(sql`
            delete from session_events_fts
             where session_id = ${sessionId}
               and (${sql.join(batch.map((piece) => sql`(at between ${piece.writtenFrom} and ${piece.writtenTo} and seq between ${piece.firstSeq} and ${piece.lastSeq})`), sql` or `)})
          `);
          for (const piece of batch) {
            await indexEventRow(tx, {
              sessionId,
              seq: piece.lastSeq,
              kind: "update",
              payload: piece.payload,
              at: piece.writtenTo,
            });
          }
        }
        return { runs: pieces.length, removed, stripped };
      }),
    );
  }

  /**
   * Drop the body a superseded `tool_call_update` carries.
   *
   * The wire shape is a delta: the client's reducer takes `content`, `rawOutput`,
   * `status`, `title` and the rest from an update and keeps them (`content:
   * update.content ?? i.content`), so an update followed by another for the same
   * `toolCallId` that carries `content` has had its content replaced. The
   * earlier row's body is therefore never read again, and a build turn that
   * rewrites one 1.2 MB locale file fifteen times was journalled fifteen times.
   *
   * Only `content` and `rawOutput` are removed — the two keys that are large and
   * are wholesale replacements in the fold — and only from a row that has a
   * later `tool_call_update` for the same `toolCallId` in the SAME turn that
   * carries the same key (so a final `status: completed` row without `content`
   * does not blank the diff before it). `title`, `status`, `locations` and
   * `_meta` stay on every row: they are small, and a client that folds only some
   * of them still sees the same sequence. Returns how many rows were stripped.
   */
  private async stripSupersededToolBodies(tx: Tx, sessionId: string, floor: number, endSeq: number): Promise<number> {
    const result = await tx.execute<{ stripped: number }>(sql`
      with updates as (
        select seq,
               payload->'update'->>'toolCallId' as cid,
               payload->'update' ? 'content' as has_content,
               payload->'update' ? 'rawOutput' as has_raw_output
          from session_events
         where session_id = ${sessionId}
           and seq > ${floor} and seq < ${endSeq}
           and kind = 'update'
           and payload->'update'->>'sessionUpdate' = 'tool_call_update'
           and payload->'update'->>'toolCallId' is not null
      ), flagged as (
        select seq,
               has_content and exists (
                 select 1 from updates o where o.cid = u.cid and o.seq > u.seq and o.has_content
               ) as drop_content,
               has_raw_output and exists (
                 select 1 from updates o where o.cid = u.cid and o.seq > u.seq and o.has_raw_output
               ) as drop_raw_output
          from updates u
      ), changed as (
        update session_events e
           set payload = jsonb_set(
                 e.payload,
                 '{update}',
                 ((e.payload->'update') - 'content' - 'rawOutput')
                   || case when f.drop_content then '{}'::jsonb else jsonb_build_object('content', e.payload->'update'->'content') end
                   || case when f.drop_raw_output then '{}'::jsonb else jsonb_build_object('rawOutput', e.payload->'update'->'rawOutput') end
               )
          from flagged f
         where e.session_id = ${sessionId} and e.seq = f.seq
           and (f.drop_content or f.drop_raw_output)
        returning 1
      )
      select count(*)::int as stripped from changed
    `);
    return Number(result.rows[0]?.stripped ?? 0);
  }

  /**
   * Compact a turn off the emit path, once its `turn_ended` has landed. A
   * turn being replayed to someone is left for later — backing off up to
   * `COMPACT_ATTEMPTS` times, about ten minutes — and one never compacted is
   * only a turn that stays as large as it was, which is never wrong.
   */
  scheduleCompaction(sessionId: string, turnId: string, endSeq: number, attempt = 0): void {
    if (!COMPACT_ENABLED) return;
    const delay = attempt === 0 ? 0 : Math.min(30_000, 1000 * 2 ** (attempt - 1));
    setTimeout(() => {
      this.compactTurn(sessionId, turnId, endSeq).then(
        (result) => {
          if (result !== "busy") return;
          if (attempt + 1 >= COMPACT_ATTEMPTS) {
            console.warn(`[journal] gave up compacting turn ${turnId} of ${sessionId.slice(0, 8)}: still being read`);
            return;
          }
          this.scheduleCompaction(sessionId, turnId, endSeq, attempt + 1);
        },
        (error) => console.warn(`[journal] couldn't compact turn ${turnId} of ${sessionId.slice(0, 8)}`, error),
      );
    }, delay).unref();
  }

  /**
   * Drop whole logs whose newest event predates `cutoff`, skipping the ids in
   * `liveIds` (a running thread's log is what its peers are attached to).
   * Returns the session ids whose archives were dropped, so the manager can
   * zero their counters.
   */
  async prune(cutoff: number, liveIds: string[]): Promise<string[]> {
    /* Driven from `sessions`, like `perSessionMax`, never a GROUP BY over the
       events: the grouped form walked every (session_id, at) entry — 53s cold
       on a 2M-row log, at boot and again every hour, evicting the cache the
       replays read from — where this is one seek per thread (~10ms warm). The
       FK cascade means no event lacks a session row, so the answer is the same;
       a thread with no events reads `null` and is not stale, as before. */
    await this.flush();
    const newest = await this.perSessionMax(sql`max(at)`);
    const live = new Set(liveIds);
    const stale = [...newest].filter(([id, at]) => at < cutoff && !live.has(id)).map(([id]) => id);
    if (stale.length > 0) {
      await this.db.delete(eventsTable).where(inArray(eventsTable.sessionId, stale));
      await deleteSearchIndex(stale);
      console.log(`[journal] dropped ${stale.length} retired thread archive(s)`);
    }
    return stale;
  }
}

/** Off with `DAEDALUS_JOURNAL_COMPACT=0`: closed turns are then left as
    their chunk rows and merged on every read, as before compaction existed. */
const COMPACT_ENABLED = process.env.DAEDALUS_JOURNAL_COMPACT !== "0";
const COMPACT_ATTEMPTS = 25;

interface CompactionPiece {
  /** The first seq this piece stands for — written as `compactedFrom`. */
  firstSeq: number;
  /** The row that survives, and the seq the merged event stands at. */
  lastSeq: number;
  lastAt: number | null;
  /** The `at` column over the piece's rows — what the search index is keyed
      on, and so what bounds its delete. */
  writtenFrom: number;
  writtenTo: number;
  payload: Record<string, unknown>;
}

/**
 * The rows of one closed turn, cut into what `coalescedPage` would send:
 * a run opens on a row carrying a body, continues on rows carrying only text,
 * ends on anything else, and is cut every `REPLAY_CHUNK_BYTES` of text into
 * pieces that each reopen from the run's head. A run of one row is left as
 * the log wrote it — nothing merged it, so there is nothing to rewrite.
 */
function compactionPieces(
  rows: { seq: number; at: string | null; written: string | number; txt: string | null; body: string | null }[],
): CompactionPiece[] {
  const out: CompactionPiece[] = [];
  type Open = {
    firstSeq: number;
    lastSeq: number;
    lastAt: string | null;
    writtenFrom: number;
    writtenTo: number;
    texts: string[];
    size: number;
  };
  let template: string | null = null;
  let headSeq = -1;
  let rowsInRun = 0;
  let run: Open[] = [];
  let open: Open | null = null;
  const closePiece = () => {
    if (open) run.push(open);
    open = null;
  };
  const closeRun = () => {
    closePiece();
    if (template !== null && rowsInRun > 1) {
      for (const piece of run) {
        const payload = JSON.parse(template) as Record<string, unknown> & { update: { content: { text: string } } };
        payload.seq = piece.lastSeq;
        payload.update.content.text = piece.texts.join("");
        if (piece.lastSeq !== headSeq && piece.lastAt !== null) payload.endAt = Number(piece.lastAt);
        payload.compactedFrom = piece.firstSeq;
        out.push({
          firstSeq: piece.firstSeq,
          lastSeq: piece.lastSeq,
          lastAt: piece.lastAt === null ? null : Number(piece.lastAt),
          writtenFrom: piece.writtenFrom,
          writtenTo: piece.writtenTo,
          payload,
        });
      }
    }
    template = null;
    run = [];
    rowsInRun = 0;
  };
  for (const row of rows) {
    const seq = Number(row.seq);
    if (row.txt === null) {
      closeRun();
      continue;
    }
    if (row.body !== null) {
      closeRun();
      template = row.body;
      headSeq = seq;
    }
    if (template === null) continue; // unreachable: a run's first row carries its body
    const written = Number(row.written);
    open ??= { firstSeq: seq, lastSeq: seq, lastAt: null, writtenFrom: written, writtenTo: written, texts: [], size: 0 };
    open.texts.push(row.txt);
    open.lastSeq = seq;
    open.writtenFrom = Math.min(open.writtenFrom, written);
    open.writtenTo = Math.max(open.writtenTo, written);
    if (row.at !== null) open.lastAt = row.at;
    open.size += row.txt.length;
    rowsInRun += 1;
    if (open.size >= REPLAY_CHUNK_BYTES) closePiece();
  }
  closeRun();
  return out;
}

function batches<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}
