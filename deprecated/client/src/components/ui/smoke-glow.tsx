/* ── A wait drawn as smoke on an edge ──
   The composer while a turn runs and every queued or steering row waiting on
   it wear the same light: a few soft puffs breathing along the top edge,
   half outside the box and half in (`.smoke-glow`, index.css). The puffs'
   places and clocks are seeded here, once per mount, at random — a wait that looked the
   same every time read as a progress bar, which it is not. Decorative: the
   words around it say what is happening. The parent must be positioned and
   must not clip its top edge. */
import * as React from "react"

import { cn } from "@/lib/utils"

const rand = (min: number, max: number) => min + Math.random() * (max - min)

export function SmokeGlow({
  colors = ["var(--primary)"],
  puffs = 3,
  paused,
  className,
}: {
  /** One colour per puff, cycled; the theme's chart hues for a rainbow wait. */
  colors?: string[]
  puffs?: number
  /** Hold every puff where it is, dimmed. */
  paused?: boolean
  /** Sizing and placement: the band's top offset and height, e.g. `-top-10 h-20`. */
  className?: string
}) {
  const [seeds] = React.useState(() =>
    Array.from({ length: puffs }, (_, index) => {
      const breathe = rand(3.5, 6.5)
      return {
        // Spread along the band, each jittered off its even share, so the
        // haze fills the edge without the puffs standing in a row.
        x: ((index + 0.5) / puffs) * 100 + rand(-12, 12),
        breathe,
        // A negative delay starts the puff part-way through a breath, so a
        // fresh mount is already alive rather than every puff fading in at once.
        delay: -rand(0, breathe * 2),
        width: rand(30, 55),
      }
    })
  )
  return (
    <span aria-hidden data-paused={paused || undefined} className={cn("smoke-glow", className)}>
      {seeds.map((seed, index) => (
        <i
          key={index}
          style={
            {
              "--smoke-c": colors[index % colors.length],
              "--smoke-x": `${seed.x}%`,
              "--smoke-breathe": `${seed.breathe}s`,
              "--smoke-delay": `${seed.delay}s`,
              "--smoke-w": `${seed.width}%`,
            } as React.CSSProperties
          }
        />
      ))}
    </span>
  )
}
