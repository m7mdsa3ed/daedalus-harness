/* ── Paced reveal ──
   Smooth the transcript's streaming prose out of the shape the wire delivers it
   in.

   A turn's text does not arrive at a human rate. `agent_message_chunk`s land in
   bursts — a gateway buffering a second of tokens, a `session/load` replay, a
   reasoning model going quiet and then emitting a paragraph at once — and the
   reducer appends each one whole, so the tail item's markdown re-renders with a
   step change in it. What that reads as on screen is a stutter: nothing, then a
   sentence, then nothing, with the scroll pin (`use-follow-stream`) jumping the
   same distance in one frame.

   So the *arrival* rate and the *reveal* rate are separated. Chunks keep landing
   in the store the moment they arrive — nothing here touches the transcript, the
   journal, copy, search or the sources strip, all of which still read the whole
   text — and only what is painted is drained out of that buffer on a rAF at a
   rate the eye can follow.

   Three rules make it safe to put in front of a live transcript:

   • **Only the streaming tail is paced.** Settled text, replayed history and any
     row that is not the one being written snap to their full text with no
     animation frame ever scheduled — a paced replay would redraw yesterday's
     thread as a typewriter.
   • **It runs a little behind, at a speed that eases.** The reveal has a speed
     of its own that follows "clear the backlog in one lag" (`paceStep`,
     `lib/stream-pace`) rather than taking a fixed fraction of the backlog each
     frame. A fraction's speed steps the moment a chunk lands — every burst was
     a lurch and every lull a stall — where a speed with inertia blends a wire's
     bursts into one even pace. A floor makes the tail finish, a ceiling keeps a
     buffered paragraph from landing in one jump, and the position is
     fractional, so a slow stretch advances by fractions of a character a frame
     instead of rounding up to a stepped one. *How far behind* is the reader's
     (`streamSpeed`), and `instant` bypasses the buffer outright — the rules
     here are what make pacing safe, not an argument that everyone wants it.
   • **It never snaps.** The loop is one loop for the row's whole life, its
     frame clock in a ref: restarting it on every chunk (as it used to) reset
     the clock each time, so a wire delivering faster than the display drew
     advanced each frame by the time since the last *chunk* - the reveal fell
     further and further behind - and then the row stopped being the tail and
     the whole backlog was painted in one frame. A row that stops being written
     now drains what it still owes at a short lag (`DRAIN_LAG_MS`) and only
     then settles on its full text.
   • **The cut lands on a boundary.** Revealing markdown mid-token means
     `**bo` renders as literal asterisks and then reflows into bold a frame
     later, which is a worse flicker than the stutter this replaces. The visible
     slice is therefore backed off to the last whitespace unless the text ends
     there anyway, so a word — and with it `**bold**`, `` `code` `` and a bare
     URL — appears whole or not at all. Monotonic by construction: the revealed
     length never goes backwards while the text keeps growing. */
import * as React from "react"

import { lagFor, paceStep, type PaceState } from "@/lib/stream-pace"
import { useLayoutOptionsContext } from "@/lib/layout-options"

/** How far behind the wire a row that has stopped being written drains what
 *  it still owes: quick, so the answer finishes promptly, and still paced, so
 *  its last sentences do not land in one frame. */
const DRAIN_LAG_MS = 120

/** The least time between two paced commits: about 20 a second. The reveal's
 *  position still moves every frame, so the pace is as even as before; only how
 *  often it is *drawn* is capped. A paced commit re-parses the tail block and
 *  reconciles it, and on a 60Hz display (120Hz worse) that was a commit nearly
 *  every frame for words arriving faster than one a frame. The fade draws each
 *  commit's words as one run that fades in together (`lib/stream-words`), so a
 *  commit carrying three words still lands as a soft arrival, not a jump. The
 *  catch-up to the full text is never held. */
export const COMMIT_MS = 50

/** Back the cut off to the last whitespace, so a token is never split. Returns
 *  `n` unchanged when the text ends there — the last word of a settled message
 *  must not be withheld forever — or when there is no boundary to back off to. */
function boundary(text: string, n: number): number {
  if (n >= text.length) return text.length
  if (/\s/.test(text[n]!)) return n
  const cut = text.lastIndexOf(" ", n)
  const line = text.lastIndexOf("\n", n)
  return Math.max(cut, line, 0)
}

