import {
  appendFileSync,
  closeSync,
  existsSync,
  fchmodSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { ModelMessage } from "ai";
import type { UpdateParams } from "./types.js";
import type { GoalState } from "./goal.js";

export interface IndexEntry {
  sessionId: string;
  cwd: string;
  title: string | null;
  updatedAt: number;
  /** ACP `session/archive`: out of the default `session/list`, log untouched.
      Absent on rows written before the flag existed, which reads as false. */
  archived?: boolean;
}

/**
 * The messages with one tool result per tool call id — the first one kept.
 *
 * A stream that sends its ending twice (9router's claude->openai bridge repeats
 * `message_delta`/`message_stop`) makes the SDK run the tool a second time, and
 * the step comes back with two results for one call. A provider refuses that
 * history outright ("Duplicate function_call_output"), so every later turn of
 * the thread fails. Applied where a step is kept and where a log is read, so
 * neither a new step nor a log written before this can carry one. A message
 * left with no content is dropped with its duplicates.
 *
 * Scoped to the results answering one assistant message: an id seen again
 * after the next assistant message is a new call, not a repeat — some models
 * number their calls per step and hand out `call-1` every time.
 */
export function oneResultPerCall(messages: ModelMessage[]): ModelMessage[] {
  const seen = new Set<string>();
  let changed = false;
  const out: ModelMessage[] = [];
  for (const message of messages) {
    if (message.role === "assistant") seen.clear();
    if (message.role !== "tool" || !Array.isArray(message.content)) {
      out.push(message);
      continue;
    }
    const content = message.content.filter((part) => {
      if (part.type !== "tool-result") return true;
      if (seen.has(part.toolCallId)) return false;
      seen.add(part.toolCallId);
      return true;
    });
    if (content.length === message.content.length) out.push(message);
    else {
      changed = true;
      if (content.length > 0) out.push({ ...message, content });
    }
  }
  return changed ? out : messages;
}

/** `ListSessionsRequest.archived` — the three values the spec names. Anything
    else is the caller's -32602, decided at the door (app.ts), never here. */
export type ArchiveFilter = "exclude" | "include" | "only";

export interface ToolErrorRecord {
  timestamp: string;
  sessionId: string;
  toolCallId: string;
  toolName: string;
  cwd: string;
  model: string;
  input: unknown;
  error: {
    name: string;
    message: string;
    stack?: string;
    cause?: unknown;
    details?: Record<string, unknown>;
  };
}

interface MetaRecord {
  t: "meta";
  cwd: string;
  createdAt: number;
}
interface MsgRecord {
  t: "msg";
  m: ModelMessage;
}
interface UpdateRecord {
  t: "update";
  u: UpdateParams;
}
/* The permission mode a `session/set_mode` confirmed. State, not transcript:
   it survives compaction and is what a `session/load` answers as the current
   mode, so a revived thread comes back on the mode it was left in rather than
   the default a fresh session starts on. */
interface ModeRecord {
  t: "mode";
  mode: string;
}
/* The AIR goal as it last stood (`goal.ts`), `null` once cleared. State
   like the mode: the last record wins, it survives compaction, and a load
   restores it and says it again. */
interface GoalRecord {
  t: "goal";
  goal: GoalState | null;
}
/* A compaction barrier: on read, messages before it are dropped — the summary
   message that follows it is what the model sees, while the update records
   (the human-readable transcript) are all kept for replay. */
interface CompactRecord {
  t: "compact";
}
export type SubagentStatus = "running" | "completed" | "stopped" | "failed";
export interface SubagentEntry {
  id: string;
  name: string;
  task: string;
  status: SubagentStatus;
  /** The model the child was spawned on, and the role that named it, so a
      follow-up runs where the child started. Absent on records written before
      either existed — those follow the session model, as they always did. */
  model?: string;
  role?: string;
  messages: ModelMessage[];
}
interface SubagentRecord {
  t: "subagent";
  id: string;
  name: string;
  task: string;
  status: SubagentStatus;
  model?: string;
  role?: string;
}
interface SubagentMessagesRecord {
  t: "subagent_messages";
  id: string;
  messages: ModelMessage[];
}
interface SubagentStatusRecord {
  t: "subagent_status";
  id: string;
  status: SubagentStatus;
}
type Record_ =
  | MetaRecord
  | MsgRecord
  | UpdateRecord
  | CompactRecord
  | ModeRecord
  | GoalRecord
  | SubagentRecord
  | SubagentMessagesRecord
  | SubagentStatusRecord;

export interface SessionHistory {
  cwd: string;
  messages: ModelMessage[];
  updates: UpdateParams[];
  /** The last confirmed mode, or null when the session never left default. */
  mode: string | null;
  /** The goal the session was left with, or null when none stands. */
  goal: GoalState | null;
  /** What the provider last said the *root* loop's context measured, out of
      the journaled `usage_update`s. Restored on load so a revived thread knows
      how full it already is: a session that comes back at 190k of a 200k
      window has to compact on its first turn, and `lastTokens` starting at
      zero is what let it skip straight past that. */
  lastTokens: number;
  subagents: SubagentEntry[];
}

const LIST_PAGE = 100;
const INDEX_FLUSH_MS = 500;
const READ_CHUNK = 64 * 1024;

/* One exit hook for however many stores a process holds (tests hold several),
   so a debounced index write still lands on a clean exit. */
const dirtyStores = new Set<SessionStore>();
let exitHookInstalled = false;
function installExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.on("exit", () => {
    for (const s of dirtyStores) s.flushIndex();
  });
}

