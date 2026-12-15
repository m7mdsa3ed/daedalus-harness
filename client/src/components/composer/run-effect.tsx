/* ── What a running turn wears ──
   The reader's pick (View options > Composer > While a turn runs), and where
   it is drawn (RunScope: the composer card, a layer at the bottom of the
   screen, or both). Smoke is the original breathing haze (SmokeGlow); the
   rest are drawn by CSS keyed on data-run-effect (index.css, "Composer run
   effects" and "Screen run effects"). Every one is decorative — the
   transcript, the Stop key and the status line say the same thing in words —
   held still and dimmed while the turn is paused, and still under calm
   motion or reduced motion. The card must be positioned; the screen layer
   is fixed and pointer-free. */
import * as React from "react"
import { SmokeGlow } from "@/components/ui/smoke-glow"
import type { ComposerRunEffect, RunScope } from "@/lib/layout-options"

/* The parts of the effects made of them. Two independent 0-1 spreads (`--r`,
   `--q`) per part come from a golden-ratio walk, so the parts never fall into
   step and the scene is the same on every render (no Math.random, which would
   redraw differently on each re-render of the composer). */
const PARTS = { spectrum: 28, embers: 14, sonar: 3 } as const
const HUES = ["--chart-1", "--chart-2", "--chart-3", "--chart-4", "--chart-5"]

function partStyle(effect: keyof typeof PARTS, i: number): React.CSSProperties {
  const n = PARTS[effect]
  const r = (i * 0.618034) % 1
  const q = (i * 0.754878 + 0.2) % 1
  const style: Record<string, string | number> = { "--r": r.toFixed(3), "--q": q.toFixed(3), "--i": i }
  if (effect === "sonar") return style as React.CSSProperties
  // Hue follows the part's place across the card; the spectrum's height
  // swells toward the middle.
  const at = i / (n - 1)
  style["--c"] = `var(${HUES[Math.min(HUES.length - 1, Math.floor(at * HUES.length))]})`
  if (effect === "spectrum") style["--e"] = (0.35 + 0.65 * Math.sin(at * Math.PI)).toFixed(3)
  return style as React.CSSProperties
}

/* The effects that read at the bottom of the screen. Orbit rings the card's
   outline and Sonar ripples from the send key — both are shapes of one small
   box, and stretched across a window they would be noise — so on the screen
   they stay on the card, whatever the scope says. Smoke is the haze along an
   edge, which is the same drawing at any width. */
export const SCREEN_RUN_EFFECTS: readonly ComposerRunEffect[] = ["smoke", "aurora", "spectrum", "embers"]

/** Whether the effect is drawn on the screen layer under this scope. */
export function effectOnScreen(effect: ComposerRunEffect, scope: RunScope): boolean {
  return scope !== "composer" && SCREEN_RUN_EFFECTS.includes(effect)
}

/** Whether the effect is drawn on the card under this scope: always, unless
 *  the reader picked screen-only and the effect goes there. */
export function effectOnComposer(effect: ComposerRunEffect, scope: RunScope): boolean {
  if (effect === "none") return false
  if (scope === "screen" && SCREEN_RUN_EFFECTS.includes(effect)) return false
  return true
}

export function ComposerRunEffect({
  effect,
  paused,
  calm,
}: {
  effect: ComposerRunEffect
  paused?: boolean
  /** Calm motion: drawn, never moving. */
  calm?: boolean
}) {
  if (effect === "none") return null
  if (effect === "smoke") return <SmokeGlow paused={paused || calm} className="-top-8 h-16" />
  const count = effect in PARTS ? PARTS[effect as keyof typeof PARTS] : 0
  return (
    <span
      aria-hidden
      data-run-effect={effect}
      data-paused={paused || calm || undefined}
      className="composer-run pointer-events-none absolute inset-0 rounded-[inherit]"
    >
      {Array.from({ length: count }, (_, i) => (
        <i key={i} style={partStyle(effect as keyof typeof PARTS, i)} />
      ))}
    </span>
  )
}

/* The same pick, drawn at the foot of the screen: a fixed, full-width band
   no taller than typical content, fading out upward so it tints the room
   the turn is happening in without sitting over the words. Smoke keeps its
   own component, stretched wide along the bottom edge; the others reuse the
   card drawings (aurora's light, spectrum's bars, embers' sparks) at screen
   width, parts and all. Mounted by ThreadView while its turn runs. */
export function ScreenRunEffect({
  effect,
  paused,
  calm,
}: {
  effect: ComposerRunEffect
  paused?: boolean
  calm?: boolean
}) {
  if (effect === "none" || !SCREEN_RUN_EFFECTS.includes(effect)) return null
  if (effect === "smoke") {
    return (
      <span aria-hidden className="screen-run pointer-events-none fixed inset-x-0 bottom-0 z-0 h-24">
        <SmokeGlow paused={paused || calm} puffs={5} colors={[...HUES].map((h) => `var(${h})`)} className="-bottom-8 h-24" />
      </span>
    )
  }
  const count = effect in PARTS ? PARTS[effect as keyof typeof PARTS] : 0
  return (
    <span
      aria-hidden
      data-run-effect={effect}
      data-paused={paused || calm || undefined}
      className="screen-run composer-run pointer-events-none fixed inset-x-0 bottom-0 z-0 h-24"
    >
      {Array.from({ length: count }, (_, i) => (
        <i key={i} style={partStyle(effect as keyof typeof PARTS, i)} />
      ))}
    </span>
  )
}
