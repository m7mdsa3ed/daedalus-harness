/* ── The shape every reading of the thread wears ──
   The 24px trigger (`READING_TRIGGER`, `ReadingFace`) over a popover
   (`ReadingPopoverContent`) that the composer footer's end cluster is made
   of — and `Ring`, the dial two of those readings print a number inside. Everything else in this folder that draws a
   reading is one of them; nothing here knows what is being read. */
import * as React from "react"

import { Button } from "@/components/ui/button"
import { PanelContent } from "@/components/ui/panel"
import { PanelRightOpenIcon } from "lucide-react"
import { useOpenInspector, type InspectorTab } from "@/lib/inspector"
import { cn } from "@/lib/utils"

/** The last row of a reading's popover: the same reading, full height, in the
    thread's inspector. Draws nothing where there is no inspector to open (the
    landing console's composer). `onOpen` closes the popover first. */
export function OpenInInspector({
  tab,
  onOpen,
  label = "Open in inspector",
}: {
  tab: InspectorTab
  onOpen?: () => void
  label?: string
}) {
  const open = useOpenInspector()
  if (!open) return null
  return (
    <Button
      variant="ghost"
      size="xs"
      className="-mx-2 last:-mb-2 justify-start text-muted-foreground hover:text-foreground"
      onClick={() => {
        onOpen?.()
        open(tab)
      }}
    >
      <PanelRightOpenIcon aria-hidden data-icon="inline-start" />
      {label}
    </Button>
  )
}

/** A reading's list inside its popover: capped by the room the popover has
    (`--available-height`), never by the viewport. */
export const READING_LIST = "max-h-[min(20rem,var(--available-height))] overflow-y-auto overscroll-contain"

/** The popover every reading opens: one width (`w-72`, `w-80` for a list of
    paths), one heading row (the title, a count or fact at its end), the body,
    and the one thing to do about it at the foot. */
export function ReadingPopoverContent({
  heading,
  headingClassName,
  meta,
  action,
  wide = false,
  align = "end",
  side = "top",
  className,
  children,
}: {
  heading: React.ReactNode
  /** Extra classes on the title (a live reading's shimmer). */
  headingClassName?: string
  /** A count or a fact at the heading's end. */
  meta?: React.ReactNode
  action?: React.ReactNode
  /** `w-80`, for a list of paths. */
  wide?: boolean
  align?: "start" | "center" | "end"
  side?: "top" | "bottom"
  className?: string
  children?: React.ReactNode
}) {
  return (
    <PanelContent layout="card" align={align} side={side} className={cn(wide ? "w-80" : "w-72", "gap-2", className)}>
      <div className="flex items-baseline justify-between gap-2">
        <p className={cn("min-w-0 text-sm font-medium", headingClassName)}>{heading}</p>
        {meta !== undefined && meta !== null && (
          <span className="shrink-0 text-xs tabular-nums text-muted-foreground">{meta}</span>
        )}
      </div>
      {children}
      {action}
    </PanelContent>
  )
}

/** `thin` is for a ring drawn large enough to hold a figure: the stroke the
    24px mark wears scales into a heavy band at 48px+ and leaves a hole too
    small for its own label, so the large ring runs a hairline at the edge. */
export function Ring({ percent, className, thin }: { percent: number; className?: string; thin?: boolean }) {
  const stroke = thin ? 1.25 : 2
  const radius = thin ? 12 - stroke / 2 - 0.25 : 8.5
  const circumference = 2 * Math.PI * radius

  return (
    <svg aria-hidden viewBox="0 0 24 24" className={cn("size-6 -rotate-90", className)}>
      <circle cx="12" cy="12" r={radius} fill="none" strokeWidth={stroke} stroke="currentColor" className="opacity-15" />
      <circle
        cx="12"
        cy="12"
        r={radius}
        fill="none"
        strokeWidth={stroke}
        strokeLinecap="round"
        stroke="currentColor"
        strokeDasharray={circumference}
        strokeDashoffset={circumference * (1 - percent / 100)}
      />
    </svg>
  )
}

/* ── One row of faces, so one size ──
   The kernel of the cluster: a 24px ghost button (`icon-xs`) holding a *face* —
   the mark where the panel is narrow, and the mark inside a pill with its words
   where there is room. Every reading wears that one face, and the dials are no
   exception — a 24px dial beside a 14px glyph is two rows pretending to be one,
   which is exactly what it looked like.

   The mark is **inside** the pill, not beside it. Kept beside, the two were a
   glyph that happened to have words after it and the eye had to join them; in
   the pill they are one chip, which is the shape the app's own counts already
   wear (`ChipBadge`). `ReadingFace` is the one place that split is decided, so
   no call site spells it and none can draw the two dresses at once. */

/** How big a reading's mark is — the dial in `Ring` or a lucide glyph. */
export const READING_MARK = "size-3.5"

/** A composer key's glyph (the toolbar, "+", Enhance): 14px in the 24px
    (`icon-xs`) or 32px (`icon-sm`) key. `READING_MARK`'s 16px filled two thirds
    of a 24px key, which made the row — the filled Send and Stop above all —
    read heavier than the text it sits under. */
export const KEY_MARK = "size-3.5"

/** The button geometry, minus the mark's own colour. */
export const READING_TRIGGER =
  "relative shrink-0 rounded-pill w-auto! gap-1 px-1"

/**
 * The trigger geometry for a reading whose words are never dropped.
 *
 * `size="icon-xs"` is a 24px *square*, which is right for a bare mark and wrong
 * the moment a pill is inside it: `always` keeps the pill on every width, so
 * the square would leave the words hanging out of the button — over the reading
 * beside it. `w-auto` takes the width off the control so it sizes to its
 * contents; the height stays the row's 24px, so the cluster is still one row.
 * `max-w` is the caller's, since only it knows how long its own value may run.
 */