/** index.json as a map, or null when there is none to read — missing, or
    corrupt (a corrupt index loses the listing, never the transcripts). */
function readIndexFile(path: string): Map<string, IndexEntry> | null {
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as IndexEntry[];
    if (!Array.isArray(parsed)) return null;
    const map = new Map<string, IndexEntry>();
    for (const e of parsed) map.set(e.sessionId, e);
    return map;
  } catch {
    return null;
  }
}

/* One JSONL file per session — `msg` records are the model-facing history,
   `update` records are the replay stream `session/load` sends back — plus an
   index.json for `session/list`. The store is the agent's own
   (~/.daedalus-agent), like the other runtimes own theirs: it is what makes
   the harness's import-via-session/list meaningful. */
export class SessionStore {
  home: string;
  index: Map<string, IndexEntry>;
  private flushTimer: NodeJS.Timeout | null = null;
  private activeSubagents = new Set<string>();
  private toolErrorsFd: number | null = null;
  /* What this process changed since its last flush — the rows it wrote and
     the rows it dropped — which is all a flush may write over the file's own
     (see `flushIndex`). */
  private touched = new Set<string>();
  private removed = new Set<string>();
  /* Rows whose archive flag THIS process flipped. The flag is the one field
     another process writes on a row this one owns (`session/archive` arrives
     on a one-shot process of its own while the thread's process may still be
     flushing its recency), so on a row this process merely touched the flag
     is the file's, not this map's. */
  private flaggedArchive = new Set<string>();

  constructor(home: string) {
    this.home = home;
    mkdirSync(join(home, "sessions"), { recursive: true });
    this.index = readIndexFile(this.indexPath()) ?? new Map();
  }

  private indexPath(): string {
    return join(this.home, "index.json");
  }

  private file(sessionId: string): string {
    return join(this.home, "sessions", `${sessionId}.jsonl`);
  }

  /* index.json is a multi-writer file: every daedalus process on this home
     (one per live thread, plus a one-shot for `session/archive`) holds its own
     copy, so a flush is a MERGE, never a wholesale write — the file is re-read
     and only the rows this process changed since its last flush are written
     over it (its deletions taken out, its touched rows put in, and on those
     the archive flag kept from the file unless this process flipped it).
     Rewriting the whole map from memory was how one thread's debounced
     recency bump un-archived a session another process had just shelved.
     touch() runs once per prompt, so it schedules a debounced flush rather
     than rewriting the index each time — a crash inside the window loses at
     most INDEX_FLUSH_MS of recency bumps, never a session: create() (and a
     title landing) still flush synchronously, so session/list answers after
     any crash. */
  flushIndex(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    dirtyStores.delete(this);
    const disk = readIndexFile(this.indexPath());
    if (disk) {
      for (const id of this.removed) disk.delete(id);
      for (const id of this.touched) {
        const own = this.index.get(id);
        if (!own) continue;
        const theirs = disk.get(id);
        const archived = this.flaggedArchive.has(id) || !theirs ? own.archived === true : theirs.archived === true;
        if (archived) own.archived = true;
        else delete own.archived;
        disk.set(id, own);
      }
      this.index = disk;
    }
    // Without a readable file (none yet, or corrupt) the map is all there is.
    this.touched.clear();
    this.removed.clear();
    this.flaggedArchive.clear();
    const entries = [...this.index.values()].sort((a, b) => b.updatedAt - a.updatedAt);
    writeFileSync(this.indexPath(), JSON.stringify(entries, null, 2));
  }

