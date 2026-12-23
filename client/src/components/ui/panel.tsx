/* ── Panel: the one floating surface ──
   Every dropdown and every popover in the app is a Panel: a Base UI popover
   whose content keeps a stack of views. A submenu is not a second popup flying
   out beside the first — its trigger pushes a view, the view slides in inside
   the same panel, and the panel resizes to it. Escape and ArrowLeft step back
   out of a view and close from the root; ArrowRight opens a row's view; the
   arrow keys walk the rows of the view in front (Up/Down from a filter box too),
   Home and End jump to its ends, PageUp and PageDown move a screenful, Tab and
   Shift+Tab cycle the view's stops without leaving the panel, and typing the
   start of a row's label jumps to it. In a right-to-left panel the forward and
   back arrows swap sides with the chevrons they mirror.

   Two layouts, one shell. `layout="menu"` (the default) is a list of rows;
   `layout="card"` is free content — a form, a reading, a calendar — padded and
   gapped like the popovers it replaced. Both wear the same radius, ring,
   shadow, open motion and auto-height.

   The parts keep the names a menu has (Item, CheckboxItem, RadioGroup/Item,
   Label, Group, Separator, Shortcut, Sub/SubTrigger/SubContent) so a menu reads
   as one, and the composed rows (`PanelRow`, `PanelSection`, `PanelSubmenu`,
   `PanelNote`) are built on them for the settings-shaped panels.

   **A sub-view is owned by its trigger.** `PanelSubContent` portals into a
   layer the panel keeps for it, so a picker stays one self-contained component
   (its state, its hooks). Layers below the top of the stack stay mounted and
   hidden, which keeps a nested view's source alive while the reader is deeper. */
import * as React from "react"
import { createPortal } from "react-dom"
import { Popover as PopoverPrimitive } from "@base-ui/react/popover"
import { useRender } from "@base-ui/react/use-render"
import { mergeProps } from "@base-ui/react/merge-props"
import { CheckIcon, ChevronLeftIcon, ChevronRightIcon, SearchIcon, XIcon } from "lucide-react"
import { Glider } from "@/components/ui/glider"
import { useCoarsePointer } from "@/hooks/use-device"
import { useReveal } from "@/hooks/use-reveal"
import { type Source, growRun, sourceOf } from "@/lib/grow-run"
import { SIZE_MOTION, VIEW_MOTION } from "@/lib/surface-motion"
import { cn } from "@/lib/utils"
import { VIEW_ROOT as ROOT, useViewStack, viewLayerMotion, type ViewStack } from "@/lib/view-stack"

/* ── Keyboard: the pure half ──
   The panel's key handling is written as decisions over plain values so it can
   be checked without a DOM (src/lib/panel-keys.check.mjs). nextRow is where a
   navigation key lands; typing is typeahead's, which follows the menus
   pattern: characters typed inside a short window accumulate into the string
   being matched, a repeated single character cycles the rows that start with
   it, and anything else is matched as a prefix from just after the row in
   front. */

/** How far a PageUp/PageDown moves: a screenful of rows. */
export const PANEL_PAGE = 10

/** After this pause, the next character starts a new typeahead string. */
export const PANEL_TYPEAHEAD_MS = 500

/** The index a navigation key lands on, wrapping at both ends. */
export function nextRow(key: string, at: number, count: number): number {
  if (count <= 0) return -1
  if (key === "Home") return 0
  if (key === "End") return count - 1
  if (key === "PageDown") return Math.min(count - 1, (at < 0 ? -1 : at) + PANEL_PAGE)
  if (key === "PageUp") return Math.max(0, (at < 0 ? count : at) - PANEL_PAGE)
  if (key === "ArrowDown") return (at + 1) % count
  if (key === "ArrowUp") return at <= 0 ? count - 1 : at - 1
  return at
}

/** What a row is found by: its own label when it names one, else its words,
    collapsed and lowercased. The "the" in front of a row is the matcher's
    business (typeaheadIndex), not the label's: stripping it here would make
    the full word untypeable, and "The Hague" is found by "the" as well as
    by "h". */
export function panelRowLabel(label: string | undefined, text: string): string {
  const own = (label ?? "").trim().toLowerCase()
  if (own) return own
  return text.trim().replace(/\s+/g, " ").toLowerCase()
}

/** Whether a key begins or continues a typeahead string: a printable key
    with no modifier held. Space is a button's own activation, and arrows
    and shortcuts are checked before this is ever asked. */
export function isTypeaheadKey(key: string, modifiers: { ctrl?: boolean; meta?: boolean; alt?: boolean }): boolean {
  if (modifiers.ctrl || modifiers.meta || modifiers.alt) return false
  return key.length === 1 && key !== " "
}

/** The row a typeahead string lands on, searching from just after the row
    in front and wrapping once. A buffer of one repeated character ("sss")
    cycles the rows starting with that character instead of looking for a
    label that starts "sss". A row is also found by its words without a
    leading "the" — the way a reader scans a list — while the full string
    still matches the unstripped label, since both forms are tried. */
export function typeaheadIndex(labels: string[], buffer: string, at: number): number {
  if (!buffer || labels.length === 0) return -1
  const repeated = buffer.length > 1 && [...buffer].every((ch) => ch === buffer[0])
  const needle = repeated ? buffer[0] : buffer
  const matches = (label: string) =>
    label.startsWith(needle) || (label.startsWith("the ") && label.slice(4).startsWith(needle))
  const start = at < 0 ? 0 : (at + 1) % labels.length
  for (let step = 0; step < labels.length; step++) {
    const index = (start + step) % labels.length
    /* The row in front is the last resort, not the first find: a full-string
       prefix wraps all the way around to it ("the" on "The Hague"), and
       landing where you already are reads as the key doing nothing. */
    if (index !== at && matches(labels[index])) return index
  }
  return at >= 0 && matches(labels[at]) ? at : -1
}

/** Merge a keypress into the running typeahead string, expiring it after a
    pause. A repeated character simply grows the buffer; the matcher reads
    its repetition as "cycle". */
export function typeaheadBuffer(current: string, key: string, lastAt: number, now: number): string {
  const fresh = !current || now - lastAt > PANEL_TYPEAHEAD_MS
  return (fresh ? "" : current) + key.toLowerCase()
}

