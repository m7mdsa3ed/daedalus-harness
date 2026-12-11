/* ── Surface motion: the Panel's, for every surface ──
   How a floating thing arrives was spelled once per primitive — a popover at
   150ms on `ease`, a select and a tooltip at 100ms, a dialog at 100ms, a
   view sliding at 200ms on its own curve — so a menu, the select beside it and
   the tooltip over both moved like three libraries. These are the Panel's
   (`ui/panel.tsx`) lifted out, so every surface opens, grows, swaps a view and
   lets its rows rise the same way, on the one emphasized curve
   (`--ease-emphasized`, the `ease-surface` utility, index.css).

   Each constant is the motion half of a class list and nothing else — no
   colour, size or shape — so it is `cn`'d beside a surface's own look. All of
   them stand still for a reader who prefers reduced motion. */

/* The one emphasized curve, in the three spellings the app writes it in: a CSS
   declaration (`--ease-emphasized`, the `ease-surface` utility), the CSS time
   function a WAAPI animation takes (`lib/morph.ts`), and the cubic-bezier
   tuple motion's `ease` takes. Named once so a morph and an island moving on
   the same beat cannot drift apart. */
export const EMPHASIZED_CSS = "cubic-bezier(0.16, 1, 0.3, 1)"
export const EMPHASIZED_EASE = [0.16, 1, 0.3, 1] as const
/** The standard (non-emphasized) ease-out the assistant's small swaps use. */
export const STANDARD_EASE = [0.2, 0, 0, 1] as const

/** The spring a box sizes itself on: the assistant island growing between its
    pill, its card and its open body, and anything else that must land exactly
    (one percent of overshoot, on the same beat as a card's flight). Motion's
    `layout` reads it; reduced motion is the caller's `duration: 0`. */
export const SURFACE_SPRING = { type: "spring", stiffness: 380, damping: 38, mass: 0.9 } as const

/** An anchored popup (menu, select, combobox, tooltip, hover card): fades,
    scales from its anchor and drifts in from the side it opened on. Needs the
    positioner's `data-side` and `--transform-origin`, which every Base UI
    popup carries. */
export const SURFACE_MOTION =
  "origin-(--transform-origin) duration-150 ease-surface data-[side=bottom]:slide-in-from-top-2 data-[side=top]:slide-in-from-bottom-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=inline-end]:slide-in-from-left-2 data-[side=inline-start]:slide-in-from-right-2 data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95 motion-reduce:animate-none"

/** A centred modal (dialog, alert): the same fade and scale, with no side to
    drift from. */
export const MODAL_MOTION =
  "duration-150 ease-surface data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95 motion-reduce:animate-none"

/** The scrim behind a modal. */
export const BACKDROP_MOTION =
  "duration-150 ease-surface data-open:animate-in data-open:fade-in-0 data-closed:animate-out data-closed:fade-out-0 motion-reduce:animate-none"

/** Something that appears once, on mount, with no open/closed state to read
    (a floating window, a selection toolbar, a chip that turns up). */
export const MOUNT_MOTION = "animate-in fade-in-0 zoom-in-95 duration-(--dur) ease-surface motion-reduce:animate-none"

/** A view swapped in place (a panel's sub-view, a filter box unfolding). The
    caller adds the direction: `slide-in-from-end-4`, `slide-in-from-top-1`. */
export const VIEW_MOTION = "animate-in fade-in-0 duration-(--dur) ease-surface motion-reduce:animate-none"

/** A box following its content's height. */
export const SIZE_MOTION = "transition-[height] duration-(--dur) ease-surface motion-reduce:transition-none"
