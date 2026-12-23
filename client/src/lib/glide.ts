/* ── Glide ── the spring everything that travels moves on.

   A port of `client-rust/src/motion.rs`, so the two clients move alike. A
   spring rather than a curve because a curve is a plan made at the start: sent
   somewhere else halfway it begins again from rest, which is the hitch a fast
   pointer sees. This keeps its speed.

   Two ways in. `step` moves a number a frame at a time, for what is driven from
   script (`ui/glider.tsx`). CSS gets the same spring as `linear()` curves
   (`--spring-glide`, `--spring-quick`, index.css), printed by `springCss`;
   `glide.check.mjs` fails when the stylesheet and this file disagree. */

/** A spring's character: its period in seconds, and how much it resists passing
    its end (1 never does). */
export interface Feel {
  readonly period: number
  readonly damping: number
}

/** A control answering a finger. */
export const QUICK: Feel = { period: 0.2, damping: 1 }
/** A highlight's leading edge, and most things that slide. */
export const GLIDE: Feel = { period: 0.3, damping: 0.9 }
/** The edge that is pulled along behind it. */
export const TRAIL: Feel = { period: 0.44, damping: 0.92 }
/** One shape turning into another. */
export const MORPH: Feel = { period: 0.38, damping: 0.8 }
/** A column opening or closing beside the page. */
export const SLIDE: Feel = { period: 0.36, damping: 0.92 }
/** What a row holds, being uncovered; and put away again. */
export const FOLD_OPEN: Feel = { period: 0.36, damping: 1 }
export const FOLD_CLOSE: Feel = { period: 0.28, damping: 1 }
/** No movement: the reader asked for less of it. */
export const AT_ONCE: Feel = { period: 0, damping: 1 }

export interface Moving {
  at: number
  to: number
  speed: number
}

export const still = (at = 0): Moving => ({ at, to: at, speed: 0 })

export const resting = (m: Moving): boolean => m.at === m.to && m.speed === 0

/** Move it on by this many seconds. `near` is how close to its end is there.
    Solved, not integrated, so the size of a frame never changes the way. */
export function step(m: Moving, seconds: number, feel: Feel, near: number): void {
  if (resting(m)) return
  if (feel.period <= 0) {
    m.at = m.to
    m.speed = 0
    return
  }
  const rate = (2 * Math.PI) / feel.period
  const { damping } = feel
  const off = m.at - m.to
  let x: number
  let v: number
  if (damping < 1) {
    const turn = rate * Math.sqrt(1 - damping * damping)
    const fade = Math.exp(-damping * rate * seconds)
    const b = (m.speed + damping * rate * off) / turn
    const sin = Math.sin(turn * seconds)
    const cos = Math.cos(turn * seconds)
    x = fade * (off * cos + b * sin)
    v = fade * ((b * turn - damping * rate * off) * cos - (off * turn + damping * rate * b) * sin)
  } else {
    const fade = Math.exp(-rate * seconds)
    const b = m.speed + rate * off
    x = fade * (off + b * seconds)
    v = fade * (m.speed - rate * b * seconds)
  }
  if (Math.abs(x) < near && Math.abs(v) < near * 20) {
    m.at = m.to
    m.speed = 0
    return
  }
  m.at = m.to + x
  m.speed = v
}

/** The same spring for motion, which names it by stiffness. */
export const motionSpring = ({ period, damping }: Feel) => {
  const rate = (2 * Math.PI) / period
  return { type: "spring" as const, stiffness: rate * rate, damping: 2 * damping * rate, mass: 1 }
}

/** A spring as a CSS `linear()` curve and the time it takes to stand still. */
export function springCss(feel: Feel, points = 24): { ms: number; easing: string } {
  const at = (seconds: number) => {
    const m: Moving = { at: 0, to: 1, speed: 0 }
    step(m, seconds, feel, 0)
    return m.at
  }
  /* The last moment it is still visibly short of (or past) its end. */
  let ms = 0
  for (let t = 0; t <= 2000; t += 10) if (Math.abs(at(t / 1000) - 1) > 0.002) ms = t + 10
  const stops = Array.from({ length: points + 1 }, (_, i) =>
    i === 0 ? 0 : i === points ? 1 : Number(at((ms / 1000) * (i / points)).toFixed(4))
  )
  return { ms, easing: `linear(${stops.join(", ")})` }
}