/* ── State ── */

/* The view stack is `lib/view-stack.ts`'s, shared with the thread's step
   groups; a panel adds where a right-click opened it and its close. */
type PanelRootState = ViewStack & {
  open: boolean
  /** Where a right-click opened it; the content anchors there. */
  point: { x: number; y: number } | null
  openAt: (x: number, y: number) => void
  close: () => void
}

const PanelContext = React.createContext<PanelRootState | null>(null)

/** The nearest panel's view stack and its close; null outside one. */
// eslint-disable-next-line react-refresh/only-export-components -- the hook belongs with its provider
export function usePanel(): PanelRootState | null {
  return React.useContext(PanelContext)
}

/* ── Root ── */

export function Panel({
  open: openProp,
  defaultOpen = false,
  onOpenChange,
  onOpenChangeComplete,
  modal,
  triggerId,
  children,
}: {
  open?: boolean
  defaultOpen?: boolean
  /** The id of the trigger a controlled panel anchors to. */
  triggerId?: PopoverPrimitive.Root.Props["triggerId"]
  onOpenChange?: (open: boolean, details?: PopoverPrimitive.Root.ChangeEventDetails) => void
  onOpenChangeComplete?: (open: boolean) => void
  modal?: PopoverPrimitive.Root.Props["modal"]
  children: React.ReactNode
}) {
  const [openState, setOpenState] = React.useState(defaultOpen)
  const open = openProp ?? openState
  const notify = React.useRef(onOpenChange)
  React.useEffect(() => {
    notify.current = onOpenChange
  })
  const setOpen = React.useCallback(
    (next: boolean, details?: PopoverPrimitive.Root.ChangeEventDetails) => {
      if (openProp === undefined) setOpenState(next)
      notify.current?.(next, details)
    },
    [openProp]
  )

  const [point, setPoint] = React.useState<{ x: number; y: number } | null>(null)
  const views = useViewStack()
  const { stack, back, reset } = views
  const close = React.useCallback(() => setOpen(false), [setOpen])
  const openAt = React.useCallback(
    (x: number, y: number) => {
      setPoint({ x, y })
      /* A second right-click elsewhere re-anchors an open panel at the root. */
      reset()
      setOpen(true)
    },
    [reset, setOpen]
  )

  const state = React.useMemo<PanelRootState>(
    () => ({ ...views, open, point, openAt, close }),
    [views, open, point, openAt, close]
  )

  return (
    <PanelContext.Provider value={state}>
      <PopoverPrimitive.Root
        open={open}
        modal={modal}
        triggerId={triggerId}
        onOpenChange={(next, details) => {
          /* Escape is "back" until there is nowhere to go back to. */
          if (!next && details.reason === "escape-key" && stack.length > 1) {
            details.cancel()
            back()
            return
          }
          setOpen(next, details)
        }}
        onOpenChangeComplete={(next) => {
          /* After the exit animation, so the root does not flash in as it fades. */
          if (!next) {
            setPoint(null)
            reset()
          }
          onOpenChangeComplete?.(next)
        }}
      >
        {children}
      </PopoverPrimitive.Root>
    </PanelContext.Provider>
  )
}

export function PanelTrigger(props: PopoverPrimitive.Trigger.Props) {
  return <PopoverPrimitive.Trigger data-slot="panel-trigger" {...props} />
}

/** How long a touch is held before it counts as a right-click. */
const LONG_PRESS_MS = 500
/** Bubbles from a `PanelContextTrigger` as its menu opens. */
export const PANEL_PRESS_EVENT = "panel-context-press"
const LONG_PRESS_SLOP = 10

/**
 * Opens the panel at the pointer on a right-click (or a long press on touch),
 * as a context menu does. The element it draws — or the one given as
 * `render`, merged so no wrapper DOM is added — is the area that answers.
 *
 * A handler of the caller's that calls `event.preventBaseUIHandler()` on
 * `contextmenu` keeps the browser's own menu (`yieldToTextSelection`).
 */
export function PanelContextTrigger({
  render,
  className,
  ref,
  ...props
}: React.ComponentPropsWithRef<"div"> & { render?: useRender.ComponentProps<"div">["render"] }) {
  const state = usePanel()
  const press = React.useRef<{ x: number; y: number; timer: number } | null>(null)
  const fired = React.useRef(false)
  const cancelPress = () => {
    if (press.current) window.clearTimeout(press.current.timer)
    press.current = null
  }
  React.useEffect(() => cancelPress, [])
  /* Said on the element as well: a drag that starts from the same touch
     (the phone's tab strip) has to know the touch is already spent. */
  const open = (from: Element, x: number, y: number) => {
    from.dispatchEvent(new CustomEvent(PANEL_PRESS_EVENT, { bubbles: true }))
    state?.openAt(x, y)
  }
  return useRender({
    render,
    ref,
    defaultTagName: "div",
    props: mergeProps<"div">(
      {
        className: cn("select-none", className),
        onContextMenu: (event: React.MouseEvent<HTMLDivElement>) => {
          event.preventDefault()
          open(event.currentTarget, event.clientX, event.clientY)
        },
        onPointerDown: (event: React.PointerEvent<HTMLDivElement>) => {
          fired.current = false
          if (event.pointerType !== "touch") return
          const { clientX: x, clientY: y, currentTarget: from } = event
          cancelPress()
          press.current = {
            x,
            y,
            timer: window.setTimeout(() => {
              press.current = null
              fired.current = true
              open(from, x, y)
            }, LONG_PRESS_MS),
          }
        },
        onPointerMove: (event: React.PointerEvent<HTMLDivElement>) => {
          const at = press.current
          if (at && Math.hypot(event.clientX - at.x, event.clientY - at.y) > LONG_PRESS_SLOP) cancelPress()
        },
        onPointerUp: cancelPress,
        onPointerCancel: cancelPress,
        /* The tap a long press ends in is not also a click on the row. */
        onClickCapture: (event: React.MouseEvent<HTMLDivElement>) => {
          if (!fired.current) return
          fired.current = false
          event.preventDefault()
          event.stopPropagation()
        },
      },
      props,
      { "data-slot": "panel-context-trigger" } as React.ComponentProps<"div">
    ),
  })
}

