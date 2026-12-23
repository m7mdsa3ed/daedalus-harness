/**
 * Where a transcript may be cut, so a client can hold part of one.
 *
 * Opening a thread used to send its whole log, and the window that came before
 * that could only be cut at a turn. Both cost the same on the threads that hurt:
 * an agent left to work is one turn of fifteen thousand events, and "the newest
 * turn" is then everything. So the cut is made *inside* a turn, where the
 * transcript has a seam of its own: a message, a prompt, a paragraph the agent
 * began after doing something else.
 *
 * A seam is **clean** when nothing after it is about something before it. A call's
 * result, a worker's report and a background task's beat all name what they belong
 * to, and the log is read from its end backwards until every name has been met. A
 * page cut there folds on its own, exactly as it would have in place, which is
 * what lets a client put one above what it is showing and fold nothing twice.
 *
 * There is not always one: a workflow that worked for an hour under a silent agent
 * is one long stretch of children reporting. Then the cut is made where the least is
 * owed, and the page carries how each thing owed began (`WindowHead.standIns`). A
 * client draws it from that, and knows it again by its id when the page that holds
 * the real one arrives.
 */
import { sql } from "drizzle-orm";
import type { db as defaultDb } from "./db/index.js";
import type * as acp from "./acp.js";
import type { JournaledEvent, ThreadWindow } from "./protocol.js";

type DbHandle = typeof defaultDb;

/** Enough for a few screens and some way up: the first clean seam past either ends the window. */
const ENOUGH = { drawn: 90, bytes: 600_000, rows: 3_000 };
/** No clean seam by here, and the best one met will do. */
const AT_MOST = { drawn: 240, bytes: 1_500_000, rows: 8_000 };
const SCAN = 500;

/** A place to cut, and what is about something before it: `call:`, `child:` or `task:` and an id. */
export interface Cut {
  from: number;
  owed: string[];
}

/** One row of the log, as much of it as says where a seam is. */
export interface SeamRow {
  seq: number;
  kind: string;
  size: number;
  /** `sessionUpdate`. */
  update: string | null;
  /** The call, task or compaction it is about. */
  about: string | null;
  /** The child it announces or reports on (`subagent_*`). */
  reports: string | null;
  /** Whether a `subagent_update` names its child: one that only wakes it does not. */
  announces: boolean;
  /** Whether a `plan_update` appends to a plan said before (AIR's `contentDelta`). */
  appends: boolean;
  /** Whose event it is: the child's session, or the call that launched it. */
  child: string | null;
  parentCall: string | null;
  parentChild: string | null;
}

const OWN_WORDS = new Set(["agent_message_chunk", "user_message_chunk"]);
/** What a client may fold without starting a row: words either side of one of these are one message still. */
const SILENT = new Set([
  "usage_update", "session_info_update", "available_commands_update", "current_mode_update", "config_option_update",
  "tool_call_update", "plan", "plan_update", "subagent_state_update", "async_task_progress", "async_task_state_update",
  "compaction_summary_chunk", "_daedalus/model_call", "_daedalus/subagent_usage", "_daedalus/workflow_state",
]);

/**
 * Reads the log newest first and says where to cut it, or null for "not yet".
 * Pure, so the rule can be checked without a database.
 */
export class SeamFinder {
  private readonly owed: Set<string>;
  private drawn = 0;
  private bytes = 0;
  private rows = 0;
  /** The oldest chunk met of the words being read, and what was owed there. */
  private words: { cut: Cut; kind: string } | null = null;
  /** The place met since there was enough where the least is owed. */
  private best: Cut | null = null;
  /** Rows read since the one asked for was reached. */
  private beyond = 0;

  /** `going`: what is still at work where the log ends. More will be said about it.
      `through`: a row the part has to hold, however long that makes it. */
  constructor(
    going: Iterable<string> = [],
    private readonly through?: number,
  ) {
    this.owed = new Set(going);
  }

  private past(limit: typeof ENOUGH): boolean {
    return this.drawn >= limit.drawn || this.bytes >= limit.bytes || this.rows >= limit.rows;
  }

  private enough(from: number): boolean {
    return this.through === undefined ? this.past(ENOUGH) : from <= this.through;
  }

