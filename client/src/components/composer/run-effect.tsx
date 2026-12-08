/* ── What the composer wears while a turn runs ──
   The reader's pick (View options > Composer > While a turn runs). Smoke is
   the original drifting haze (`SmokeGlow`); the rest are drawn by CSS keyed on
   `data-run-effect` (index.css, "Composer run effects"). Every one is
   decorative — the transcript, the Stop key and the status line say the same
   thing in words — held still and dimmed while the turn is paused, and still
   under calm motion or reduced motion. The card must be positioned. */
import { SmokeGlow } from "@/components/ui/smoke-glow"
import type { ComposerRunEffect } from "@/lib/layout-options"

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
  return (
    <span
      aria-hidden
      data-run-effect={effect}
      data-paused={paused || calm || undefined}
      className="composer-run pointer-events-none absolute inset-0 rounded-[inherit]"
    >
      {/* Dots is the one effect with parts of its own: three marks in the
          card's top-right corner, each a beat behind the last. */}
      {effect === "dots" && (
        <>
          <i />
          <i />
          <i />
        </>
      )}
    </span>
  )
}