/** Closes the nearest panel; `render` it around a button of your own. */
export const PanelClose = PopoverPrimitive.Close

/** A no-op kept for the shape of a menu: every panel part is already portaled. */
export function PanelPortal({ children }: { children?: React.ReactNode }) {
  return <>{children}</>
}

/* ── Reveal ── */

/** Past this many rows the stagger stops growing: a long list should not take
    longer to arrive than a short one. */
/** Content that arrives after its view opened (a list that was loading) rises
    in the same way the view's own rows did. `revealKey` replays it. */
export function PanelReveal({
  children,
  revealKey,
  className,
}: {
  children: React.ReactNode
  revealKey?: unknown
  className?: string
}) {
  const ref = React.useRef<HTMLDivElement>(null)
  useReveal(ref, revealKey)
  return (
    <div ref={ref} style={INHERIT} className={cn("min-w-0", className)}>
      {children}
    </div>
  )
}

/* ── Skeletons ── */

const SHIMMER = "skeleton-shimmer rounded-md bg-muted"

/** One row that is waiting: the shape of a `PanelRow`, swept rather than pulsed. */
export function PanelSkeletonRow({ icon = true, description = false, value = false }: {
  icon?: boolean
  description?: boolean
  value?: boolean
}) {
  return (
    <div data-reveal-item="" aria-hidden className="flex min-h-8 items-center gap-2 px-2 py-1.5 pointer-coarse:min-h-10">
      {icon && <span className={cn(SHIMMER, "size-4 shrink-0 rounded-full")} />}
      <span className="flex min-w-0 flex-1 flex-col gap-1">
        <span className={cn(SHIMMER, "h-3 w-[var(--panel-skeleton-w,60%)]")} />
        {description && <span className={cn(SHIMMER, "h-2.5 w-2/5 opacity-70")} />}
      </span>
      {value && <span className={cn(SHIMMER, "h-3 w-12 shrink-0")} />}
    </div>
  )
}

/** A list that is loading: `rows` placeholder rows of slightly varied widths,
    announced once for a screen reader. */
export function PanelSkeleton({
  rows = 4,
  icon = true,
  description = false,
  value = false,
  label = "Loading",
}: {
  rows?: number
  icon?: boolean
  description?: boolean
  value?: boolean
  label?: string
}) {
  const widths = ["62%", "48%", "71%", "55%", "40%", "66%"]
  return (
    <div role="status" aria-label={label} className="flex flex-col">
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} style={{ "--panel-skeleton-w": widths[i % widths.length] } as React.CSSProperties}>
          <PanelSkeletonRow icon={icon} description={description} value={value} />
        </div>
      ))}
    </div>
  )
}

/* ── Search ── */

/** Case-insensitive substring, over what the reader can see plus the id they
    may have pasted. Deliberately not fuzzy: these are model ids and paths,
    where a subsequence match is mostly noise. One rule for what "search" means
    in any panel. */
export function panelFilter<T extends { value: string; name: string; group?: string; hint?: string; details?: string[] }>(
  items: T[],
  query: string
): T[] {
  const q = query.trim().toLowerCase()
  if (!q) return items
  return items.filter((item) =>
    [item.name, item.value, item.group ?? "", item.hint ?? "", ...(item.details ?? [])].some((field) =>
      field.toLowerCase().includes(q)
    )
  )
}

/** A panel's filter box, as the option a view or a content takes. */
export type PanelSearchOptions = {
  value: string
  onChange: (value: string) => void
  /** What is being searched, for the placeholder and the accessible name. */
  label: string
  /** Start folded into an icon that opens the box. Defaults to a touch
      device, where a box that takes the caret on open is a keyboard that
      covers the list the reader opened the panel to see. */
  collapsed?: boolean
}

function useSearchUi(search: PanelSearchOptions | undefined) {
  const coarse = useCoarsePointer()
  const collapsible = search ? (search.collapsed ?? coarse) : false
  /* A query the reader already typed keeps the box open. */
  const [expanded, setExpanded] = React.useState(() => !!search?.value)
  const [tapped, setTapped] = React.useState(false)
  if (!search) return { toggle: null, field: null }
  const shown = !collapsible || expanded
  const name = search.label.toLowerCase()
  const toggle = collapsible ? (
    <button
      type="button"
      aria-label={`Search ${name}`}
      aria-expanded={expanded}
      onClick={() => {
        setTapped(!expanded)
        setExpanded(!expanded)
        if (expanded) search.onChange("")
      }}
      className={cn(
        "flex size-7 shrink-0 items-center justify-center rounded-full text-muted-foreground outline-none transition-[color,background-color,transform] hover:bg-muted hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50 active:scale-90 pointer-coarse:size-9",
        expanded && "bg-muted text-foreground"
      )}
    >
      {expanded ? <XIcon className="size-4" /> : <SearchIcon className="size-4" />}
    </button>
  ) : null
  const field = shown ? (
    <div className={cn("relative mb-1 shrink-0 slide-in-from-top-1", VIEW_MOTION)}>
      <SearchIcon aria-hidden className="pointer-events-none absolute start-3 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
      <input
        /* On a touch device only the reader's tap puts the caret here. */
        autoFocus={!collapsible || tapped}
        data-panel-input=""
        type="search"
        enterKeyHint="search"
        value={search.value}
        onChange={(event) => search.onChange(event.target.value)}
        onKeyDown={(event) => {
          /* Escape clears a query before it closes anything. With no query
             it steps back a view, as it does everywhere else in the panel:
             re-dispatched on the popup, whose own handler owns exactly that,
             where this one has already stopped the native event reaching it.
             Home and End in here stay the text's own; ArrowUp and ArrowDown
             are the popup's, and walk the rows from the caret. */
          if (event.key === "Escape") {
            event.preventDefault()
            event.stopPropagation()
            if (search.value) search.onChange("")
            else
              (event.target as HTMLElement)
                .closest<HTMLElement>('[data-slot="panel-content"]')
                ?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))
          }
        }}
        placeholder={`Search ${name}…`}
        aria-label={`Search ${name}`}
        className="w-full rounded-xl bg-muted/50 py-2 ps-8 pe-3 text-base outline-none transition-colors placeholder:text-muted-foreground focus:bg-muted md:text-sm [&::-webkit-search-cancel-button]:hidden"
      />
    </div>
  ) : null
  return { toggle, field }
}

