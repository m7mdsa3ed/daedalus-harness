import type { ReactNode } from "react"
import { Video } from "@remotion/media"
import { AbsoluteFill, Easing, interpolate, staticFile, useCurrentFrame, useVideoConfig } from "remotion"

export type Mode = "light" | "dark"

/** Where the camera looks at second `t`: a point of the app and how close. */
export type Look = { t: number; x: number; y: number; zoom: number }
/** A press by the pointer or a finger, in seconds and the app's own pixels. */
export type Press = { t: number; x: number; y: number; from?: [number, number] }

export const DESKTOP = { width: 1200, height: 750 }
export const PHONE = { width: 390, height: 844 }

const travel = Easing.bezier(0.65, 0, 0.2, 1)
const clamp = { extrapolateLeft: "clamp", extrapolateRight: "clamp" } as const
export const ease = (t: number, from: number, to: number, easing = Easing.bezier(0.16, 1, 0.3, 1)) => interpolate(t, [from, to], [0, 1], { ...clamp, easing })

function look(looks: Look[], t: number) {
  const times = looks.map((l) => l.t)
  const at = (key: "x" | "y" | "zoom") => (looks.length === 1 ? looks[0][key] : interpolate(t, times, looks.map((l) => l[key]), { ...clamp, easing: travel }))
  return { x: at("x"), y: at("y"), zoom: at("zoom") }
}

function Pointer({ press, t }: { press: Press; t: number }) {
  const [fx, fy] = press.from ?? [press.x + 190, press.y + 130]
  const move = interpolate(t, [press.t - 0.9, press.t - 0.12], [0, 1], { ...clamp, easing: travel })
  const seen = ease(t, press.t - 0.9, press.t - 0.65) * (1 - ease(t, press.t + 0.8, press.t + 1.1))
  const down = interpolate(t, [press.t - 0.08, press.t, press.t + 0.16], [1, 0.82, 1], clamp)
  return (
    <svg width={24} height={24} viewBox="0 0 24 24" style={{ position: "absolute", left: fx + (press.x - fx) * move, top: fy + (press.y - fy) * move, opacity: seen, scale: String(down), transformOrigin: "4px 3px", overflow: "visible" }}>
      <path d="M4 3l6.5 17 2.4-7.1L20 10.5z" fill="#0a0a0a" stroke="#fff" strokeWidth={1.6} strokeLinejoin="round" />
    </svg>
  )
}

function Finger({ press, t }: { press: Press; t: number }) {
  const seen = ease(t, press.t - 0.45, press.t - 0.15) * (1 - ease(t, press.t + 0.1, press.t + 0.5))
  const size = 44 * interpolate(t, [press.t - 0.45, press.t, press.t + 0.5], [1.5, 0.85, 1.7], clamp)
  return <div style={{ position: "absolute", left: press.x - size / 2, top: press.y - size / 2, width: size, height: size, borderRadius: size, background: "rgb(140 140 140 / 0.5)", border: "1.5px solid rgb(255 255 255 / 0.7)", boxSizing: "border-box", opacity: seen }} />
}

/** A recording seen through a camera that never shows past its edge. */
export function Recording({ name, mode, looks, presses = [], start = 0, phone = false, width, height }: { name: string; mode: Mode; looks: Look[]; presses?: Press[]; start?: number; phone?: boolean; width: number; height: number }) {
  const { fps } = useVideoConfig()
  const t = useCurrentFrame() / fps + start
  const app = phone ? PHONE : DESKTOP
  const { x, y, zoom } = look(looks, t)
  const scale = (width / app.width) * zoom
  const left = Math.min(0, Math.max(width - app.width * scale, width / 2 - x * scale))
  const top = Math.min(0, Math.max(height - app.height * scale, height / 2 - y * scale))
  return (
    <div style={{ position: "relative", width, height, overflow: "hidden" }}>
      <div style={{ position: "absolute", width: app.width, height: app.height, transformOrigin: "0 0", transform: `translate(${left}px, ${top}px) scale(${scale})` }}>
        <Video muted src={staticFile(`${name}-${mode}.mp4`)} trimBefore={Math.round(start * fps)} style={{ width: app.width, height: app.height, display: "block" }} />
        {presses.map((press) => (phone ? <Finger key={press.t} press={press} t={t} /> : <Pointer key={press.t} press={press} t={t} />))}
      </div>
    </div>
  )
}

export function Fill({ children, color }: { children: ReactNode; color: string }) {
  return <AbsoluteFill style={{ background: color }}>{children}</AbsoluteFill>
}
