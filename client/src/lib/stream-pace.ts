/* ── The pace of the reveal ──
   `lib/stream-words` decides what a word's arrival *looks* like;
   `hooks/use-streamed-text` decides *when* it arrives. This is the one knob on
   the second of those, split out so both the pacer and the view-option store
   can name it without either importing the other's file.

   It exists because the picker used to say "the pacing is the same either way",
   which was true and was also the complaint: how fast an answer is revealed is
   a reading preference and nothing else. A reader who skims wants the words the
   moment they land; a reader who follows along wants them at the rate they read
   at. Neither is a default the app can pick for them.

   The value is a *lag*: how far behind the wire the reveal aims to run. The
   reveal has a speed of its own (`paceStep`) that eases toward "the backlog,
   cleared in one lag" instead of jumping to it, so a burst speeds the words up
   over a few frames and a pause slows them down, rather than the old per-frame
   fraction of the backlog, whose speed stepped with every chunk that landed.

   `instant` is not a slow speed, it is the absence of one — the buffer is
   bypassed and the painted text is the arrived text. It is deliberately a speed
   and not a switch: "no pacing" and calm motion's plain reveal are different
   answers to different questions. */

/** How far behind the wire each speed aims to run, in ms. `null` means no
 *  pacing at all. */
export const STREAM_SPEEDS: {
  id: StreamSpeed
  label: string
  /** The reveal's target lag in ms, or `null` to bypass the buffer entirely. */
  lag: number | null
  description: string
}[] = [
  {
    id: "gentle",
    label: "Gentle",
    lag: 700,
    description: "Words land at about the rate they are read at. The calmest of these to follow.",
  },
  {
    id: "natural",
    label: "Natural",
    lag: 350,
    description: "The default: fast enough to keep up with a model, slow enough to read along.",
  },
  {
    id: "quick",
    label: "Quick",
    lag: 140,
    description: "Barely behind the wire. A burst is gone in a couple of frames.",
  },
  {
    id: "instant",
    label: "Instant",
    lag: null,
    description:
      "No pacing at all — text is painted the moment it arrives, in whatever shape the wire delivered it. The reveal still marks what is new.",
  },
]

export type StreamSpeed = "gentle" | "natural" | "quick" | "instant"

const IDS = new Set<string>(STREAM_SPEEDS.map((speed) => speed.id))

export function isStreamSpeed(value: unknown): value is StreamSpeed {
  return typeof value === "string" && IDS.has(value)
}

/** The target lag for a speed, or `null` when it is `instant`. Falls back to
 *  the default's rather than throwing: this is read every frame, and a stored
 *  value that survived a rename must not stop the transcript painting. */
export function lagFor(speed: StreamSpeed): number | null {
  const found = STREAM_SPEEDS.find((entry) => entry.id === speed)
  return found ? found.lag : 350
}

/* ── The reveal's motion ──
   A position (characters revealed, fractional) and a speed (characters per
   second). Each frame the speed eases toward the one that would clear the
   backlog in one lag - exponentially, with `EASE_MS` as its time constant, so
   it is frame-rate independent - and the position moves by it. A speed has
   inertia, a fraction of the backlog does not: that inertia is what turns a
   wire's bursts into one even pace. */

/** How quickly the speed follows its target: about two thirds of the way in
 *  this long. Short enough that a burst is caught up within a few frames'
 *  notice, long enough that one chunk is not a visible lurch. */
export const EASE_MS = 140
/** Never slower than this while anything is waiting: what makes the tail finish
 *  instead of creeping toward it as the backlog (and with it the target)
 *  shrinks. */
export const MIN_CPS = 40
/** Never faster: a paragraph that lands at once is still read in, not dropped. */
export const MAX_CPS = 2400

export interface PaceState {
  /** Characters revealed, fractional between frames. */
  pos: number
  /** Characters per second. */
  speed: number
}

/** One frame of the reveal: `total` characters have arrived, `dt` ms passed. */
export function paceStep(state: PaceState, total: number, dt: number, lag: number): PaceState {
  const backlog = total - state.pos
  if (backlog <= 0) return { pos: Math.min(state.pos, total), speed: 0 }
  const step = Math.min(Math.max(dt, 0), 100)
  const target = Math.min(MAX_CPS, Math.max(MIN_CPS, (backlog * 1000) / Math.max(lag, 1)))
  const speed = state.speed + (target - state.speed) * (1 - Math.exp(-step / EASE_MS))
  /* A speed still easing up from rest must not hold the reveal under the floor. */
  const moving = Math.max(speed, MIN_CPS)
  return { pos: Math.min(total, state.pos + (moving * step) / 1000), speed }
}