/**
 * A filter box on its own, for content with no view header (a panel's root).
 * Folded, it is a slim bar: the words of the box and the icon that opens it,
 * so the reader can see the list is searchable without a keyboard rising.
 */
export function PanelSearch(props: PanelSearchOptions) {
  const { toggle, field } = useSearchUi(props)
  return (
    <>
      {toggle && !field && (
        <div className="mb-1 flex shrink-0 items-center justify-between gap-2 ps-2.5 text-xs text-muted-foreground">
          <span className="truncate">Search {props.label.toLowerCase()}</span>
          {toggle}
        </div>
      )}
      {field && (
        <div className="flex shrink-0 items-start gap-1">
          <div className="min-w-0 flex-1">{field}</div>
          {toggle}
        </div>
      )}
    </>
  )
}

/* ── Content ── */

const SHELL =
  "relative isolate z-50 flex max-h-(--available-height) flex-col overflow-x-hidden overflow-y-auto overscroll-contain rounded-2xl bg-popover text-sm text-popover-foreground border border-border shadow-2xl outline-hidden"

const LAYOUT = {
  menu: "w-(--anchor-width) min-w-48 p-1.5",
  card: "w-72 gap-4 p-4",
} as const

/* The content's own flex layout reaches its children through the wrappers the
   panel puts between them (the height follower, the view layer), so a caller's
   `gap-2` or `items-center` on the content still lays out what it passed. */
const INHERIT: React.CSSProperties = {
  display: "inherit",
  flexDirection: "inherit",
  flexWrap: "inherit",
  gap: "inherit",
  alignItems: "inherit",
  justifyContent: "inherit",
}

/** The rows the arrow keys walk, in the view in front. A row at
    `tabIndex={-1}` is one a composite inside the panel walks itself (a
    roving radio group), so the panel steps over it to the group's one stop. */
const FOCUSABLE = '[data-panel-row]:not(:disabled):not([data-disabled]):not([tabindex="-1"]), [data-panel-input]'

/**
 * Follows its content's height with a transition. Layout sizes, never a
 * bounding rect: the popup opens with a scale transform, and a transformed
 * rect would lock the height a few percent short. The first measurement is
 * applied without a transition, so opening does not also grow from zero, and
 * the content is clipped only while it moves — at rest a focus ring may reach
 * into the padding.
 */
export function AutoHeight({ children }: { children: React.ReactNode }) {
  const inner = React.useRef<HTMLDivElement>(null)
  const [size, setSize] = React.useState<{ height: number; animate: boolean } | null>(null)
  const [moving, setMoving] = React.useState(false)
  React.useLayoutEffect(() => {
    const el = inner.current
    if (!el) return
    const apply = () => {
      const height = el.offsetHeight
      setSize((current) => {
        if (current && Math.abs(current.height - height) < 0.5) return current
        if (current) setMoving(true)
        return { height, animate: current !== null }
      })
    }
    apply()
    const observer = new ResizeObserver(apply)
    observer.observe(el)
    return () => observer.disconnect()
  }, [])
  return (
    <div
      style={{ ...INHERIT, ...(size ? { height: size.height } : {}) }}
      onTransitionEnd={(event) => event.target === event.currentTarget && setMoving(false)}
      className={cn(
        "min-h-0 shrink-0",
        moving && "overflow-hidden",
        size?.animate && SIZE_MOTION
      )}
    >
      <div ref={inner} style={INHERIT} className="h-fit min-w-0">
        {children}
      </div>
    </div>
  )
}

/* The panel comes out of what opened it and goes back into it
   (`lib/grow-run.ts`). Beside the popup and not in it, because the popup clips
   and this is outside it on the way. A right-click has only a point to come out
   of. A reader who asked for less movement gets the panel, there and gone. */
function PanelGround({ open, anchor, point }: {
  open: boolean
  anchor: PopoverPrimitive.Positioner.Props["anchor"]
  point: PanelRootState["point"]
}) {
  const ref = React.useRef<HTMLDivElement>(null)
  const run = React.useRef<ReturnType<typeof growRun> | null>(null)
  const latest = React.useRef({ anchor, point })
  const placed = React.useRef(point)
  React.useLayoutEffect(() => {
    latest.current = { anchor, point: point ?? latest.current.point }
  })
  React.useLayoutEffect(() => {
    const ground = ref.current
    /* Not its next sibling: Base UI puts focus guards round the popup. */
    const popup = ground?.parentElement?.querySelector<HTMLElement>(":scope > [data-slot='panel-content']")
    if (!ground?.parentElement || !popup) return
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches || document.visibilityState !== "visible") return
    if (!open) return run.current?.shrink()
    let trigger: Element | null = null
    const source = (): Source | null => {
      const { anchor: given, point: at } = latest.current
      if (at) return { box: { x: at.x, y: at.y, width: 2, height: 2 }, round: 8 }
      const own = typeof given === "function" ? given() : given && "current" in given ? given.current : given
      if (own instanceof Element) return sourceOf(own)
      if (own) return { box: own.getBoundingClientRect(), round: 8 }
      /* Kept: a trigger stops naming its panel the moment the panel is closed. */
      trigger = popup.ownerDocument.querySelector(`[aria-controls="${CSS.escape(popup.id)}"]`) ?? trigger
      return trigger?.isConnected ? sourceOf(trigger) : null
    }
    run.current ??= growRun(ground, popup, ground.parentElement, source)
    run.current.grow()
  }, [open])
  React.useLayoutEffect(() => {
    if (placed.current && point && placed.current !== point) run.current?.move()
    placed.current = point
  }, [point])
  React.useEffect(
    () => () => {
      run.current?.stop()
      run.current = null
    },
    []
  )
  return <div ref={ref} aria-hidden data-slot="panel-ground" className="pointer-events-none absolute top-0 left-0 hidden" />
}

const layerMotion = viewLayerMotion