/**
 * The portion of `text` that should be painted this frame.
 *
 * `streaming` is the row's own flag (thread-view sets it on the transcript's
 * tail while the turn is active) — false on a row that was never written live
 * means "this is history", and the full text is returned with no scheduling at
 * all. A row that *was* being written and stops drains first (see above), so a
 * caller that wants to know whether the reveal is still moving compares the
 * result with `text`.
 *
 * The speed is read from the view options here rather than threaded in: this
 * hook is mounted on the one row being written and nowhere else, so it is two
 * context reads in the whole transcript, and every call site would otherwise
 * have to pass a value it has no opinion about. Read during render, never into
 * a `useState` initialiser — see the note at the top of `lib/layout-options`.
 */
export function useStreamedText(text: string, streaming: boolean): string {
  const lag = lagFor(useLayoutOptionsContext().streamSpeed)
  const [shown, setShown] = React.useState(streaming && lag !== null ? "" : text)
  /* Whether this row is being revealed — while it is written, and after, until
     it has drained. History never is. */
  const revealing = React.useRef(streaming && lag !== null)
  const wasStreaming = React.useRef(streaming)
  const pace = React.useRef<PaceState>({ pos: revealing.current ? 0 : text.length, speed: 0 })
  if (streaming && !wasStreaming.current && lag !== null && !revealing.current) {
    /* A row can become the live tail after it has already mounted. Reset before
       paint so the accumulated text does not flash once before being paced. */
    revealing.current = true
    pace.current = { pos: 0, speed: 0 }
    setShown("")
  }
  wasStreaming.current = streaming
  if (lag === null) revealing.current = false

  /* The loop runs per frame, far more often than React renders, so everything
     it reads is a ref written here; the speed and the frame clock live in refs
     too, so they carry across the chunks that re-run the effect. */
  const textRef = React.useRef(text)
  textRef.current = text
  const shownRef = React.useRef(shown)
  shownRef.current = shown
  const streamingRef = React.useRef(streaming)
  streamingRef.current = streaming
  const lagRef = React.useRef(lag)
  lagRef.current = lag === null ? null : streaming ? lag : Math.min(lag, DRAIN_LAG_MS)
  const frame = React.useRef(0)
  const last = React.useRef(0)
  /* When the loop last drew; kept across chunks like the clock above. */
  const committed = React.useRef(0)

  React.useEffect(() => {
    /* `instant` and history are the same instruction — paint what is there —
       so they are the same branch, and no frame is ever scheduled. */
    if (!revealing.current || lagRef.current === null) {
      pace.current = { pos: text.length, speed: 0 }
      if (shownRef.current !== text) setShown(text)
      return
    }
    /* A row that was replaced rather than appended to — a new message, a
       re-fold, an edited draft — has nothing in common with what is on screen,
       so there is no reveal to continue. */
    if (!text.startsWith(shownRef.current)) {
      pace.current = { pos: 0, speed: 0 }
      setShown("")
    }
    /* Already running: the new text is in `textRef`, and the loop's clock must
       not be reset by a chunk. */
    if (frame.current) return
    last.current = performance.now()
    const step = (now: number) => {
      const full = textRef.current
      const pacing = lagRef.current
      if (pacing === null || pace.current.pos >= full.length) {
        frame.current = 0
        pace.current = { pos: full.length, speed: 0 }
        /* Caught up. Still being written, the loop rests until the next chunk
           wakes it; written out, the row settles on its full text. */
        if (!streamingRef.current) revealing.current = false
        setShown(full)
        return
      }
      /* Elapsed time, not frames: a 120Hz display and a background tab reveal
         at the same rate per second as a 60Hz one (`paceStep` caps the step). */
      pace.current = paceStep(pace.current, full.length, now - last.current, pacing)
      last.current = now
      /* Drawn at most every `COMMIT_MS`. Only a whole word crossed is a
         render: mid-word frames change nothing on screen, and the tail item is
         the one component that runs a real markdown parse. */
      if (now - committed.current >= COMMIT_MS) {
        const next = full.slice(0, boundary(full, Math.floor(pace.current.pos)))
        if (next.length > shownRef.current.length) {
          committed.current = now
          setShown((prev) => (next.length > prev.length ? next : prev))
        }
      }
      frame.current = requestAnimationFrame(step)
    }
    frame.current = requestAnimationFrame(step)
  }, [streaming, text, lag])

  /* The loop outlives every chunk and stops only with the row. */
  React.useEffect(
    () => () => {
      cancelAnimationFrame(frame.current)
      frame.current = 0
    },
    []
  )

  return revealing.current ? shown : text
}
