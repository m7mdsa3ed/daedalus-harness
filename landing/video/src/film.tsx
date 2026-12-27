import "@fontsource-variable/archivo/wdth.css"
import type { CSSProperties, ReactNode } from "react"
import { AbsoluteFill, Easing, Sequence, interpolate, useCurrentFrame, useVideoConfig } from "remotion"

import { Laptop } from "../../src/components/computer"
import { Phone as Handset } from "../../src/components/phone"
import { Ring } from "../../src/components/ring"
import { clip } from "./clips"
import { Recording, ease } from "./stage"

/* The launch film, in the page's own language: one field of colour for each
   thing the app does, each sliding over the last, and the ring turning behind. */
const FIELDS = {
  sea: { ground: "#1450f5", ring: "#0d3fd0", ink: "#ffffff" },
  sun: { ground: "#ffcd2e", ring: "#f5b800", ink: "#0b1118" },
  pine: { ground: "#0a5a47", ring: "#0d6b55", ink: "#ffffff" },
  sky: { ground: "#b9d9ff", ring: "#9cc6f7", ink: "#0b1118" },
  coral: { ground: "#ff7d5c", ring: "#f7663f", ink: "#0b1118" },
}
type Field = keyof typeof FIELDS

/** How long a scene slides in over the one before it, in seconds. */
const SLIDE = 0.7
const slide = Easing.bezier(0.7, 0, 0.16, 1)
const useTime = () => useCurrentFrame() / useVideoConfig().fps

function Lines({ lines, size, from }: { lines: string[]; size: number; from: number }) {
  const t = useTime()
  return lines.map((line, n) => (
    <div key={line} style={{ overflow: "hidden", padding: `0 0.06em ${size * 0.12}px 0`, marginBottom: -size * 0.12 }}>
      <div style={{ fontSize: size, fontWeight: 750, fontStretch: "118%", letterSpacing: "-0.045em", lineHeight: 0.98, whiteSpace: "nowrap", transform: `translateY(${(1 - ease(t, from + n * 0.08, from + n * 0.08 + 0.8)) * 112}%)` }}>{line}</div>
    </div>
  ))
}

function Scene({ field, ring, seconds, first, children }: { field: Field; ring: { x: number; y: number; size: number; turn: number }; seconds: number; first?: boolean; children: ReactNode }) {
  const t = useTime()
  const { ground, ring: tone, ink } = FIELDS[field]
  const inn = first ? 1 : ease(t, 0, SLIDE, slide)
  const turned = ease(t, 0.1, 1.9, Easing.bezier(0.65, 0, 0.2, 1))
  // It is pushed back a little while the next scene slides over it.
  const under = interpolate(t, [seconds, seconds + SLIDE], [0, 1], { extrapolateLeft: "clamp", extrapolateRight: "clamp", easing: slide })
  return (
    <AbsoluteFill style={{ background: ground, color: ink, fontFamily: '"Archivo Variable"', transform: `translateY(${(1 - inn) * 100 - under * 18}%)`, overflow: "hidden" }}>
      <Ring style={{ position: "absolute", left: ring.x - ring.size / 2, top: ring.y - ring.size / 2, width: ring.size, height: ring.size, color: tone, rotate: `${ring.turn - 90 * (1 - turned)}deg` }} />
      {children}
    </AbsoluteFill>
  )
}

/** A device that comes up onto its field. */
function Stand({ children, style }: { children: ReactNode; style: CSSProperties }) {
  const t = useTime()
  const up = ease(t, 0.15, 1.25)
  return <div style={{ position: "absolute", transform: `translateY(${(1 - up) * 320}px) scale(${0.94 + 0.06 * up})`, ...style }}>{children}</div>
}

function OnLaptop({ name, start, width }: { name: string; start: number; width: number }) {
  const { looks, presses } = clip(name)
  const screen = Math.round(width * 0.828)
  return <Laptop style={{ width }}><Recording name={name} mode="light" looks={looks} presses={presses} start={start} width={screen} height={Math.round(screen * 0.625)} /></Laptop>
}