export function PanelContent({
  className,
  layout = "menu",
  side = "bottom",
  align,
  sideOffset = 4,
  alignOffset = 0,
  anchor,
  collisionPadding = 12,
  children,
  onKeyDown,
  search,
  ...props
}: PopoverPrimitive.Popup.Props &
  Pick<PopoverPrimitive.Positioner.Props, "side" | "align" | "sideOffset" | "alignOffset" | "anchor" | "collisionPadding"> & {
    /** `menu`: a list of rows. `card`: free content, padded and gapped. */
    layout?: keyof typeof LAYOUT
    /** A filter box above the root view's content. */
    search?: PanelSearchOptions
  }) {
  const state = usePanel()
  const rootLayer = React.useRef<HTMLDivElement>(null)
  useReveal(rootLayer)
  /* Opened by a right-click: anchored to that point, not to a trigger. */
  const at = state?.point
  const pointAnchor = React.useMemo(
    () =>
      at
        ? { getBoundingClientRect: () => DOMRect.fromRect({ x: at.x, y: at.y, width: 0, height: 0 }) }
        : undefined,
    [at]
  )
  const layerOf = (id: string): HTMLElement | null | undefined =>
    id === ROOT ? rootLayer.current : state?.target(id)

  /* The caret follows the reader into a view and back out of it: the opener
     on the way back, else an explicit target, the picked choice, the first row. */
  const top = state?.top ?? ROOT
  const previousTop = React.useRef(top)
  React.useEffect(() => {
    const left = previousTop.current
    previousTop.current = top
    if (!state || left === top || state.motion === 0) return
    const frame = requestAnimationFrame(() => {
      const opener = state.motion === -1 ? state.openerOf(left) : undefined
      const scope = layerOf(top)
      const target =
        (opener?.isConnected ? opener : null) ??
        scope?.querySelector<HTMLElement>("[data-autofocus]") ??
        scope?.querySelector<HTMLElement>('[aria-checked="true"]:not(:disabled)') ??
        scope?.querySelector<HTMLElement>(FOCUSABLE)
      target?.focus({ preventScroll: true })
      target?.scrollIntoView?.({ block: "nearest" })
    })
    return () => cancelAnimationFrame(frame)
  })

  /* The typeahead string lives here, over the popup rather than the view:
     it dies with the panel, and a view opened by typing starts its own. */
  const typeahead = React.useRef({ buffer: "", at: 0 })
  const keys = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (!state || event.defaultPrevented) return
    /* A chord is somebody else's key — the palette, the sidebar, the browser.
       Without this guard Ctrl+ArrowDown resized a pane and Alt+ArrowDown
       walked the tab strip, each of them also moving the panel's caret. */
    if (event.ctrlKey || event.metaKey || event.altKey) return
    const el = event.target instanceof HTMLElement ? event.target : null
    const onRow = !!el?.closest("[data-panel-row]")
    const onBack = !!el?.closest("[data-panel-back]")
    const inFilter = !!el?.closest("[data-panel-input]")
    /* Only from a row, the back button, the popup itself or a filter box: a
       card's own fields keep their arrow keys. The back button is in scope
       from the first key, so the caret can leave it by arrow as well as by
       Tab — it is a stop of the view it heads, not a place keys die. */
    if (!onRow && !onBack && !inFilter && el !== event.currentTarget) return
    const scope = layerOf(state.top)
    const rows = [...(scope?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? [])]
    const show = (index: number) => {
      const row = rows[index]
      if (!row) return
      row.focus({ preventScroll: true })
      row.scrollIntoView({ block: "nearest" })
    }
    const focusRow = (index: number) => {
      if (rows.length === 0) return
      event.preventDefault()
      show(index)
    }
    /* Forward is the way into a view and back is the way out, and in a
       right-to-left panel (the chevrons already mirror) "forward" is the
       left-hand arrow. */
    const rtl = scope?.closest("[dir]")?.getAttribute("dir") === "rtl"
    const forwardKey = rtl ? "ArrowLeft" : "ArrowRight"
    const backKey = rtl ? "ArrowRight" : "ArrowLeft"
    if (event.key === backKey && !inFilter && state.depth > 0) {
      event.preventDefault()
      state.back()
      return
    }
    if (event.key === forwardKey && (onRow || onBack)) {
      const row = el?.closest("[data-panel-push]")
      if (row instanceof HTMLElement) {
        event.preventDefault()
        row.click()
      }
      return
    }
    /* Tab cycles the stops of the view in front instead of leaving the panel
       for whatever is behind it. From a filter box it only ever pulls the
       caret in; leaving the panel is the reader's to ask for (Escape, or Tab
       again from a stop that is not a row — the toggle, a card field). */
    if (event.key === "Tab" && (onRow || onBack || inFilter)) {
      const backButton = scope?.querySelector<HTMLElement>("[data-panel-back]")
      const stops = [...(backButton ? [backButton] : []), ...rows]
      if (stops.length === 0) return
      const at = stops.indexOf(document.activeElement as HTMLElement)
      const next = event.shiftKey
        ? (at <= 0 ? stops.length - 1 : at - 1)
        : at < 0
          ? 0
          : (at + 1) % stops.length
      event.preventDefault()
      stops[next]?.focus({ preventScroll: true })
      stops[next]?.scrollIntoView({ block: "nearest" })
      return
    }
    const navKeys = ["ArrowDown", "ArrowUp", "Home", "End", "PageDown", "PageUp"]
    if (navKeys.includes(event.key)) {
      /* Home and End in a filter box are the text's own. PageUp and PageDown
         page the rows from anywhere in the view, filter box included. */
      if (inFilter && (event.key === "Home" || event.key === "End")) return
      typeahead.current.buffer = ""
      const at = rows.indexOf(document.activeElement as HTMLElement)
      focusRow(nextRow(event.key, at, rows.length))
      return
    }
    /* Typing a row's name lands on it. From a card's own fields it never
       fires — the words are the field's — and a query already in the filter
       box owns the keys that go there. */
    if (inFilter || !onRow || !isTypeaheadKey(event.key, { ctrl: event.ctrlKey, meta: event.metaKey, alt: event.altKey })) return
    const now = Date.now()
    const buffer = typeaheadBuffer(typeahead.current.buffer, event.key, typeahead.current.at, now)
    typeahead.current = { buffer, at: now }
    const labels = rows.map((row) =>
      panelRowLabel(row.getAttribute("data-panel-typeahead") ?? undefined, row.textContent ?? "")
    )
    const found = typeaheadIndex(labels, buffer, rows.indexOf(document.activeElement as HTMLElement))
    if (found >= 0) {
      event.preventDefault()
      show(found)
    }
  }

  return (
    <PopoverPrimitive.Portal>
      <PopoverPrimitive.Positioner
        side={pointAnchor && !anchor ? "bottom" : side}
        align={pointAnchor && !anchor ? "start" : (align ?? (layout === "card" ? "center" : "start"))}
        sideOffset={pointAnchor && !anchor ? 2 : sideOffset}
        alignOffset={alignOffset}
        anchor={anchor ?? pointAnchor}
        collisionPadding={collisionPadding}
        className="isolate z-50 outline-none"
      >
        <PanelGround open={state?.open ?? true} anchor={anchor} point={state?.point ?? null} />
        <PopoverPrimitive.Popup
          data-slot="panel-content"
          data-layout={layout}
          onKeyDown={(event) => {
            onKeyDown?.(event as never)
            keys(event)
          }}
          className={(popupState) =>
            cn(SHELL, LAYOUT[layout], typeof className === "function" ? className(popupState) : className)
          }
          {...props}
        >
          <AutoHeight>
            <div
              ref={rootLayer}
              data-panel-layer={ROOT}
              style={state && top !== ROOT ? { display: "none" } : INHERIT}
              className={cn("min-w-0", state && layerMotion(state, ROOT))}
            >
              {search && <PanelSearch {...search} />}
              {children}
            </div>
            {state?.stack.slice(1).map((id) => (
              <div
                key={id}
                ref={state.layerRef(id)}
                data-panel-layer=""
                style={id === top ? INHERIT : { display: "none" }}
                className={cn("min-w-0", layerMotion(state, id))}
              />
            ))}
          </AutoHeight>
          <Glider rows='[data-slot="panel-item"]' className="rounded-xl bg-muted" />
        </PopoverPrimitive.Popup>
      </PopoverPrimitive.Positioner>
    </PopoverPrimitive.Portal>
  )
}