  /** The cut, when this is a place for one and nothing is owed. */
  private seam(cut: Cut): Cut | null {
    if (!this.enough(cut.from)) return null;
    if (cut.owed.length === 0) return cut;
    if (!this.best || cut.owed.length <= this.best.owed.length) this.best = cut;
    return null;
  }

  read(row: SeamRow): Cut | null {
    const own = !row.child && !row.parentCall && !row.parentChild;
    /* The words that were being read began at `words`: this older event of the
       thread's own is something else. */
    const silent = row.kind === "session_config" || (row.update !== null && SILENT.has(row.update));
    if (own && !silent && this.words && this.words.kind !== row.update) {
      const { cut } = this.words;
      this.words = null;
      this.drawn += 1;
      if (this.seam(cut)) return cut;
    }
    if (this.best && (this.through === undefined ? this.past(AT_MOST) : this.beyond >= SCAN)) return this.best;
    if (this.through !== undefined && row.seq <= this.through) this.beyond += 1;

    this.rows += 1;
    this.bytes += row.size;
    if (row.child) this.owed.add(`child:${row.child}`);
    if (row.parentCall) this.owed.add(`call:${row.parentCall}`);
    if (row.parentChild) this.owed.add(`child:${row.parentChild}`);
    switch (row.update) {
      case "tool_call":
        this.owed.delete(`call:${row.about}`);
        this.drawn += 1;
        break;
      case "tool_call_update":
        this.owed.add(`call:${row.about}`);
        break;
      case "subagent_spawned":
      case "subagent_update":
      case "subagent_state_update":
      case "_daedalus/subagent_usage":
        if (row.update === "subagent_spawned" || row.announces) this.owed.delete(`child:${row.reports}`);
        else this.owed.add(`child:${row.reports}`);
        break;
      case "async_task_spawned":
      case "compaction_update":
        this.owed.delete(`task:${row.about}`);
        break;
      case "async_task_progress":
      case "async_task_state_update":
      case "compaction_summary_chunk":
        this.owed.add(`task:${row.about}`);
        break;
      case "plan_update":
        if (row.appends) this.owed.add(`plan:${row.about}`);
        else this.owed.delete(`plan:${row.about}`);
        break;
    }

    if (row.kind === "turn_started") {
      this.drawn += 1;
      return this.seam(this.here(row));
    }
    if (own && row.update && OWN_WORDS.has(row.update)) this.words = { cut: this.here(row), kind: row.update };
    /* A call begins something too, but in the middle of a run of them, or in a
       child: the last resort. */
    else if (row.update === "tool_call" && this.enough(row.seq) && this.owed.size <= (this.best?.owed.length ?? Infinity)) this.best = this.here(row);
    return null;
  }

  private here(row: SeamRow): Cut {
    return { from: row.seq, owed: [...this.owed] };
  }
}

/** Where the window that ends at `to` begins: at 0 when that is all of the log. */
export async function windowStart(db: DbHandle, sessionId: string, to: number, opts: { going?: Iterable<string>; through?: number } = {}): Promise<Cut> {
  const finder = new SeamFinder(opts.going, opts.through);
  for (let before = to; ; ) {
    const page = await db.execute<Record<keyof SeamRow, unknown>>(sql`
      select seq, kind, pg_column_size(payload) as size,
             u->>'sessionUpdate' as "update",
             coalesce(u->>'toolCallId', u->>'asyncTaskId', u->>'compactionId', u->'plan'->>'planId') as about,
             coalesce(u->>'subagentSessionId', u->>'sessionId') as reports,
             (u->>'title' is not null or u->>'description' is not null) as announces,
             u#>>'{_meta,jetbrains,air,contentDelta}' is not null as appends,
             payload->>'sessionId' as child,
             coalesce(u#>>'{_meta,claudeCode,parentToolUseId}', u#>>'{_meta,daedalus,parentToolUseId}') as "parentCall",
             u#>>'{_meta,opencode/child-session,id}' as "parentChild"
        from (
          select seq, kind, payload, payload->'update' as u
            from session_events
           where session_id = ${sessionId} and seq < ${before}
           order by seq desc
           limit ${SCAN}
        ) tail
       order by seq desc
    `);
    for (const raw of page.rows) {
      const cut = finder.read({ ...(raw as unknown as SeamRow), seq: Number(raw.seq), size: Number(raw.size) });
      if (cut !== null) return cut;
      before = Number(raw.seq);
    }
    if (page.rows.length < SCAN) return { from: 0, owed: [] };
  }
}

