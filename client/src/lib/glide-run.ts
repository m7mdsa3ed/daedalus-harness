/* ── A spring the compositor runs ──
   `lib/glide.ts` steps a number a frame at a time, which is right for something
   small on an idle page. What moves *because* the page is being rebuilt (the
   column beside an opening sidebar, a thread coming to the front) cannot be
   driven from the thread that is doing the rebuilding: every long frame would be
   a stall in the middle of the movement. So the whole way is worked out once and
   handed over as a transform, and the page can take as long as it likes.

   It is still the spring: `travel` on something already moving starts from where
   it is and at the speed it has, so turning round halfway is one movement. */
import { type Feel, type Moving, resting, step } from "@/lib/glide"

const reduced = typeof window === "undefined" ? null : window.matchMedia("(prefers-reduced-motion: reduce)")
export const still = (): boolean => !!reduced?.matches

const FRAME_S = 1 / 60
/** No journey here is longer; a guard, not a duration. */
const MAX_FRAMES = 120

/** Every value on the way from `from` to 0, a sixtieth of a second apart. */
export function wayHome(from: number, speed: number, feel: Feel, near = 0.25): number[] {
  const m: Moving = { at: from, to: 0, speed }
  const way = [from]
  while (!resting(m) && way.length < MAX_FRAMES) {
    step(m, FRAME_S, feel, near)
    way.push(m.at)
  }
  if (way.at(-1) !== 0) way.push(0)
  return way
}

interface Run {
  animation: Animation
  from: number
  speed: number
  feel: Feel
}
const running = new WeakMap<Element, Run>()

/** Where a run is now, and how fast. */
function now(run: Run): Moving {
  const m: Moving = { at: run.from, to: 0, speed: run.speed }
  const elapsed = run.animation.playState === "finished" ? Infinity : Number(run.animation.currentTime ?? 0) / 1000
  if (elapsed === Infinity) return { at: 0, to: 0, speed: 0 }
  step(m, elapsed, run.feel, 0)
  return m
}

/** The box has just been put somewhere else: draw it `by` away from there, where
    it was, and let it come home. `draw` is how a distance is drawn. */
export function travel(
  el: HTMLElement,
  by: number,
  feel: Feel,
  draw: (away: number) => Keyframe = (away) => ({ transform: `translateX(${away}px)` })
): void {
  const before = running.get(el)
  const m = before ? now(before) : { at: 0, to: 0, speed: 0 }
  const from = m.at + by
  before?.animation.cancel()
  running.delete(el)
  if (still() || (Math.abs(from) < 0.5 && Math.abs(m.speed) < 5)) return
  const way = wayHome(from, m.speed, feel)
  const animation = el.animate(way.map(draw), { duration: (way.length - 1) * FRAME_S * 1000, easing: "linear" })
  const run: Run = { animation, from, speed: m.speed, feel }
  running.set(el, run)
  animation.onfinish = () => {
    if (running.get(el) === run) running.delete(el)
  }
}