export function PanelHeader({ className, ...props }: React.ComponentProps<"div">) {
  return <div data-slot="panel-header" className={cn("flex flex-col gap-1 text-sm", className)} {...props} />
}

export function PanelTitle({ className, ...props }: PopoverPrimitive.Title.Props) {
  return <PopoverPrimitive.Title data-slot="panel-title" className={cn("text-base font-medium", className)} {...props} />
}

export function PanelDescription({ className, ...props }: PopoverPrimitive.Description.Props) {
  return (
    <PopoverPrimitive.Description
      data-slot="panel-description"
      className={cn("text-muted-foreground", className)}
      {...props}
    />
  )
}

/* ── Menu parts ── */

const ITEM =
  "group/panel-item relative flex min-h-8 w-full min-w-0 cursor-default items-center gap-2.5 rounded-xl px-2.5 py-1.5 text-start text-sm outline-none select-none transition-[background-color,color,transform] duration-150 active:scale-[0.985] motion-reduce:active:scale-100 hover:bg-[var(--row-ground,var(--muted))] focus-visible:bg-[var(--row-ground,var(--muted))] data-inset:ps-9 data-[variant=destructive]:text-destructive data-[variant=destructive]:hover:bg-[var(--row-ground,color-mix(in_oklab,var(--destructive)_10%,transparent))] data-[variant=destructive]:focus-visible:bg-[var(--row-ground,color-mix(in_oklab,var(--destructive)_10%,transparent))] data-disabled:pointer-events-none data-disabled:opacity-50 pointer-coarse:min-h-10 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4 data-[variant=destructive]:*:[svg]:text-destructive"

export type PanelItemProps = Omit<React.ComponentPropsWithRef<"button">, "onClick"> & {
  /** Another element to be the row (a link). */
  render?: useRender.ComponentProps<"button">["render"]
  onClick?: React.MouseEventHandler<HTMLElement>
  /** Close the panel after a click — the default for an action row. */
  closeOnClick?: boolean
  inset?: boolean
  variant?: "default" | "destructive"
  /** Accepted for a menu's shape; a panel row is always focusable. */
  nativeButton?: boolean
  /** Its typeahead label, when its words are not the name to find it by. */
  label?: string
}

export function PanelItem({
  render,
  className,
  onClick,
  closeOnClick = true,
  inset,
  variant = "default",
  disabled,
  nativeButton: _nativeButton,
  label,
  ref,
  ...props
}: PanelItemProps) {
  const state = usePanel()
  return useRender({
    render,
    ref,
    defaultTagName: "button",
    props: mergeProps<"button">(
      {
        ...(render ? {} : { type: "button" as const, disabled }),
        "aria-disabled": disabled || undefined,
        ...(label ? { "data-panel-typeahead": label } : {}),
        className: cn(ITEM, className),
        onClick: (event: React.MouseEvent<HTMLElement>) => {
          if (disabled) return
          onClick?.(event)
          if (closeOnClick && !event.defaultPrevented) state?.close()
        },
      },
      props,
      {
        "data-slot": "panel-item",
        "data-panel-row": "",
        "data-inset": inset ? "" : undefined,
        "data-variant": variant,
        "data-disabled": disabled ? "" : undefined,
      } as React.ComponentProps<"button">
    ),
  })
}

/* A check that springs in when its row is picked, and folds away when not. */
const CHECK =
  "size-4 shrink-0 transition-[opacity,transform] duration-200 ease-[cubic-bezier(0.34,1.56,0.64,1)] motion-reduce:transition-none"
const CHECK_ON = "scale-100 opacity-100"
const CHECK_OFF = "scale-50 opacity-0"

function Indicator({ on }: { on: boolean }) {
  return (
    <span data-slot="panel-item-indicator" className="pointer-events-none absolute end-2 flex items-center justify-center">
      <CheckIcon className={cn(CHECK, on ? CHECK_ON : CHECK_OFF)} />
    </span>
  )
}

