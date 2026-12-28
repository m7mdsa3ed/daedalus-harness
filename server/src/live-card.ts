/**
 * The live card: one ongoing notification on a phone that says what is at work
 * now (Android's Live Update, One UI's Now Bar), beside the alerts `push.ts`
 * sends about what has happened.
 *
 * It is worked out here and not by the app's page, because Android suspends or
 * drops that page soon after the reader leaves it, and a lock screen is only
 * looked at after they have left.
 *
 * - **The state is absolute.** Each message is the whole card, or an empty one
 *   that takes it away, so a phone that missed some needs only the newest.
 * - **Said on change, at most once per `gapMs`.** A plan written step by step is
 *   one message, and nothing is read while no phone wants the card.
 * - **It carries which requests are open**, so a phone takes back the alert of
 *   one that was answered elsewhere. It rides here because a wrapper from before
 *   that would show a message of its own as a notification, and ignores this.
 * - **Said again every `beatMs` while something works.** The phone drops a card
 *   nobody has renewed, which is how one from a server that died goes away.
 */
import type { ThreadStatus } from "./protocol.js";

export interface LiveThread {
  id: string;
  title: string;
  status: Pick<ThreadStatus, "promptActive" | "backgroundActive" | "waiting" | "held">;
}

/** Steps done of all, and what they are steps of. */
export interface LiveProgress {
  name: string;
  done: number;
  total: number;
  /** The step it is on. */
  current?: string;
}

/** What `Bar.java` reads. */
export interface LiveCardState {
  title: string;
  body: string;
  /** For the chip in the status bar, which has room for about seven characters. */
  short: string;
  path: string;
  progress: { done: number; total: number } | null;
}

const TEXT_LIMIT = 120;
const cut = (text: string): string => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > TEXT_LIMIT ? `${flat.slice(0, TEXT_LIMIT - 3)}...` : flat;
};

export const atWork = (s: LiveThread["status"]): boolean => s.promptActive || s.backgroundActive || s.waiting || s.held;

/** The card for these threads, or null when none is at work. `progress` is the only thread's, and unread otherwise. */
export function liveCard(threads: LiveThread[], progress: LiveProgress | null): LiveCardState | null {
  const [only] = threads;
  if (!only) return null;
  if (threads.length > 1) {
    const stuck = threads.filter((t) => t.status.waiting || t.status.held);
    return {
      title: `${threads.length} threads working`,
      body: stuck.length === 1 ? cut(`Needs you: ${stuck[0]!.title}`) : stuck.length > 1 ? `${stuck.length} need you` : cut(threads.map((t) => t.title).join(", ")),
      short: String(threads.length),
      path: "/",
      progress: null,
    };
  }
  /* As the alerts have it: what is going on is the title, which has one line,
     and the thread's name is the text, which wraps. */
  const card = { body: cut(only.title) || "Thread", path: `/t/${only.id}` };
  const counted = progress && progress.total > 0 ? { done: progress.done, total: progress.total } : null;
  if (only.status.waiting) return { ...card, title: "Needs you", short: "Reply", progress: counted };
  if (only.status.held) return { ...card, title: "Stopped at an error", short: "Error", progress: counted };
  /* A list that is all ticked says nothing about a thread that still works. */
  if (progress && counted && counted.done < counted.total) {
    const steps = `${progress.name} ${counted.done}/${counted.total}`;
    return { ...card, title: cut(steps), body: progress.current ? `${card.body}\n${cut(progress.current)}` : card.body, short: `${counted.done}/${counted.total}`, progress: counted };
  }
  return { ...card, title: only.status.promptActive ? "Working" : "Working in the background", short: "Working", progress: null };
}

/** The requests that were open at a moment. One asked after it is not in there and is open all the same. */
export interface OpenAsks {
  asks: string[];
  at: number;
}

export interface LiveCardDeps {
  /** Whether any phone wants the card. */
  wanted(): Promise<boolean>;
  /** The threads at work that may notify, in an order that does not move with their activity. */
  threads(): LiveThread[];
  progress(id: string): Promise<LiveProgress | null>;
  /** Every request somebody could still answer (`askKey`). */
  asks(): string[];
  /** The card as JSON, or "" to take it away. */
  send(state: string, open: OpenAsks): Promise<void>;
  gapMs?: number;
  beatMs?: number;
}

export class LiveCard {
  private readonly deps: LiveCardDeps;
  /** The last one that went out. Null until one has, so a new server's first word is always said. */
  private last: string | null = null;
  private timer: NodeJS.Timeout | null = null;
  private beat: NodeJS.Timeout | null = null;
  private tail: Promise<void> = Promise.resolve();
  private stopped = false;

  constructor(deps: LiveCardDeps) {
    this.deps = deps;
  }

  /** What is at work may have moved. */
  changed(): void {
    if (this.timer || this.stopped) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.flush().catch((err: unknown) => console.error("[live-card]", err));
    }, this.deps.gapMs ?? 2_000);
    this.timer.unref();
  }

  /** A phone has just asked for the card, so it is said whatever was said before. */
  asked(): void {
    this.last = null;
    this.changed();
  }

  /** One at a time: an older reading must not go out after a newer one. */
  flush(again = false): Promise<void> {
    const run = this.tail.then(() => this.say(again));
    this.tail = run.catch(() => {});
    return run;
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    if (this.beat) clearTimeout(this.beat);
  }

  private async say(again: boolean): Promise<void> {
    if (this.stopped || !(await this.deps.wanted())) return;
    const open: OpenAsks = { at: Date.now(), asks: this.deps.asks().sort() };
    const threads = this.deps.threads();
    const card = liveCard(threads, threads.length === 1 ? await this.deps.progress(threads[0]!.id) : null);
    const state = card ? JSON.stringify(card) : "";
    if (this.beat) clearTimeout(this.beat);
    this.beat = null;
    if (state && !this.stopped) {
      this.beat = setTimeout(() => void this.flush(true).catch((err: unknown) => console.error("[live-card]", err)), this.deps.beatMs ?? 15 * 60_000);
      this.beat.unref();
    }
    const said = JSON.stringify([state, open.asks]);
    if (said === this.last && !(again && state)) return;
    await this.deps.send(state, open);
    this.last = said;
  }
}