/** What the agent says about itself as it goes, each replacing the last. */
const SAID = ["available_commands_update", "config_option_update", "current_mode_update", "plan"] as const;
/** What says that something began or ended, and may outlive its turn. */
const COURSE = ["subagent_spawned", "subagent_update", "subagent_state_update", "_daedalus/subagent_usage", "async_task_spawned", "async_task_state_update"] as const;
/** And what cannot: only the open turn's are looked for. */
const STEPS = ["tool_call", "tool_call_update", "compaction_update"] as const;
/* Literals, not parameters: Postgres takes a partial index (`schema.ts`) only for
   a query it can prove is inside it. */
const listed = (kinds: readonly string[]) => sql.raw(kinds.map((kind) => `'${kind}'`).join(", "));
const MARKS = sql.raw("kind in ('turn_started', 'turn_ended', 'session_config')");
const DONE = new Set(["completed", "failed", "cancelled", "stopped", "idle", "disconnected", "_daedalus/disconnected"]);

/** An event, as much of it as `WindowHead.note` reads. */
export interface Noted {
  ev: string;
  seq?: number;
  sessionId?: string;
  update?: {
    sessionUpdate?: string;
    toolCallId?: string;
    asyncTaskId?: string;
    compactionId?: string;
    subagentSessionId?: string;
    sessionId?: string;
    status?: string | null;
    state?: unknown;
    _meta?: unknown;
  };
}

/** How a log stands at its end. */
class Standing {
  /** The newest row of each kind in `SAID`. */
  readonly said = new Map<string, number>();
  /** What is still at work, as `SeamFinder` names it; true for what outlives the
      turn it began in: a background task, a child the harness runs. */
  readonly going = new Map<string, boolean>();

  note({ ev, seq, sessionId, update }: Noted): void {
    if (ev === "turn_ended") {
      /* No more is coming about what a turn left unfinished. */
      for (const [name, outlives] of this.going) if (!outlives) this.going.delete(name);
      return;
    }
    const kind = update?.sessionUpdate;
    if (ev !== "update" || !update || !kind) return;
    if (SAID.includes(kind as never)) {
      if (!sessionId && seq !== undefined) this.said.set(kind, seq);
      return;
    }
    if (!COURSE.includes(kind as never) && !STEPS.includes(kind as never)) return;
    const name = update.toolCallId && !kind.startsWith("async")
      ? `call:${update.toolCallId}`
      : update.asyncTaskId
        ? `task:${update.asyncTaskId}`
        : update.compactionId
          ? `task:${update.compactionId}`
          : `child:${update.subagentSessionId ?? update.sessionId}`;
    if (kind === "_daedalus/subagent_usage") return;
    const state = update.status ?? (typeof update.state === "string" ? update.state : (update.state as { state?: string } | null | undefined)?.state);
    if (state && DONE.has(state)) this.going.delete(name);
    else if (kind === "tool_call" || kind.endsWith("_spawned") || state) {
      const own = (update._meta as { daedalus?: Record<string, unknown> } | null | undefined)?.daedalus;
      this.going.set(name, kind.startsWith("async") || this.going.get(name) === true || Boolean(own?.runId ?? own?.workflow ?? own?.ask));
    }
  }
}

/**
 * What a window has to be told because it was said before it began: the settings
 * the thread is on, the commands on offer, and the message a turn is answering
 * when the cut is inside one. Oldest first, as a replay would have it.
 */
export class WindowHead {
  /** How each log read this way stands. Finding out reads all of it, so it is
      done once and kept up from there (`note`). */
  private readonly known = new Map<string, Promise<Standing>>();
  private readonly ready = new Map<string, Standing>();
  /** Said while the log is being read: too new for the read, too early for its answer. */
  private readonly meanwhile = new Map<string, Noted[]>();

  constructor(private readonly db: DbHandle) {}