export const READING_TRIGGER_ALWAYS = "w-auto! max-w-40 min-w-0 px-1"

/**
 * The count that rides the mark on a narrow panel — the badge's other dress.
 *
 * Never both at once: a reading that has room to write its count in words wears
 * the badge and hides this, and one that does not wears this. `min-w` rather
 * than a fixed `size`, so a two-character count (`42`, `9+`) still fits the
 * bubble without pushing the mark off its 24px square.
 *
 * **One dress, no tone.** It used to come in two — the readings that were still
 * running wore `primary` and the settled ones `secondary` — and a cluster of
 * four marks came out with two different counts on it, which read as two
 * meanings where there was only one (a number on a mark). The tone went; every
 * count in the shelf now wears the same chip, and it is **verbatim** the one
 * `ChipBadge` draws a sliver's count in (`composer-strip.tsx`), so a count
 * reads the same wherever the strip draws it — footer bubble or sliver,
 * running or settled. What is local here is only *where* it sits (pinned to
 * the mark's top-end corner) and that it hides itself where the words are on
 * screen.
 */
export function ReadingBubble({
  children,
  className,
}: {
  children: React.ReactNode
  className?: string
}) {
  return (
    /* Inline beside the mark, in the mark's own ink: a count is part of the
       reading, not a notification stuck on its corner. */
    <span className={cn("text-xs font-medium tabular-nums @panel-sm:hidden", className)}>
      {children}
    </span>
  )
}

/**
 * The words a reading grows, in a pill that *carries the mark*.
 *
 * The icon goes inside the badge rather than beside it. A mark floating next to
 * a label is two things sharing a button — it reads as a glyph that happens to
 * have words after it, and the pair is what the eye has to join. A pill holding
 * both is one reading, and it is the shape the app's own chips already have
 * (`ChipBadge`, the `Badge` primitive), so a cluster of readings scans as a row
 * of chips. Small on purpose (`text-xs` — under the button's own `text-sm`), on the
 * same ring those two sit on. No ground of its own: the strip draws its items
 * bare, and the button's hover is the only frame a reading wears.
 *
 * It carries the panel breakpoint itself (`hidden @panel-sm:inline-flex`), so a
 * reading never has to remember when it may speak — it asks for the badge and
 * the width decides. Where the pill is not drawn, the caller draws the mark
 * alone: that is `ReadingFace`'s job, and it is why this takes `icon` rather
 * than expecting it as a sibling.
 */
export function ReadingBadge({
  children,
  icon,
  always = false,
  className,
}: {
  children: React.ReactNode
  /** The mark, drawn inside the pill at the same `READING_MARK` size it wears
      bare — one mark, one size, whichever dress it is in. */
  icon?: React.ReactNode
  /** Keep the words on a narrow panel too. For a label that is never dropped —
      `always` reads as the same badge, it only changes when it is drawn. */
  always?: boolean
  className?: string
}) {
  return (
    <span
      className={cn(
        /* The pair is one flex *row* in both dresses. It used to go `inline` on
           a wide panel, and Tailwind's own preflight makes an `svg` a block —
           so the mark and the words stacked, which is the one thing a chip must
           never do. `inline-flex` throughout: the panel width decides *whether*
           the pill is drawn, never how it lays out.

           Tall enough for the mark rather than for the type: the icon is
           `READING_MARK` (16px) in both dresses, so the pill clears it
           (`h-5` + `py-0`) instead of shrinking it to fit a 10px line. One mark,
           one size, so the reading does not change weight when the panel does.

           `max-w-full` so the pill can never be wider than the button it is in
           — the words ellipsis instead, which is what the truncating span below
           is for. */
        "inline-flex h-5 max-w-full min-w-0 items-center gap-1 text-xs leading-none font-medium whitespace-nowrap",
        !always && "hidden @panel-sm:inline-flex",
        className
      )}
    >
      {icon}
      {/* The label is its own flex item so that *it* is what truncates: a caller
          with a name that can run long (the project's `max-w-40`) gets the
          ellipsis on the words, never on the pill's own padding. */}
      <span data-reading-label="" className="min-w-0 truncate">{children}</span>
    </span>
  )
}

/**
 * The face of a reading: the mark alone where the panel is narrow, the mark
 * inside the pill with its words where there is room.
 *
 * One component for the split, so the two dresses can never be drawn together
 * (two marks in one button) or missed together (a reading with no face at all),
 * and so eight call sites do not each spell the same breakpoint. `after` is the
 * trailing dress a count wears on a narrow panel (`ReadingBubble`, which hides
 * itself wherever the words are on screen), so a reading's whole face is one
 * line at its call site.
 */
export function ReadingFace({
  icon,
  label,
  labelClass,
  always = false,
  after,
}: {
  icon: React.ReactNode
  label: React.ReactNode
  /** Extra classes on the pill. */
  labelClass?: string
  /** The badge's own `always` — and it takes the bare mark with it, because the
      pill that keeps the words already keeps the icon. */
  always?: boolean
  after?: React.ReactNode
}) {
  return (
    <>
      {/* `inline-flex` and not a bare span: the mark is a direct flex child of
          the button in the pill dress, and a plain span around it would put an
          inline SVG on a text baseline — a descender's worth of space under the
          glyph, enough to sit the mark a hair off the pill's centreline. */}
      {!always && (
        <span className="@panel-sm:hidden inline-flex items-center justify-center">{icon}</span>
      )}
      <ReadingBadge icon={icon} always={always} className={labelClass}>
        {label}
      </ReadingBadge>
      {after}
    </>
  )
}
