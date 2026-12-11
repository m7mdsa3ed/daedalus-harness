/* ── A dock panel's morph, once for every dock ──
   Every panel that opens beside a ground panel is the same gesture: it grows
   out of whatever asked for it as a card and folds back into it when it closes
   (`flyCard`, `lib/morph.ts`). The thread dock opened with it first
   (`workspace/thread-dock.tsx`); the signals builder is a dock of its own with
   the same gesture, so what its panels grow out of and land on lives here and
   each dock supplies only what is its own: the name a flight is taken off and
   landed by, and the box a `PanelLanding` wraps.

   A flight name is `ind-<id>`: one per panel, so a panel already on its way is
   not taken off twice (`pending`), and the panel that mounts lands the one its
   own id was given. The card is never a copy (`flyCard`), because a panel is a
   dock of its own, lazy and laid out by container queries a copy leaves behind.

   Both docks read calm and reduced motion and the scope's own layer inside the
   engine (`still`), so nothing here decides whether to draw — only what to draw
   from and into. */
import * as React from "react"

import { landSoon } from "@/lib/morph"

/** The flight name for a panel's opening: the reading that opened it, if one
    did, else its own id taken off at the key that stands for "a panel". */
export const panelFlight = (id: string): `ind-${string}` => `ind-${id}`

/** The box a panel opening lands on: a card grows from whatever opened it —
    a reading, the key — to this box, and the panel is shown as the card
    arrives. A layout restored with the panel already in it finds no flight and
    draws in place. A panel that is the ground the others open over (`ground`)
    lands nothing, so the transcript and the builder's canvas pass it. */
export function PanelLanding({
  id,
  ground = false,
  children,
}: {
  id: string
  /** The dock's ground panel: it is the place others open over, never an arrival. */
  ground?: boolean
  children: React.ReactNode
}) {
  const box = React.useRef<HTMLDivElement>(null)
  React.useLayoutEffect(() => {
    if (!ground) landSoon(panelFlight(id), box.current)
  }, [id, ground])
  if (ground) return <>{children}</>
  return (
    <div ref={box} data-panel-box={id} className="relative flex h-full min-h-0 min-w-0 flex-col">
      {children}
    </div>
  )
}

/** The element a panel opens out of and folds back into when no reading of its
    own is on screen: the dock's own key (the + over the transcript, the
    builder's canvas island), found by `data-panel-key`. A key that is not drawn
    has no box to fly from, so it answers null and the flight is skipped. */
export function panelKey(root: ParentNode | null | undefined): HTMLElement | null {
  const key = root?.querySelector<HTMLElement>("[data-panel-key]")
  return key && key.getClientRects().length > 0 ? key : null
}