  private scheduleFlush(): void {
    dirtyStores.add(this);
    installExitHook();
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this.flushIndex();
    }, INDEX_FLUSH_MS);
    this.flushTimer.unref?.();
  }

  private append(sessionId: string, record: Record_): void {
    appendFileSync(this.file(sessionId), `${JSON.stringify(record)}\n`);
  }

  /** A line written exactly as it was read — the fork path's copy primitive. */
  private appendRaw(sessionId: string, line: string): void {
    appendFileSync(this.file(sessionId), `${line}\n`);
  }

  appendToolError(record: ToolErrorRecord): void {
    const line = `${JSON.stringify(record)}\n`;
    if (this.toolErrorsFd === null) {
      const path = join(this.home, "tool-errors.jsonl");
      this.toolErrorsFd = openSync(path, "a", 0o600);
      try {
        fchmodSync(this.toolErrorsFd, 0o600);
      } catch (error) {
        closeSync(this.toolErrorsFd);
        this.toolErrorsFd = null;
        throw error;
      }
    }
    let offset = 0;
    while (offset < line.length) offset += writeSync(this.toolErrorsFd, line, offset, "utf8");
  }

  create(sessionId: string, cwd: string): void {
    this.append(sessionId, { t: "meta", cwd, createdAt: Date.now() });
    this.index.set(sessionId, { sessionId, cwd, title: null, updatedAt: Date.now() });
    this.touched.add(sessionId);
    this.removed.delete(sessionId);
    this.flushIndex();
  }

  has(sessionId: string): boolean {
    return existsSync(this.file(sessionId));
  }

  /** Drop a session's log and its index entry — the store half of
      `session/delete`. True when anything was there; false is the caller's
      cue to answer `invalid params` rather than pretend. */
  delete(sessionId: string): boolean {
    const known = this.index.delete(sessionId);
    this.touched.delete(sessionId);
    this.removed.add(sessionId);
    let removed = false;
    try {
      rmSync(this.file(sessionId));
      removed = true;
    } catch {
      // No file — the index entry is still worth dropping.
    }
    if (known || removed) this.flushIndex();
    return known || removed;
  }

  appendMessages(sessionId: string, messages: ModelMessage[]): void {
    for (const m of messages) this.append(sessionId, { t: "msg", m });
  }

  appendUpdate(sessionId: string, u: UpdateParams): void {
    this.append(sessionId, { t: "update", u });
  }

  setMode(sessionId: string, mode: string): void {
    this.append(sessionId, { t: "mode", mode });
  }

  setGoal(sessionId: string, goal: GoalState | null): void {
    this.append(sessionId, { t: "goal", goal });
  }

  appendCompaction(sessionId: string): void {
    this.append(sessionId, { t: "compact" });
  }

  touch(sessionId: string, title?: string): void {
    const entry = this.index.get(sessionId);
    if (!entry) return;
    entry.updatedAt = Date.now();
    this.touched.add(sessionId);
    if (title && !entry.title) {
      entry.title = title; // a title lands once per session — worth a sync flush
      this.flushIndex();
    } else {
      this.scheduleFlush();
    }
  }

  /** The store half of `session/archive` / `session/unarchive`: a flag on the
      index row, so the log and everything `session/load` reads from it stay
      as they are. Idempotent — archiving an archived session is a success, as
      the spec asks. False when the id is not one this store lists, which is
      the caller's cue for -32002. */
  setArchived(sessionId: string, archived: boolean): boolean {
    const entry = this.index.get(sessionId);
    if (!entry) return false;
    if (archived) entry.archived = true;
    else delete entry.archived;
    this.touched.add(sessionId);
    this.flaggedArchive.add(sessionId);
    this.flushIndex();
    return true;
  }

  /** The generated title replaces the first-line one `touch` landed. */
  retitle(sessionId: string, title: string): void {
    const entry = this.index.get(sessionId);
    if (!entry) return;
    entry.title = title;
    this.touched.add(sessionId);
    this.flushIndex();
  }

  read(sessionId: string): SessionHistory | null {
    const path = this.file(sessionId);
    const history: SessionHistory = {
      cwd: "",
      messages: [],
      updates: [],
      mode: null,
      goal: null,
      lastTokens: 0,
      subagents: [],
    };
    const subagents = new Map<string, SubagentEntry>();
    const applyLine = (line: string): void => {
      if (!line.trim()) return;
      let record: Record_;
      try {
        record = JSON.parse(line) as Record_;
      } catch {
        return; // a torn tail line (crash mid-write) loses one record, not the session
      }
      if (record.t === "meta") history.cwd = record.cwd;
      else if (record.t === "msg") history.messages.push(record.m);
      else if (record.t === "compact") history.messages = [];
      else if (record.t === "mode") history.mode = record.mode;
      else if (record.t === "goal") history.goal = record.goal ?? null;
      else if (record.t === "subagent") {
        subagents.set(record.id, {
          id: record.id,
          name: record.name,
          task: record.task,
          status: record.status,
          ...(record.model ? { model: record.model } : {}),
          ...(record.role ? { role: record.role } : {}),
          messages: [],
        });
      } else if (record.t === "subagent_messages") {
        const entry = subagents.get(record.id);
        if (entry) entry.messages.push(...record.messages);
      } else if (record.t === "subagent_status") {
        const entry = subagents.get(record.id);
        if (entry) entry.status = record.status;
      } else {
        history.updates.push(record.u);
        /* The provider's own reading of the last step, cache included — the
           figure compaction thresholds against. Only the session's own updates
           count: a subagent's steps are journaled in this same file addressed
           to the child id, and its context is a fraction of the parent's. */
        if (record.u.sessionId === sessionId) {
          const update = record.u.update as { sessionUpdate?: string; used?: unknown };
          if (update.sessionUpdate === "usage_update" && typeof update.used === "number" && Number.isFinite(update.used)) {
            history.lastTokens = update.used;
          }
        }
      }
    };
    /* Streamed a chunk at a time — a long session's file is never held whole
       as one string plus its split() copy. */
    let fd: number;
    try {
      fd = openSync(path, "r");
    } catch {
      return null;
    }
    try {
      const buf = Buffer.alloc(READ_CHUNK);
      const decoder = new StringDecoder("utf8");
      let pending = "";
      for (;;) {
        const n = readSync(fd, buf, 0, buf.length, null);
        if (n <= 0) break;
        pending += decoder.write(buf.subarray(0, n));
        let nl = pending.indexOf("\n");
        while (nl >= 0) {
          applyLine(pending.slice(0, nl));
          pending = pending.slice(nl + 1);
          nl = pending.indexOf("\n");
        }
      }
      applyLine(pending + decoder.end());
    } finally {
      closeSync(fd);
    }
    history.messages = oneResultPerCall(history.messages);
    history.subagents = [...subagents.values()].map((entry) => ({ ...entry, messages: oneResultPerCall(entry.messages) }));
    return history;
  }

  createSubagent(sessionId: string, entry: Omit<SubagentEntry, "messages">): void {
    this.append(sessionId, { t: "subagent", ...entry });
    this.activeSubagents.add(`${sessionId}:${entry.id}`);
  }

  claimSubagent(sessionId: string, id: string): boolean {
    const key = `${sessionId}:${id}`;
    if (this.activeSubagents.has(key)) return false;
    this.activeSubagents.add(key);
    return true;
  }

  releaseSubagent(sessionId: string, id: string): void {
    this.activeSubagents.delete(`${sessionId}:${id}`);
  }

  appendSubagentMessages(sessionId: string, id: string, messages: ModelMessage[]): void {
    if (messages.length > 0) this.append(sessionId, { t: "subagent_messages", id, messages });
  }

  setSubagentStatus(sessionId: string, id: string, status: SubagentStatus): void {
    this.append(sessionId, { t: "subagent_status", id, status });
  }

  listSubagents(sessionId: string): SubagentEntry[] {
    return (this.read(sessionId)?.subagents ?? []).map((entry) => {
      if (entry.status !== "running" || this.activeSubagents.has(`${sessionId}:${entry.id}`)) return entry;
      this.setSubagentStatus(sessionId, entry.id, "stopped");
      return { ...entry, status: "stopped" };
    });
  }

  subagent(sessionId: string, id: string): SubagentEntry | null {
    return this.listSubagents(sessionId).find((entry) => entry.id === id || entry.name === id) ?? null;
  }

  list(
    cwd: string | null | undefined,
    cursor: string | null | undefined,
    archived: ArchiveFilter = "exclude",
  ): {
    sessions: IndexEntry[];
    nextCursor: string | null;
  } {
    const all = [...this.index.values()]
      .filter((e) => (cwd ? e.cwd === cwd : true))
      .filter((e) =>
        archived === "include" ? true : archived === "only" ? e.archived === true : e.archived !== true,
      )
      .sort((a, b) => b.updatedAt - a.updatedAt);
    const offset = cursor ? Number.parseInt(cursor, 10) || 0 : 0;
    const page = all.slice(offset, offset + LIST_PAGE);
    return {
      sessions: page,
      nextCursor: offset + LIST_PAGE < all.length ? String(offset + LIST_PAGE) : null,
    };
  }

  /* ---- fork ---- */

  /** Read the log as its raw lines, torn tail included. The lines are what a
      fork copies — never a parse and a re-stringify, which is how a record the
      reader of today has not met survives into the fork the reader of tomorrow
      reads. */
  private lines(sessionId: string): string[] {
    const out: string[] = [];
    let fd: number;
    try {
      fd = openSync(this.file(sessionId), "r");
    } catch {
      return out;
    }
    try {
      const buf = Buffer.alloc(READ_CHUNK);
      const decoder = new StringDecoder("utf8");
      let pending = "";
      for (;;) {
        const n = readSync(fd, buf, 0, buf.length, null);
        if (n <= 0) break;
        pending += decoder.write(buf.subarray(0, n));
        let nl = pending.indexOf("\n");
        while (nl >= 0) {
          out.push(pending.slice(0, nl));
          pending = pending.slice(nl + 1);
          nl = pending.indexOf("\n");
        }
      }
      if (pending) out.push(pending + decoder.end());
    } finally {
      closeSync(fd);
    }
    return out;
  }

  /**
   * Copy a session's log into a fresh session id, cut at an ACP message id —
   * the persisted half of the fork-point extension `session/fork` carries.
   *
   * The two streams in one file cut differently, and the difference is the
   * whole method. `update` records (the replay a `session/load` sends back)
   * carry the message id the cut is named for, so the boundary is exact there;
   * `msg` records (what the model sees) do not carry ids at all — but the
   * records of the turn that produced `point` are appended only once the turn
   * has settled, *after* every update that turn streamed. So the honest cut
   * for both streams is: everything up to and including the turn's own
   * records, which ends at the first record that could only belong to what
   * came after — the next turn's opening user message, or a compaction
   * barrier raised at its door (cut *before* the barrier: the summary behind
   * it describes a history that runs past the cut, and keeping the barrier
   * without the summary would hand `read` a license to drop the prefix it was
   * kept for).
   *
   * `point === null` is the spec's own fork-at-tip: the whole log, no cut.
   * Returns the new id, or null when no record carries `point` — a caller that
   * asked to cut where there is nothing to cut at, which is its refusal to
   * answer, not this store's.
   */
  fork(fromId: string, point: string | null): string | null {
    const raw = this.lines(fromId);
    if (raw.length === 0) return null;
    const parse = (line: string): Record_ | null => {
      try {
        return JSON.parse(line) as Record_;
      } catch {
        return null;
      }
    };
    let cut = raw.length;
    if (point !== null) {
      let seen = -1;
      for (let i = 0; i < raw.length; i += 1) {
        const record = parse(raw[i]!);
        if (
          record &&
          record.t === "update" &&
          (record.u.update as { messageId?: string } | null)?.messageId === point
        ) {
          seen = i;
        }
      }
      if (seen < 0) return null;
      for (let i = seen + 1; i < raw.length; i += 1) {
        const record = parse(raw[i]!);
        if (record && (record.t === "compact" || (record.t === "msg" && record.m.role === "user"))) {
          cut = i;
          break;
        }
      }
    }
    const source = this.index.get(fromId);
    const meta = parse(raw[0]!);
    const cwd = source?.cwd ?? (meta?.t === "meta" ? meta.cwd : "");
    const newId = randomUUID();
    /* create() writes the new meta record and the index entry; the copied
       lines then follow it, source meta skipped — line 0 is always the
       source's own. */
    this.create(newId, cwd);
    let goal: GoalState | null = null;
    for (const line of raw.slice(1, cut)) {
      this.appendRaw(newId, line);
      const record = line.includes('"t":"goal"') ? parse(line) : null;
      if (record?.t === "goal") goal = record.goal ?? null;
    }
    /* A fork inherits the goal, never its momentum: an active one would set
       the fork's first prompt off on a continuation nobody asked it for. It
       is kept, objective and counters, as paused — the reader sees it and
       resumes it if that is what the fork is for. Appended, so the copied
       lines stay byte for byte. */
    if (goal?.status === "active") {
      this.setGoal(newId, { ...goal, status: "paused", lastReason: "paused by fork", updatedAt: Date.now() });
    }
    if (source?.title) this.touch(newId, source.title);
    return newId;
  }
}