export function PanelCheckboxItem({
  checked = false,
  onCheckedChange,
  closeOnClick = false,
  className,
  children,
  onClick,
  ...props
}: PanelItemProps & { checked?: boolean; onCheckedChange?: (checked: boolean) => void }) {
  return (
    <PanelItem
      role="menuitemcheckbox"
      aria-checked={checked}
      closeOnClick={closeOnClick}
      className={cn("pe-8", className)}
      onClick={(event) => {
        onClick?.(event)
        onCheckedChange?.(!checked)
      }}
      {...props}
    >
      <Indicator on={checked} />
      {children}
    </PanelItem>
  )
}

const RadioContext = React.createContext<{ value: unknown; onValueChange?: (value: string) => void } | null>(null)

export function PanelRadioGroup({
  value,
  onValueChange,
  className,
  ...props
}: Omit<React.ComponentProps<"div">, "defaultValue"> & {
  value?: string | null
  onValueChange?: (value: string) => void
}) {
  return (
    <RadioContext.Provider value={{ value, onValueChange }}>
      <div role="radiogroup" data-slot="panel-radio-group" className={cn("flex flex-col", className)} {...props} />
    </RadioContext.Provider>
  )
}

export function PanelRadioItem({
  value,
  closeOnClick = false,
  className,
  children,
  onClick,
  ...props
}: Omit<PanelItemProps, "value"> & { value: string }) {
  const group = React.useContext(RadioContext)
  const on = group?.value === value
  return (
    <PanelItem
      role="menuitemradio"
      aria-checked={on}
      closeOnClick={closeOnClick}
      className={cn("pe-8", className)}
      onClick={(event) => {
        onClick?.(event)
        if (!on) group?.onValueChange?.(value)
      }}
      {...props}
    >
      <Indicator on={on} />
      {children}
    </PanelItem>
  )
}

export function PanelGroup({ className, ...props }: React.ComponentProps<"div">) {
  return <div role="group" data-slot="panel-group" className={cn("flex flex-col", className)} {...props} />
}

export function PanelLabel({ className, inset, ...props }: React.ComponentProps<"div"> & { inset?: boolean }) {
  return (
    <div
      data-slot="panel-label"
      data-inset={inset ? "" : undefined}
      className={cn(
        "px-2.5 pt-2 pb-1 text-2xs leading-4 font-medium tracking-wider text-muted-foreground uppercase data-inset:ps-9",
        className
      )}
      {...props}
    />
  )
}

export function PanelSeparator({ className, ...props }: React.ComponentProps<"div">) {
  return <div role="separator" data-slot="panel-separator" className={cn("-mx-1.5 my-1 h-px shrink-0 bg-border/50", className)} {...props} />
}

export function PanelShortcut({ className, ...props }: React.ComponentProps<"span">) {
  return (
    <span
      data-slot="panel-shortcut"
      className={cn("ms-auto text-xs tracking-widest text-muted-foreground", className)}
      {...props}
    />
  )
}

/* ── Sub views ── */

const SubContext = React.createContext<string | null>(null)

/**
 * A view of its own, opened by its `PanelSubTrigger`. `open` / `onOpenChange`
 * are optional: told when the view opens and when it leaves the stack, and an
 * `open={false}` takes it (and anything above it) off.
 */
