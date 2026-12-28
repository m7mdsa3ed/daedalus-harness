/* The reveal's motion (`paceStep`): it eases, it finishes, and a burst does not
   lurch it.

     pnpm test:stream-pace   (from deprecated/client/)
*/
import assert from "node:assert"

import { MAX_CPS, MIN_CPS, lagFor, paceStep } from "./stream-pace.ts"

const FRAME = 1000 / 60
const run = (state, total, frames, lag = 350, dt = FRAME) => {
  for (let i = 0; i < frames; i++) state = paceStep(state, total, dt, lag)
  return state
}

// Instant is no pacing at all; an unknown stored speed falls back to natural's.
assert.equal(lagFor("instant"), null)
assert.equal(lagFor("renamed"), 350)

// It finishes: a backlog is fully revealed in bounded time, never overshoots.
{
  const end = run({ pos: 0, speed: 0 }, 500, 600)
  assert.equal(end.pos, 500, `reached the end, got ${end.pos}`)
  assert.equal(paceStep(end, 500, FRAME, 350).speed, 0, "at rest once caught up")
}

// It eases: a burst landing does not jump the speed in one frame.
{
  const one = paceStep({ pos: 0, speed: 0 }, 2000, FRAME, 350)
  assert.ok(one.speed < MAX_CPS / 4, `first frame of a burst is not full speed, got ${one.speed}`)
  const later = run({ pos: 0, speed: 0 }, 2000, 20)
  assert.ok(later.speed > one.speed * 3, "and it speeds up over the following frames")
}

// A trickle keeps a steady pace: chunks arriving every 100ms vary the speed far
// less than they vary the backlog.
{
  let state = { pos: 0, speed: 0 }
  let total = 0
  const speeds = []
  for (let i = 0; i < 120; i++) {
    if (i % 6 === 0) total += 24
    state = paceStep(state, total, FRAME, 350)
    if (i > 30) speeds.push(state.speed)
  }
  const max = Math.max(...speeds)
  const min = Math.min(...speeds)
  assert.ok(max / Math.max(min, 1) < 3, `steady under a trickle, ${min.toFixed(0)}..${max.toFixed(0)} cps`)
}

// Frame-rate independent: 120Hz and 60Hz reveal about the same in a second.
{
  const sixty = run({ pos: 0, speed: 0 }, 5000, 60, 350, 1000 / 60).pos
  const onetwenty = run({ pos: 0, speed: 0 }, 5000, 120, 350, 1000 / 120).pos
  assert.ok(Math.abs(sixty - onetwenty) / sixty < 0.05, `60Hz ${sixty.toFixed(0)} vs 120Hz ${onetwenty.toFixed(0)}`)
}

// Bounded: never faster than the ceiling, never slower than the floor while
// anything waits, and a long stall (background tab) is not one giant step.
{
  const fast = run({ pos: 0, speed: 0 }, 1e6, 120)
  assert.ok(fast.speed <= MAX_CPS + 1e-6)
  const slow = paceStep({ pos: 0, speed: 0 }, 1, FRAME, 700)
  assert.ok(slow.pos >= (MIN_CPS * FRAME) / 1000 - 1e-9 || slow.pos === 1)
  const stalled = paceStep({ pos: 0, speed: MAX_CPS }, 1e6, 10_000, 350)
  assert.ok(stalled.pos <= MAX_CPS * 0.1 + 1e-6, `a 10s gap advances at most 100ms worth, got ${stalled.pos}`)
}

// A slower setting runs further behind at the same moment (a backlog under the
// ceiling, where the lag and not MAX_CPS decides the speed).
{
  const gentle = run({ pos: 0, speed: 0 }, 300, 30, lagFor("gentle")).pos
  const quick = run({ pos: 0, speed: 0 }, 300, 30, lagFor("quick")).pos
  assert.ok(gentle < quick, `gentle ${gentle.toFixed(0)} < quick ${quick.toFixed(0)}`)
}

console.log("stream-pace: ok")