  note(sessionId: string, event: Noted): void {
    this.ready.get(sessionId)?.note(event);
    this.meanwhile.get(sessionId)?.push(event);
  }

  forget(sessionId: string): void {
    this.known.delete(sessionId);
    this.ready.delete(sessionId);
    this.meanwhile.delete(sessionId);
  }

  /** What is still at work where the log ends. */
  async going(sessionId: string): Promise<Iterable<string>> {
    return (await this.standing(sessionId)).going.keys();
  }

  async read(sessionId: string, { from, owed }: Cut): Promise<ThreadWindow> {
    const [{ said }, config, spent, standIns] = await Promise.all([
      this.standing(sessionId),
      /* A field a config leaves out is unchanged, so the newest alone is not all of it. */
      this.db.execute<{ seq: number | null }>(sql`
        select max(seq) as seq from session_events where session_id = ${sessionId} and ${MARKS} and kind = 'session_config' and seq < ${from}
        union all
        select max(seq) from session_events where session_id = ${sessionId} and ${MARKS} and kind = 'session_config' and seq < ${from} and payload ? 'configOptions'
        union all
        select max(seq) from session_events where session_id = ${sessionId} and ${MARKS} and kind = 'session_config' and seq < ${from} and payload ? 'promptCapabilities'
      `),
      this.spentBefore(sessionId, from),
      this.standIns(sessionId, { from, owed }),
    ]);
    const seqs = new Set<number>();
    for (const row of config.rows) if (row.seq !== null) seqs.add(Number(row.seq));
    /* At or after the cut, the window says it itself. */
    for (const seq of said.values()) if (seq < from) seqs.add(seq);
    const settings = seqs.size === 0 ? [] : (await this.db.execute<{ payload: JournaledEvent }>(sql`
      select payload from session_events
       where session_id = ${sessionId} and seq in (${sql.join([...seqs].map((seq) => sql`${seq}`), sql`, `)})
    `)).rows.map((row) => row.payload);
    return { head: [...settings, ...standIns].sort((a, b) => a.seq - b.seq), ...spent };
  }

  /** What a page that begins at `from` needs of what is before it: the message its
      first turn is answering, and how everything it owes began. Oldest first. */
  async standIns(sessionId: string, { from, owed }: Cut): Promise<JournaledEvent[]> {
    const named = (kind: string) => owed.filter((name) => name.startsWith(`${kind}:`)).map((name) => name.slice(kind.length + 1));
    const among = (ids: string[]) => sql.join(ids.map((id) => sql`${id}`), sql`, `);
    const before = sql`session_id = ${sessionId} and seq < ${from}`;
    const update = sql`payload->'update'`;
    const [turn, calls, course] = [await this.openTurn(sessionId, from), named("call"), [...named("child"), ...named("task")]];
    const wanted = [
      ...(turn === null ? [] : [sql`select payload from session_events where session_id = ${sessionId} and seq = ${turn}`]),
      ...(calls.length === 0 ? [] : [sql`
        select payload from session_events where ${before} and kind = 'update' and ${update}->>'sessionUpdate' in ('tool_call', 'tool_call_update') and ${update}->>'toolCallId' in (${among(calls)})
           and (${update}->>'sessionUpdate' = 'tool_call' or ${update} ? 'title' or ${update} ? 'rawInput')`]),
      ...(course.length === 0 ? [] : [sql`
        select payload from session_events where ${before} and kind = 'update' and ${update}->>'sessionUpdate' in (${listed([...SAID, ...COURSE])})
           and coalesce(${update}->>'subagentSessionId', ${update}->>'sessionId', ${update}->>'asyncTaskId') in (${among(course)})`]),
    ];
    if (wanted.length === 0) return [];
    const { rows } = await this.db.execute<{ payload: JournaledEvent }>(sql.join(wanted, sql` union all `));
    return rows.map((row) => row.payload).sort((a, b) => a.seq - b.seq);
  }

  /** The turn that is open where the log is cut, by the seq of its message. */
  async openTurn(sessionId: string, from: number): Promise<number | null> {
    const { rows } = await this.db.execute<{ seq: number; kind: string }>(sql`
      select seq, kind from session_events
       where session_id = ${sessionId} and seq < ${from} and ${MARKS} and kind in ('turn_started', 'turn_ended')
       order by seq desc limit 1
    `);
    return rows[0]?.kind === "turn_started" ? Number(rows[0].seq) : null;
  }