export function PanelSub({
  open,
  onOpenChange,
  children,
}: {
  open?: boolean
  onOpenChange?: (open: boolean) => void
  children?: React.ReactNode
}) {
  const id = React.useId()
  const state = usePanel()
  const shown = !!state?.inStack(id)
  const notify = React.useRef(onOpenChange)
  React.useEffect(() => {
    notify.current = onOpenChange
  })
  const first = React.useRef(true)
  React.useEffect(() => {
    if (first.current) {
      first.current = false
      return
    }
    notify.current?.(shown)
  }, [shown])
  React.useEffect(() => {
    if (open === false && shown) state?.popTo(id)
    if (open === true && !shown) state?.push(id)
    // Only a change of the prop drives the stack; the stack drives `shown`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])
  return <SubContext.Provider value={id}>{children}</SubContext.Provider>
}

export function PanelSubTrigger({ children, className, onClick, ...props }: Omit<PanelItemProps, "closeOnClick">) {
  const id = React.useContext(SubContext)
  const state = usePanel()
  return (
    <PanelItem
      closeOnClick={false}
      aria-haspopup="true"
      data-panel-push=""
      className={cn("group/panel-sub", className)}
      onClick={(event) => {
        onClick?.(event)
        if (id) state?.push(id)
      }}
      {...props}
    >
      {children}
      <ChevronRightIcon className="ms-auto size-4 shrink-0 text-muted-foreground transition-transform group-hover/panel-sub:translate-x-0.5 rtl:-scale-x-100" />
    </PanelItem>
  )
}

/** A sub-view's header: the back button and its title. */
export function PanelBack({ title, action }: { title?: string; action?: React.ReactNode }) {
  const state = usePanel()
  return (
    <div data-slot="panel-back" className="flex shrink-0 items-center gap-1 px-0.5 pt-0.5 pb-1">
      {state && state.depth > 0 && (
        <button
          type="button"
          onClick={state.back}
          data-panel-back=""
          aria-label="Back"
          className="flex size-7 shrink-0 items-center justify-center rounded-full text-muted-foreground outline-none transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50"
        >
          <ChevronLeftIcon className="size-4 rtl:-scale-x-100" />
        </button>
      )}
      <span className="min-w-0 flex-1 truncate text-sm font-medium">{title}</span>
      {action}
    </div>
  )
}

/** The drawn half of a sub-view: header, filter box and content, revealed
    as a unit when it mounts. A component so its hooks run only while open. */
function SubView({
  title,
  search,
  className,
  children,
  ...rest
}: Omit<React.ComponentProps<"div">, "title"> & { title: string; search?: PanelSearchOptions }) {
  const ref = React.useRef<HTMLDivElement>(null)
  useReveal(ref)
  const { toggle, field } = useSearchUi(search)
  return (
    <div ref={ref} style={INHERIT} className="min-w-0">
      <PanelBack title={title} action={toggle} />
      {field}
      <div data-slot="panel-sub-content" style={INHERIT} className={cn("min-w-0", className)} {...rest}>
        {children}
      </div>
    </div>
  )
}

export function PanelSubContent({
  title,
  search,
  className,
  children,
  ...props
}: Omit<React.ComponentProps<"div">, "title"> & {
  /** The view's heading; the opening row's label by default. */
  title?: string
  /** A filter box under the view's header — an icon in the header on touch. */
  search?: PanelSearchOptions
  /* Accepted for a submenu's shape; a view is drawn in place. */
  side?: unknown
  align?: unknown
  sideOffset?: unknown
  alignOffset?: unknown
}) {
  const id = React.useContext(SubContext)
  const state = usePanel()
  const { side: _s, align: _a, sideOffset: _so, alignOffset: _ao, ...rest } = props
  const target = id && state?.inStack(id) ? state.target(id) : undefined
  if (!id || !state || !target) return null
  return createPortal(
    <SubView title={title ?? state.titleOf(id)} search={search} className={className} {...rest}>
      {children}
    </SubView>,
    target
  )
}

/* ── Composed rows ── */

/** A labelled group: icon + small-caps label (+ hint), then its rows. Adjacent
    sections are divided by a hairline. */
export function PanelSection({
  icon: Icon,
  label,
  hint,
  children,
  className,
}: {
  icon?: React.ComponentType<{ className?: string }>
  label?: string
  hint?: React.ReactNode
  children?: React.ReactNode
  className?: string
}) {
  return (
    <section
      role="group"
      aria-label={label}
      className={cn("flex flex-col py-1 [&+&]:border-t [&+&]:border-border/50 [&+&]:pt-1.5", className)}
    >
      {label && (
        <div className="flex items-center gap-1.5 px-2 pt-1 pb-1">
          {Icon && <Icon className="size-3 shrink-0 text-muted-foreground" />}
          <span className="text-2xs leading-4 font-medium tracking-wider text-muted-foreground uppercase">{label}</span>
        </div>
      )}
      {hint && <p className="px-2 pb-1 text-2xs leading-snug text-muted-foreground">{hint}</p>}
      {children && <div className="flex flex-col">{children}</div>}
    </section>
  )
}

/** A line of words that is not a row: an empty state, a caveat. */
export function PanelNote({ children, className }: { children: React.ReactNode; className?: string }) {
  return <div className={cn("flex items-start gap-1.5 px-2 py-1.5 text-xs text-muted-foreground", className)}>{children}</div>
}

type PanelRowProps = {
  icon?: React.ComponentType<{ className?: string }>
  /** A custom leading mark instead of `icon`. */
  leading?: React.ReactNode
  label: React.ReactNode
  description?: React.ReactNode
  /** Let the description wrap instead of truncating each line. */
  wrap?: boolean
  value?: React.ReactNode
  /** Marks drawn before the value (a cost glyph, the current choice's icon). */
  trailing?: React.ReactNode
  /** Draw as a choice: a check when true, an empty slot when false. */
  selected?: boolean
  /** One of several choices that can be on together. */
  multiple?: boolean
  onSelect?: () => void
  /** Close the panel after `onSelect` (an action rather than a setting). */
  closeOnSelect?: boolean
  disabled?: boolean
  destructive?: boolean
  title?: string
  className?: string
}

function RowBody({
  icon: Icon,
  leading,
  label,
  description,
  wrap,
  value,
  trailing,
  selected,
  destructive,
}: PanelRowProps) {
  return (
    <>
      {leading ?? (Icon && <Icon className={cn("size-4 shrink-0", destructive ? "text-destructive" : "text-muted-foreground")} />)}
      <span className="flex min-w-0 flex-1 flex-col">
        <span data-panel-label="" className="min-w-0 truncate">
          {label}
        </span>
        {description && (
          <span className={cn("flex min-w-0 flex-col text-xs text-muted-foreground", wrap ? "whitespace-normal" : "*:truncate")}>
            {typeof description === "string" ? <span>{description}</span> : description}
          </span>
        )}
      </span>
      {trailing}
      {value !== undefined && value !== null && value !== "" && (
        <span className="max-w-[45%] shrink-0 truncate text-xs tabular-nums text-muted-foreground">{value}</span>
      )}
      {selected !== undefined && (
        <CheckIcon className={cn(CHECK, "text-foreground", selected ? CHECK_ON : CHECK_OFF)} />
      )}
    </>
  )
}

/**
 * One settings row: icon, label, an optional description under it, the
 * current value on the end, and a check when it is a choice (`selected`).
 */
export function PanelRow(props: PanelRowProps) {
  const { selected, multiple, onSelect, closeOnSelect, disabled, destructive, title, className } = props
  return (
    <PanelItem
      role={selected === undefined ? undefined : multiple ? "menuitemcheckbox" : "menuitemradio"}
      aria-checked={selected}
      closeOnClick={!!closeOnSelect}
      disabled={disabled}
      variant={destructive ? "destructive" : "default"}
      title={title}
      onClick={() => onSelect?.()}
      className={cn("gap-2 px-2", className)}
    >
      <RowBody {...props} />
    </PanelItem>
  )
}

/**
 * A row that opens its own view: the row in the view it sits in, and the
 * content behind it drawn into the panel when it is opened. The content is
 * mounted only while its view is on the stack, as a submenu's was.
 */
export function PanelSubmenu({
  viewTitle,
  onOpenChange,
  search,
  children,
  ...row
}: Omit<PanelRowProps, "onSelect" | "selected" | "multiple" | "closeOnSelect"> & {
  /** The view's heading; the label when it is a string. */
  viewTitle?: string
  /** A filter box for the view — see `PanelSearchOptions`. */
  search?: PanelSearchOptions
  /** Told when the view opens and when it leaves the stack. */
  onOpenChange?: (open: boolean) => void
  children: React.ReactNode
}) {
  return (
    <PanelSub onOpenChange={onOpenChange}>
      <PanelSubTrigger disabled={row.disabled} title={row.title} className={cn("gap-2 px-2", row.className)}>
        <RowBody {...row} />
      </PanelSubTrigger>
      <PanelSubContent title={viewTitle ?? (typeof row.label === "string" ? row.label : undefined)} search={search}>
        {children}
      </PanelSubContent>
    </PanelSub>
  )
}
