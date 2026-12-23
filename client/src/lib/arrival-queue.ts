/* ── Arrivals, one at a time ──
   A live turn often delivers several tool calls in one breath: a parallel
   batch announced together, a gateway flushing a buffered second, a script's
   calls landing back to back. Drawn as they arrive, they all pop in on the same
   frame - five rows rising at once read as a jump, not as work being done.

   So a live transcript lets new calls in on a beat: the first at once, each
   one after it a short beat later, so every row gets its own entrance and the
   list grows the way the work happened. Everything is decided over plain
   values here (`hooks/use-arrival-queue.ts` holds the state), and checked in
   `arrival-queue.check.mjs`.

   Three rules keep it honest:
   - **Only calls wait.** Prose, thoughts and notices are let straight in -
     unless a call ahead of them is still waiting, because order is never
     changed: a row after a waiting call waits with it.
   - **A queue never trails the work.** The beat shortens as the queue grows,
     and a backlog past `ARRIVAL_FLUSH` is a replay (a resume, a reconnect), not
     a burst, so it is let in whole.
   - **What is on screen is never held back.** An item already let in keeps
     updating as its row; only items never shown wait. */

/** The beat between two calls let in from one burst. Sized against the row's
    arrival (`.harness-row-arrive`, index.css: the step lands over 360ms and
    mints its newest-row wash over 1400ms): at this beat the step is mostly
    landed before the next one starts, so each reads as its own arrival. A
    shorter beat overlapped four or five entrances into one movement — the
    burst it exists to break up. */
export const ARRIVAL_BEAT_MS = 240
/** The shortest beat, reached as the queue grows: still about half an
    entrance apart, so even a long burst is seen landing in order. */
export const ARRIVAL_MIN_BEAT_MS = 120
/** A backlog this long is a replay, let in at once. */
export const ARRIVAL_FLUSH = 8

export interface Arrival {
  id: string
  kind: string
}

/** Whether a new item of this kind waits its turn. */
export function waitsForBeat(item: Arrival): boolean {
  return item.kind === "tool"
}

/**
 * Lets in what may come in now and says where the shown items end.
 *
 * Mutates `admitted`: every new item that need not wait (and, past
 * `ARRIVAL_FLUSH`, every item at all) is added to it. Returns the index of the
 * first item still waiting - the items before it are the ones to draw - and how
 * many are waiting from there.
 */
export function admit(items: ReadonlyArray<Arrival>, admitted: Set<string>): { cut: number; waiting: number } {
  /* What stands before something already shown is history paged in above it. */
  let first = items.length
  while (first > 0 && !admitted.has(items[first - 1].id)) first--
  for (let i = 0; i < first; i++) admitted.add(items[i].id)
  let cut = items.length
  for (let i = first; i < items.length; i++) {
    const item = items[i]
    if (admitted.has(item.id)) continue
    if (!waitsForBeat(item)) {
      admitted.add(item.id)
      continue
    }
    cut = i
    break
  }
  let waiting = 0
  for (let i = cut; i < items.length; i++) if (!admitted.has(items[i].id)) waiting++
  if (waiting > ARRIVAL_FLUSH) {
    for (const item of items) admitted.add(item.id)
    return { cut: items.length, waiting: 0 }
  }
  return { cut, waiting }
}

/** The beat before the next call is let in, shorter as more are waiting. */
export function beatFor(waiting: number): number {
  return Math.max(ARRIVAL_MIN_BEAT_MS, ARRIVAL_BEAT_MS - Math.max(0, waiting - 1) * 30)
}
