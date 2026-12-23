/* ── Surface motion: the Panel's, for every surface ──
   How a floating thing arrives was spelled once per primitive — a popover at
   150ms on `ease`, a select and a tooltip at 100ms, a dialog at 100ms, a
   view sliding at 200ms on its own curve — so a menu, the select beside it and
   the tooltip over both moved like three libraries. These are the Panel's
   (`ui/panel.tsx`) lifted out, so every surface opens, grows, swaps a view and
   lets its rows rise the same way, on the app's spring (`ease-glide`,
   `lib/glide.ts`).

   What opens and closes is a *transition* (Base UI's `data-starting-style` /
   `data-ending-style`), never a keyframe: a menu closed while it is still
   opening turns round from where it is, where a keyframe jumped to its first
   frame. What only ever arrives keeps `animate-in`.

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
  "origin-(--transform-origin) transition-[opacity,scale,translate] duration-(--spring-glide-dur) ease-glide data-starting-style:scale-95 data-starting-style:opacity-0 data-ending-style:scale-95 data-ending-style:opacity-0 data-ending-style:duration-(--dur-fast) data-[side=bottom]:data-starting-style:-translate-y-2 data-[side=top]:data-starting-style:translate-y-2 data-[side=left]:data-starting-style:translate-x-2 data-[side=right]:data-starting-style:-translate-x-2 data-[side=inline-end]:data-starting-style:-translate-x-2 data-[side=inline-start]:data-starting-style:translate-x-2 motion-reduce:transition-none"

/** A centred modal (dialog, alert): the same fade and scale, with no side to
    drift from. It names `translate` for the keyboard's sake: `cn` it after
    `KEYBOARD_CENTER`, whose own transition list would drop the other two. */
export const MODAL_MOTION =
  "transition-[opacity,scale,translate] duration-(--spring-glide-dur) ease-glide data-starting-style:scale-95 data-starting-style:opacity-0 data-ending-style:scale-95 data-ending-style:opacity-0 data-ending-style:duration-(--dur-fast) motion-reduce:transition-none"

/** The scrim behind a modal. */
export const BACKDROP_MOTION =
  "transition-opacity duration-(--spring-glide-dur) ease-glide data-starting-style:opacity-0 data-ending-style:opacity-0 data-ending-style:duration-(--dur-fast) motion-reduce:transition-none"

/** Something that appears once, on mount, with no open/closed state to read
    (a floating window, a selection toolbar, a chip that turns up). */
export const MOUNT_MOTION = "animate-in fade-in-0 zoom-in-95 duration-(--spring-glide-dur) ease-glide motion-reduce:animate-none"

/** A view swapped in place (a panel's sub-view, a filter box unfolding). The
    caller adds the direction: `slide-in-from-end-4`, `slide-in-from-top-1`. */
export const VIEW_MOTION = "animate-in fade-in-0 duration-(--spring-glide-dur) ease-glide motion-reduce:animate-none"

/** A box following its content's height. */
export const SIZE_MOTION = "transition-[height] duration-(--spring-glide-dur) ease-glide motion-reduce:transition-none"