  private standing(sessionId: string): Promise<Standing> {
    let known = this.known.get(sessionId);
    if (!known) {
      known = this.survey(sessionId);
      this.known.set(sessionId, known);
      known.catch(() => this.forget(sessionId));
    }
    return known;
  }

  private async survey(sessionId: string): Promise<Standing> {
    const meanwhile: Noted[] = [];
    this.meanwhile.set(sessionId, meanwhile);
    const noted = sql`jsonb_build_object('ev', kind, 'seq', seq, 'sessionId', payload->'sessionId', 'update', jsonb_build_object(
      'sessionUpdate', u->'sessionUpdate', 'toolCallId', u->'toolCallId', 'asyncTaskId', u->'asyncTaskId',
      'compactionId', u->'compactionId', 'subagentSessionId', u->'subagentSessionId', 'sessionId', u->'sessionId',
      'status', u->'status', 'state', u->'state',
      '_meta', jsonb_build_object('daedalus', jsonb_build_object(
        'runId', u#>'{_meta,daedalus,runId}', 'workflow', u#>'{_meta,daedalus,workflow,runId}', 'ask', u#>'{_meta,daedalus,ask}'))))`;
    const [course, ends, turn] = await Promise.all([
      this.db.execute<{ noted: Noted }>(sql`
        select ${noted} as noted from (select seq, kind, payload, payload->'update' as u from session_events
         where session_id = ${sessionId} and kind = 'update' and payload->'update'->>'sessionUpdate' in (${listed([...SAID, ...COURSE])})) log
      `),
      this.db.execute<{ seq: number }>(sql`select seq from session_events where session_id = ${sessionId} and ${MARKS} and kind = 'turn_ended'`),
      this.openTurn(sessionId, 2 ** 31 - 1),
    ]);
    const steps = turn === null ? [] : (await this.db.execute<{ noted: Noted }>(sql`
      select ${noted} as noted from (select seq, kind, payload, payload->'update' as u from session_events
       where session_id = ${sessionId} and seq > ${turn} and kind = 'update' and payload->'update'->>'sessionUpdate' in (${listed(STEPS)})) log
    `)).rows;
    const read = [...course.rows, ...steps].map((row) => row.noted);
    for (const { seq } of ends.rows) read.push({ ev: "turn_ended", seq: Number(seq) });
    read.sort((a, b) => a.seq! - b.seq!);
    const standing = new Standing();
    for (const event of read) standing.note(event);
    const upTo = read.at(-1)?.seq ?? -1;
    for (const event of meanwhile) if ((event.seq ?? 0) > upTo) standing.note(event);
    /* Unless it was forgotten while it was read: the log it describes is gone. */
    if (this.meanwhile.get(sessionId) === meanwhile) {
      this.meanwhile.delete(sessionId);
      this.ready.set(sessionId, standing);
    }
    return standing;
  }

  /** What the turns before the cut spent, so a thread's totals are the thread's. */
  private async spentBefore(sessionId: string, from: number): Promise<Omit<ThreadWindow, "head">> {
    const { rows } = await this.db.execute<{ usage: Record<string, unknown> | null; duration: number | null; tools: number | null }>(sql`
      select payload->'usage' as usage, (payload->>'durationMs')::float8 as duration, (payload->>'toolDurationMs')::float8 as tools
        from session_events
       where session_id = ${sessionId} and seq < ${from} and ${MARKS} and kind = 'turn_ended'
    `);
    const spent = { usage: null as Record<string, number> | null, durationMs: 0, toolDurationMs: 0 };
    for (const { usage, duration, tools } of rows) {
      spent.durationMs += Number(duration ?? 0);
      spent.toolDurationMs += Number(tools ?? 0);
      for (const [key, value] of Object.entries(usage ?? {}))
        if (typeof value === "number") (spent.usage ??= {})[key] = (spent.usage[key] ?? 0) + value;
    }
    return { ...spent, usage: spent.usage as acp.Usage | null };
  }
}