function OnPhone({ name, start, width }: { name: string; start: number; width: number }) {
  const { looks, presses } = clip(name)
  const screen = Math.round((width * 390) / 414)
  return <Handset dark={false} style={{ width }}><Recording phone name={name} mode="light" looks={looks} presses={presses} start={start} width={screen} height={Math.round((screen * 844) / 390)} /></Handset>
}

const words = { position: "absolute", top: 0, bottom: 0, display: "flex", flexDirection: "column", justifyContent: "center" } as const

const SCENES: { seconds: number; node: (seconds: number, first: boolean) => ReactNode }[] = [
  {
    seconds: 2.4,
    node: (s, first) => (
      <Scene first={first} seconds={s} field="sea" ring={{ x: 1500, y: 560, size: 1180, turn: 0 }}>
        <div style={{ ...words, left: 110 }}><Lines lines={["Your agents,", "your machine"]} size={176} from={0.2} /></div>
      </Scene>
    ),
  },
  {
    seconds: 5.7,
    node: (s) => (
      <Scene seconds={s} field="coral" ring={{ x: 1240, y: 540, size: 1000, turn: 90 }}>
        <div style={{ ...words, left: 90 }}><Lines lines={["Say what", "you want", "done"]} size={104} from={0.35} /></div>
        <Stand style={{ left: 640, top: 200 }}><OnLaptop name="thread" start={1.9} width={1200} /></Stand>
      </Scene>
    ),
  },
  {
    seconds: 3.7,
    node: (s) => (
      <Scene seconds={s} field="sun" ring={{ x: 560, y: 540, size: 1000, turn: 180 }}>
        <div style={{ ...words, left: 1040 }}><Lines lines={["Say yes", "from your", "pocket"]} size={136} from={0.35} /></div>
        <Stand style={{ left: 335, top: 68 }}><OnPhone name="pocket" start={1.2} width={450} /></Stand>
      </Scene>
    ),
  },
  {
    seconds: 5,
    node: (s) => (
      <Scene seconds={s} field="pine" ring={{ x: 1240, y: 540, size: 1000, turn: -90 }}>
        <div style={{ ...words, left: 90 }}><Lines lines={["Let one", "lead the", "others"]} size={112} from={0.35} /></div>
        <Stand style={{ left: 640, top: 200 }}><OnLaptop name="workflow" start={0.2} width={1200} /></Stand>
      </Scene>
    ),
  },
  {
    seconds: 3.4,
    node: (s) => (
      <Scene seconds={s} field="sky" ring={{ x: 680, y: 540, size: 1000, turn: 0 }}>
        <div style={{ ...words, left: 1350 }}><Lines lines={["Keep", "what you", "like"]} size={108} from={0.35} /></div>
        <Stand style={{ left: 80, top: 200 }}><OnLaptop name="changes" start={0} width={1200} /></Stand>
      </Scene>
    ),
  },
  {
    seconds: 3,
    node: (s) => (
      <Scene seconds={s} field="sea" ring={{ x: 960, y: 540, size: 1500, turn: 90 }}>
        <AbsoluteFill style={{ alignItems: "center", justifyContent: "center", gap: 30 }}>
          <div><Lines lines={["Daedalus"]} size={250} from={0.4} /></div>
          <div style={{ overflow: "hidden", fontSize: 44, fontWeight: 500 }}>Runs on a server you own</div>
        </AbsoluteFill>
      </Scene>
    ),
  },
]
export const FILM_SECONDS = SCENES.reduce((sum, scene) => sum + scene.seconds, 0)

export function Film() {
  const { fps } = useVideoConfig()
  let at = 0
  return (
    <AbsoluteFill style={{ background: FIELDS.sea.ground }}>
      {SCENES.map(({ seconds, node }, n) => {
        const from = Math.round(at * fps)
        at += seconds
        const last = n === SCENES.length - 1
        return <Sequence key={n} from={from} durationInFrames={Math.round((seconds + (last ? 0 : SLIDE)) * fps)} premountFor={fps}>{node(seconds, n === 0)}</Sequence>
      })}
    </AbsoluteFill>
  )
}
