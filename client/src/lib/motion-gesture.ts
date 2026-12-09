/* ── Summoning the assistant with a motion ──
   Two gestures, one picked per device and both off by default
   (docs/plans/voice-assistant.md "The mobile gesture"):

   - **shake**: three strong jolts, alternating direction, inside 800 ms;
   - **twist**: a flick around the phone's long axis and back inside 600 ms,
     like a double wrist turn — the screen and the mic stay facing the person.

   The detectors are pure functions over a window of samples, so they are
   checked on recorded and synthetic traces (`motion-gesture.check.mjs`)
   without a device. The hook listens only while the page is visible: the web
   cannot read sensors with the screen off or the app in the background. */
import * as React from "react"

import type { AssistantGesture, GestureSensitivity } from "./assistant-prefs"

/** One `devicemotion` reading: acceleration without gravity (m/s²) and the
    rotation rate (deg/s). `gamma` is around the device's y axis, its long one. */
export interface MotionSample {
  t: number
  x: number
  y: number
  z: number
  alpha: number
  beta: number
  gamma: number
}

const SHAKE_G: Record<GestureSensitivity, number> = { gentle: 11, normal: 15, firm: 20 }
const TWIST_DPS: Record<GestureSensitivity, number> = { gentle: 180, normal: 250, firm: 330 }

const SHAKE_WINDOW_MS = 800
const SHAKE_PEAKS = 3
const TWIST_WINDOW_MS = 600
/** After a fire (or a dismissal), nothing fires for this long. */
export const GESTURE_COOLDOWN_MS = 2000

/**
 * Three peaks above the threshold, each on the opposite side of the last along
 * its dominant axis, all inside the window. A step while walking jolts one way
 * and never reaches the threshold three times alternating; a phone dropped on a
 * desk is one jolt.
 */
export function detectShake(samples: readonly MotionSample[], sensitivity: GestureSensitivity): boolean {
  const threshold = SHAKE_G[sensitivity]
  const end = samples.at(-1)?.t ?? 0
  let peaks = 0
  let lastSign = 0
  let lastAxis = -1
  let inPeak = false
  for (const s of samples) {
    if (end - s.t > SHAKE_WINDOW_MS) continue
    const magnitude = Math.hypot(s.x, s.y, s.z)
    if (magnitude < threshold) {
      inPeak = false
      continue
    }
    if (inPeak) continue
    inPeak = true
    const axes = [s.x, s.y, s.z]
    let axis = 0
    for (let i = 1; i < 3; i++) if (Math.abs(axes[i]!) > Math.abs(axes[axis]!)) axis = i
    const sign = Math.sign(axes[axis]!)
    if (peaks > 0 && axis === lastAxis && sign === lastSign) continue
    if (peaks > 0 && axis !== lastAxis) peaks = 0
    peaks += 1
    lastSign = sign
    lastAxis = axis
    if (peaks >= SHAKE_PEAKS) return true
  }
  return false
}

/** A turn around the long axis past the threshold one way, then the other, inside the window. */
export function detectTwist(samples: readonly MotionSample[], sensitivity: GestureSensitivity): boolean {
  const threshold = TWIST_DPS[sensitivity]
  const end = samples.at(-1)?.t ?? 0
  let first: { sign: number; t: number } | null = null
  for (const s of samples) {
    if (end - s.t > TWIST_WINDOW_MS) continue
    if (Math.abs(s.gamma) < threshold) continue
    const sign = Math.sign(s.gamma)
    if (!first) first = { sign, t: s.t }
    else if (sign !== first.sign && s.t - first.t <= TWIST_WINDOW_MS) return true
  }
  return false
}

/** Feeds samples, keeps a one-second window, and holds the cooldown. */
export class GestureDetector {
  private samples: MotionSample[] = []
  private quietUntil = 0
  private readonly kind: Exclude<AssistantGesture, "off">
  private readonly sensitivity: GestureSensitivity

  constructor(kind: Exclude<AssistantGesture, "off">, sensitivity: GestureSensitivity) {
    this.kind = kind
    this.sensitivity = sensitivity
  }

  /** True when this sample completes the gesture. */
  push(sample: MotionSample): boolean {
    this.samples.push(sample)
    while (this.samples.length && sample.t - this.samples[0]!.t > 1000) this.samples.shift()
    if (sample.t < this.quietUntil) return false
    const fired = this.kind === "shake" ? detectShake(this.samples, this.sensitivity) : detectTwist(this.samples, this.sensitivity)
    if (fired) this.cooldown(sample.t)
    return fired
  }

  cooldown(now: number): void {
    this.quietUntil = now + GESTURE_COOLDOWN_MS
    this.samples = []
  }
}

export const motionSupported = typeof window !== "undefined" && typeof window.DeviceMotionEvent !== "undefined"

type PermissionCtor = { requestPermission?: () => Promise<"granted" | "denied"> }

/** Whether this browser asks before handing out motion (iOS Safari does). */
export const motionNeedsPermission =
  motionSupported && typeof (window.DeviceMotionEvent as unknown as PermissionCtor).requestPermission === "function"

/** Ask for motion access; must run inside a user gesture on iOS. True elsewhere. */
export async function requestMotionPermission(): Promise<boolean> {
  if (!motionNeedsPermission) return motionSupported
  try {
    return (await (window.DeviceMotionEvent as unknown as PermissionCtor).requestPermission!()) === "granted"
  } catch {
    return false
  }
}

/**
 * Calls `onFire` when the gesture is made, while `enabled` and the page is
 * visible. A device that reports only `accelerationIncludingGravity` has
 * gravity taken out with a low-pass estimate of it.
 */
export function useMotionGesture(
  gesture: AssistantGesture,
  sensitivity: GestureSensitivity,
  enabled: boolean,
  onFire: () => void,
): void {
  const onFireRef = React.useRef(onFire)
  onFireRef.current = onFire
  const [visible, setVisible] = React.useState(() => typeof document === "undefined" || document.visibilityState === "visible")
  React.useEffect(() => {
    const read = () => setVisible(document.visibilityState === "visible")
    document.addEventListener("visibilitychange", read)
    return () => document.removeEventListener("visibilitychange", read)
  }, [])
  React.useEffect(() => {
    if (!motionSupported || gesture === "off" || !enabled || !visible) return
    const detector = new GestureDetector(gesture, sensitivity)
    const gravity = { x: 0, y: 0, z: 0 }
    const onMotion = (event: DeviceMotionEvent) => {
      let { x, y, z } = event.acceleration ?? { x: null, y: null, z: null }
      if (x === null || y === null || z === null) {
        const g = event.accelerationIncludingGravity
        if (!g || g.x === null || g.y === null || g.z === null) return
        gravity.x = 0.9 * gravity.x + 0.1 * g.x
        gravity.y = 0.9 * gravity.y + 0.1 * g.y
        gravity.z = 0.9 * gravity.z + 0.1 * g.z
        x = g.x - gravity.x
        y = g.y - gravity.y
        z = g.z - gravity.z
      }
      const r = event.rotationRate
      const fired = detector.push({ t: event.timeStamp, x, y, z, alpha: r?.alpha ?? 0, beta: r?.beta ?? 0, gamma: r?.gamma ?? 0 })
      if (fired) onFireRef.current()
    }
    window.addEventListener("devicemotion", onMotion)
    return () => window.removeEventListener("devicemotion", onMotion)
  }, [gesture, sensitivity, enabled, visible])
}
