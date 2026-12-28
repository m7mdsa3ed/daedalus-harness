// Self-check for lib/glide.ts: the spring (the same three facts client-rust's
// motion.rs tests) and that index.css carries the curves it prints.
// Run: pnpm test:glide
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { AT_ONCE, GLIDE, MORPH, QUICK, SLIDE, TRAIL, resting, springCss, step, still } from "./glide.ts"

const settle = (m, feel) => {
  let frames = 0
  let furthest = 0
  while (!resting(m) && frames < 1000) {
    step(m, 1 / 60, feel, 0.2)
    furthest = Math.max(furthest, m.at)
    frames++
  }
  return { frames, furthest }
}

// It arrives, stops, and barely passes its end.
for (const feel of [QUICK, GLIDE, TRAIL, MORPH, SLIDE]) {
  const m = { ...still(), to: 300 }
  const { frames, furthest } = settle(m, feel)
  assert.equal(m.at, 300)
  assert.ok(frames < 60, `${frames} frames`)
  assert.ok(furthest < 310, `went to ${furthest}`)
}

// Turned round halfway it goes on from where it is, still moving the old way.
{
  const m = { ...still(), to: 100 }
  for (let i = 0; i < 5; i++) step(m, 1 / 60, GLIDE, 0.2)
  const halfway = m.at
  assert.ok(halfway > 10 && halfway < 100)
  m.to = 0
  step(m, 1 / 240, GLIDE, 0.2)
  assert.ok(m.at > halfway, "it was moving away and has not turned yet")
  settle(m, GLIDE)
  assert.equal(m.at, 0)
}

// The size of a frame does not change the way.
{
  const fine = { ...still(), to: 1 }
  const coarse = { ...still(), to: 1 }
  for (let i = 0; i < 8; i++) step(fine, 0.01, MORPH, 0.0001)
  step(coarse, 0.08, MORPH, 0.0001)
  assert.ok(Math.abs(fine.at - coarse.at) < 0.001)
}

// Less movement is none.
{
  const m = { ...still(), to: 40 }
  step(m, 0, AT_ONCE, 0.2)
  assert.ok(resting(m) && m.at === 40)
}

const css = readFileSync(new URL("../index.css", import.meta.url), "utf8")
for (const [name, feel] of [["glide", GLIDE], ["quick", QUICK], ["slide", SLIDE]]) {
  const { ms, easing } = springCss(feel)
  assert.ok(css.includes(`--spring-${name}: ${easing};`), `index.css: --spring-${name} should be ${easing}`)
  assert.ok(css.includes(`--spring-${name}-dur: ${ms}ms;`), `index.css: --spring-${name}-dur should be ${ms}ms`)
}

console.log("glide ok")
