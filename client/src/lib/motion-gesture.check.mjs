// Self-check for lib/motion-gesture.ts on synthetic traces: the gestures fire,
// and walking, a single bump and a slow turn do not. Run: pnpm test:motion-gesture
import assert from "node:assert/strict"
import { GestureDetector, detectShake, detectTwist } from "./motion-gesture.ts"

const HZ = 60
const sample = (t, over = {}) => ({ t, x: 0, y: 0, z: 0, alpha: 0, beta: 0, gamma: 0, ...over })
/** A trace of `ms` at 60 Hz, each sample shaped by `at(t)`. */
const trace = (ms, at) => Array.from({ length: Math.round((ms / 1000) * HZ) }, (_, i) => sample((i * 1000) / HZ, at((i * 1000) / HZ)))

// A shake: ~4 Hz back and forth along x at 22 m/s².
const shake = trace(700, (t) => ({ x: 22 * Math.sin((2 * Math.PI * 4 * t) / 1000) }))
// Walking: ~1.8 Hz steps, mostly vertical, peaking at 6 m/s² with some sway.
const walk = trace(4000, (t) => ({ y: 6 * Math.sin((2 * Math.PI * 1.8 * t) / 1000), x: 1.5 * Math.sin((2 * Math.PI * 0.9 * t) / 1000) }))
// Running is rougher: 12 m/s² vertical, still one-directional per stride.
const run = trace(4000, (t) => ({ y: 12 * Math.abs(Math.sin((2 * Math.PI * 1.4 * t) / 1000)) }))
// A phone set down on a desk: one jolt.
const bump = trace(600, (t) => ({ z: t > 200 && t < 240 ? -25 : 0 }))
// A twist: out past 400 deg/s and back within ~300 ms.
const twist = trace(500, (t) => ({ gamma: 420 * Math.sin((2 * Math.PI * 3 * t) / 1000) }))
// Turning the phone to read it: slow, one way, 120 deg/s.
const turn = trace(1500, (t) => ({ gamma: t < 800 ? 120 : 0 }))

const fires = (kind, sensitivity, samples) => {
  const d = new GestureDetector(kind, sensitivity)
  return samples.some((s) => d.push(s))
}

assert.ok(fires("shake", "normal", shake), "a shake fires")
assert.ok(!fires("shake", "normal", walk), "walking does not shake")
assert.ok(!fires("shake", "normal", run), "running does not shake")
assert.ok(!fires("shake", "gentle", walk), "walking does not shake, even gentle")
assert.ok(!fires("shake", "normal", bump), "a bump is one jolt")
assert.ok(!fires("shake", "firm", trace(700, (t) => ({ x: 17 * Math.sin((2 * Math.PI * 4 * t) / 1000) }))), "firm needs a harder shake")

assert.ok(fires("twist", "normal", twist), "a twist fires")
assert.ok(!fires("twist", "normal", turn), "a slow turn does not twist")
assert.ok(!fires("twist", "normal", shake), "a shake is not a twist")
assert.ok(!fires("shake", "normal", twist), "a twist is not a shake")

// One gesture, one fire: the cooldown swallows the rest of a long shake.
const long = trace(1800, (t) => ({ x: 22 * Math.sin((2 * Math.PI * 4 * t) / 1000) }))
const d = new GestureDetector("shake", "normal")
assert.equal(long.filter((s) => d.push(s)).length, 1, "a 1.8 s shake fires once")

assert.ok(detectShake(shake, "normal") && detectTwist(twist, "normal"))
console.log("motion-gesture: ok")
