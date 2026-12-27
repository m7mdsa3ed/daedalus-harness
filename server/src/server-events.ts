/**
 * The server-wide events socket (`/events`): absolute per-thread status and
 * refetch hints for every device, whether or not it has the thread open.
 *
 * A thread's own `/ws` is the only thing that says it is running, so a list
 * drawing a thread nobody has open was reading a snapshot of the row from the
 * last time it asked — a turn started from another device, a schedule or a
 * workflow step read idle until the window was refocused. This is the one push
 * channel for that state, and for the "go and re-ask" nudges the polls stood in
 * for. Wire types: `ServerEvent` in protocol.ts.
 *
 * Three rules hold it together:
 *
 * - **A subscriber is never a peer.** It lives in this module's set and never
 *   in `session.peers`: a push notification goes out only while a thread has no
 *   peer (`watchers`, bridge-host.ts), so a dashboard counted as one would
 *   silence every push to the phone.
 * - **Status is absolute and said on change only.** A thread marked dirty is
 *   read once per tick (`setImmediate`, so a burst of events across a turn's
 *   boundary costs one reading) and published only if the reading differs from
 *   the last one sent. Nothing on the token stream marks a thread dirty.
 * - **Everything else is a hint, never data.** The GET routes stay the owners
 *   of what they answer; `invalidate` only names what to ask again, merged and
 *   deduplicated per tick.
 *
 * With nobody subscribed nothing is read and nothing is remembered: the last
 * readings are dropped when the last subscriber leaves, so a stale one can
 * never suppress a change for the next `hello`.
 */
import { WebSocket } from "ws";
import type { InvalidateHint, ServerEvent, ThreadStatus } from "./protocol.js";

/** Where statuses come from — the SessionManager, in production. */
export interface ThreadStatusSource {
  /** Every listed (not trashed) thread, for `hello`. */
  threadStatuses(): Record<string, ThreadStatus>;
  /** One thread, or null when it is not listed: trashed, purged or unknown. */
  threadStatus(id: string): ThreadStatus | null;
}

const STATUS_KEYS: readonly (keyof ThreadStatus)[] = [
  "promptActive",
  "backgroundActive",
  "waiting",
  "held",
  "queued",
  "exited",
  "lastActivityAt",
];

export function sameStatus(a: ThreadStatus, b: ThreadStatus): boolean {
  return STATUS_KEYS.every((key) => a[key] === b[key]);
}

const hintKey = (hint: InvalidateHint): string =>
  hint.key === "workflowRun"
    ? `workflowRun:${hint.sessionId}:${hint.runId}`
    : hint.key === "threadInbox"
      ? `threadInbox:${hint.sessionId}`
      : hint.key;

export class ServerEvents {
  private source: ThreadStatusSource | null = null;
  private readonly subscribers = new Set<WebSocket>();
  /** Subscribers that said they can host a project's browser (a desktop app,
      `?browserHost=1`): what the `/cdp` relay waits for a claim from. */
  private readonly browserHosts = new Set<WebSocket>();
  /** The last status published per thread — what a reading is compared to. */
  private readonly last = new Map<string, ThreadStatus>();
  private readonly dirty = new Set<string>();
  /** Threads said to be gone this tick, which get a `thread_gone` even when
      no status was ever published for them (a device has them from the row). */
  private readonly gone = new Set<string>();
  private readonly hints = new Map<string, InvalidateHint>();
  private scheduled = false;
  /** Told of every mark and hint, subscribers or not: a phone in a pocket has no socket. */
  onMoved: ((hint: InvalidateHint | null) => void) | null = null;

  /** Name the status source. Once, at boot (index.ts); a test binds its own. */
  bind(source: ThreadStatusSource | null): void {
    this.source = source;
    this.last.clear();
  }

  get subscriberCount(): number {
    return this.subscribers.size;
  }

  /** Whether a connected device can host a project's browser natively. */
  get hasBrowserHost(): boolean {
    return this.browserHosts.size > 0;
  }

  /** Take a socket on as a subscriber and hand it the whole picture. */
  attach(ws: WebSocket, { browserHost = false }: { browserHost?: boolean } = {}): void {
    this.subscribers.add(ws);
    if (browserHost) this.browserHosts.add(ws);
    const detach = () => {
      this.browserHosts.delete(ws);
      if (!this.subscribers.delete(ws)) return;
      if (this.subscribers.size === 0) this.forget();
    };
    ws.on("close", detach);
    ws.on("error", detach);
    /* The client sends one thing, `ping`, because a frame-level ping proves
       nothing to a browser: an idle path that died without a close reads open
       until TCP gives up, with every poll stood down behind it. Anything else
       is ignored. */
    ws.on("message", (data) => {
      if (String(data) === "ping") this.sendTo(ws, { ev: "pong" });
    });
    this.sendTo(ws, { ev: "hello", statuses: this.source?.threadStatuses() ?? {} });
  }

  /** This thread's status may have moved: read it again at the end of the tick. */
  markDirty(id: string): void {
    this.onMoved?.(null);
    if (this.subscribers.size === 0) return;
    this.dirty.add(id);
    this.schedule();
  }

  /** This thread left the list (trashed or purged). */
  markGone(id: string): void {
    this.onMoved?.(null);
    if (this.subscribers.size === 0) return;
    this.gone.add(id);
    this.dirty.add(id);
    this.schedule();
  }

  invalidate(hint: InvalidateHint): void {
    this.onMoved?.(hint);
    if (this.subscribers.size === 0) return;
    this.hints.set(hintKey(hint), hint);
    this.schedule();
  }

  /** Run the pending tick now. Exposed for tests; production waits for it. */
  flush(): void {
    this.scheduled = false;
    const dirty = [...this.dirty];
    const gone = new Set(this.gone);
    const hints = [...this.hints.values()];
    this.dirty.clear();
    this.gone.clear();
    this.hints.clear();
    if (this.subscribers.size === 0) return;
    for (const id of dirty) {
      /* Read the thread, never the event that marked it: a trash and a restore
         in one tick end on the restore, and a gone mark on a thread that is
         listed again is just a status. */
      const status = this.source?.threadStatus(id) ?? null;
      if (!status) {
        if (gone.has(id) || this.last.has(id)) {
          this.last.delete(id);
          this.broadcast({ ev: "thread_gone", id });
        }
        continue;
      }
      const prev = this.last.get(id);
      if (prev && sameStatus(prev, status)) continue;
      this.last.set(id, status);
      this.broadcast({ ev: "thread_status", id, status });
    }
    if (hints.length > 0) this.broadcast({ ev: "invalidate", hints });
  }

  private schedule(): void {
    if (this.scheduled) return;
    this.scheduled = true;
    setImmediate(() => this.flush());
  }

  /** Nobody is listening: drop every reading, so the next subscriber's first
      change is compared against nothing rather than against a stale record. */
  private forget(): void {
    this.last.clear();
    this.dirty.clear();
    this.gone.clear();
    this.hints.clear();
  }

  private broadcast(event: ServerEvent): void {
    const line = JSON.stringify(event);
    for (const ws of this.subscribers) if (ws.readyState === WebSocket.OPEN) ws.send(line);
  }

  private sendTo(ws: WebSocket, event: ServerEvent): void {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(event));
  }
}

/** The process's one channel. Modules that publish import this; index.ts binds
    it to the SessionManager and attaches `/events` sockets to it. */
export const serverEvents = new ServerEvents();
