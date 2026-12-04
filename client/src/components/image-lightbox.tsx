import * as React from "react"
import {
  ChevronLeftIcon,
  ChevronRightIcon,
  CopyIcon,
  DownloadIcon,
  ExternalLinkIcon,
  FlipHorizontal2Icon,
  Grid2x2Icon,
  ImageOffIcon,
  MinusIcon,
  MoonIcon,
  PlusIcon,
  RotateCwIcon,
  ShrinkIcon,
  SunIcon,
  XIcon,
} from "lucide-react"

import { Button } from "@/components/ui/button"
import { Dialog, DialogClose, DialogContent, DialogTitle } from "@/components/ui/dialog"
import { Spinner } from "@/components/ui/spinner"
import { useAttachmentBlob } from "@/components/composer-attachments"
import { formatBytes } from "@/lib/attachments"
import { reportError } from "@/lib/errors"
import { toast } from "@/lib/toast"
import { cn } from "@/lib/utils"

/* ── Looking at an image someone attached ──
   One full-screen viewer for every attached picture: the ones a sent message
   carries and the ones the composer is holding. It is the library preview's
   zoom-and-pan (`files/file-preview.tsx`), grown for a lightbox — pinch and
   swipe on touch, rotate and mirror for a phone photo that came in sideways, a
   ground for a transparent PNG, a filmstrip to page through, and the ways out
   of the app (copy, save, open in a tab).

   Rotation and mirroring are the reader's view and change no bytes; editing
   what is sent is the composer's editor (`image-editor.tsx`). */

export interface LightboxItem {
  /** An attachment id: what is fetched when there is no `src` yet. */
  id: string
  name: string
  size?: number
  /** A URL already in hand (a tile's blob, an agent's inline data). */
  src?: string
}

const ZOOM_MIN = 0.05
const ZOOM_MAX = 16
const STEP = 1.25
/** Pointer travel past which a press is a drag, not a tap. */
const TAP_SLOP = 6
const DOUBLE_TAP_MS = 300
/** Horizontal travel that pages to the next image at fit. */
const SWIPE_PX = 60

type Ground = "scrim" | "checker" | "light"
const GROUNDS: Ground[] = ["scrim", "checker", "light"]
const GROUND_CLASS: Record<Ground, string> = {
  scrim: "",
  checker:
    "bg-[conic-gradient(#3f3f46_25%,#27272a_0_50%,#3f3f46_0_75%,#27272a_0)] bg-[length:20px_20px]",
  light: "bg-white",
}
const GROUND_LABEL: Record<Ground, string> = {
  scrim: "Dark ground",
  checker: "Transparency grid",
  light: "Light ground",
}

/** Buttons drawn on the scrim, which is dark whatever the theme. */
const ON_SCRIM = "text-white/85 hover:bg-white/10 hover:text-white aria-pressed:bg-white/15 aria-pressed:text-white"

const canCopyImages = () => typeof window !== "undefined" && "ClipboardItem" in window && !!navigator.clipboard?.write

/** Put an image on the clipboard as PNG — the one image type every browser's
    clipboard takes. The blob goes in as a promise so Safari still counts the
    click as the gesture that allowed it. */
export async function copyImage(src: string): Promise<void> {
  const png = fetch(src)
    .then((response) => response.blob())
    .then(async (blob) => {
      if (blob.type === "image/png") return blob
      const bitmap = await createImageBitmap(blob)
      const canvas = document.createElement("canvas")
      canvas.width = bitmap.width
      canvas.height = bitmap.height
      canvas.getContext("2d")?.drawImage(bitmap, 0, 0)
      bitmap.close()
      return new Promise<Blob>((resolve, reject) =>
        canvas.toBlob((out) => (out ? resolve(out) : reject(new Error("The image could not be converted"))), "image/png")
      )
    })
  await navigator.clipboard.write([new ClipboardItem({ "image/png": png })])
}

/** Save a URL already in hand — no second fetch. */
export function saveImage(src: string, name: string): void {
  const link = document.createElement("a")
  link.href = src
  link.download = name
  link.click()
}

export function ImageLightbox({
  items,
  index,
  onIndex,
  actions,
}: {
  items: LightboxItem[]
  index: number | null
  onIndex: (index: number | null) => void
  /** Extra buttons for the image in front (the composer's Edit and Remove). */
  actions?: (item: LightboxItem) => React.ReactNode
}) {
  const item = index === null ? undefined : items[index]
  const many = items.length > 1
  /* Every image is fetched once while the viewer is open, by its resolver, and
     the stage and the filmstrip both read the result. */
  const [fetched, setFetched] = React.useState<Record<string, { url?: string; failed: boolean }>>({})
  const onResolved = React.useCallback(
    (id: string, state: { url?: string; failed: boolean }) =>
      setFetched((prev) =>
        prev[id]?.url === state.url && prev[id]?.failed === state.failed ? prev : { ...prev, [id]: state }
      ),
    []
  )
  const srcOf = (entry: LightboxItem) => entry.src ?? fetched[entry.id]?.url
  const step = (by: number) => index !== null && onIndex((index + by + items.length) % items.length)
  const open = item !== undefined
  /* A resolver revokes its URL when the viewer closes, so what it found is
     forgotten with it. */
  React.useEffect(() => {
    if (!open) setFetched({})
  }, [open])

  return (
    <Dialog open={open} onOpenChange={(next) => !next && onIndex(null)}>
      <DialogContent
        showCloseButton={false}
        className="flex h-(--float-h) w-(--float-w) max-w-none flex-col gap-0 rounded-none bg-transparent p-0 text-white ring-0 sm:max-w-none"
        onKeyDown={(event) => {
          if (!many || event.target instanceof HTMLInputElement) return
          if (event.key === "ArrowLeft") step(-1)
          else if (event.key === "ArrowRight") step(1)
          else return
          event.preventDefault()
        }}
      >
        {open &&
          items.map((entry) =>
            entry.src ? null : <Resolver key={entry.id} id={entry.id} onResolved={onResolved} />
          )}
        {item && (
          <>
            <DialogTitle className="sr-only">{item.name}</DialogTitle>
            <Stage
              key={item.id}
              item={item}
              src={srcOf(item)}
              failed={!item.src && !!fetched[item.id]?.failed}
              index={index ?? 0}
              count={items.length}
              onStep={many ? step : undefined}
              actions={actions?.(item)}
            />
            {many && (
              <Filmstrip items={items} index={index ?? 0} srcOf={srcOf} onIndex={(next) => onIndex(next)} />
            )}
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}

function Resolver({
  id,
  onResolved,
}: {
  id: string
  onResolved: (id: string, state: { url?: string; failed: boolean }) => void
}) {
  const state = useAttachmentBlob(id)
  React.useEffect(() => onResolved(id, state), [id, state, onResolved])
  return null
}

function Stage({
  item,
  src,
  failed,
  index,
  count,
  onStep,
  actions,
}: {
  item: LightboxItem
  src?: string
  failed: boolean
  index: number
  count: number
  onStep?: (by: number) => void
  actions?: React.ReactNode
}) {
  const box = React.useRef<HTMLDivElement>(null)
  const [size, setSize] = React.useState({ w: 0, h: 0 })
  const [natural, setNatural] = React.useState<{ w: number; h: number } | null>(null)
  const [broken, setBroken] = React.useState(false)
  /** `fit` follows the box; a number is a scale the reader chose. */
  const [zoom, setZoom] = React.useState<"fit" | number>("fit")
  const [pan, setPan] = React.useState({ x: 0, y: 0 })
  const [rotation, setRotation] = React.useState(0)
  const [flipped, setFlipped] = React.useState(false)
  const [ground, setGround] = React.useState<Ground>("scrim")

  React.useLayoutEffect(() => {
    const el = box.current
    if (!el) return
    const observer = new ResizeObserver(([entry]) => setSize({ w: entry.contentRect.width, h: entry.contentRect.height }))
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  const sideways = rotation % 180 !== 0
  const shown = natural && (sideways ? { w: natural.h, h: natural.w } : natural)
  const fit = shown && size.w ? Math.min(1, (size.w - 32) / shown.w, (size.h - 32) / shown.h) : 1
  const scale = zoom === "fit" ? fit : zoom
  const zoomed = scale > fit + 0.001

  /** Zoom by `factor`, holding the point under `at` (box-centre coordinates)
      still — the wheel and the pinch zoom where the reader is pointing. */
  const zoomAt = React.useCallback(
    (next: number | "fit", at = { x: 0, y: 0 }) => {
      if (next === "fit") {
        setZoom("fit")
        setPan({ x: 0, y: 0 })
        return
      }
      const clamped = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, next))
      const ratio = clamped / scale
      setZoom(clamped)
      setPan((prev) => ({ x: at.x - (at.x - prev.x) * ratio, y: at.y - (at.y - prev.y) * ratio }))
    },
    [scale]
  )

  const fromCentre = (clientX: number, clientY: number) => {
    const rect = box.current?.getBoundingClientRect()
    return rect ? { x: clientX - rect.left - rect.width / 2, y: clientY - rect.top - rect.height / 2 } : { x: 0, y: 0 }
  }

  /* ── Pointers: one drags (or swipes at fit), two pinch, a quick second tap
     toggles fit / actual size. ── */
  const pointers = React.useRef(new Map<number, { x: number; y: number }>())
  const gesture = React.useRef<{
    startX: number
    startY: number
    panX: number
    panY: number
    moved: boolean
    pinch?: { dist: number; scale: number }
  } | null>(null)
  const lastTap = React.useRef(0)

  const pinchState = () => {
    const [a, b] = [...pointers.current.values()]
    return { dist: Math.hypot(a.x - b.x, a.y - b.y), mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 } }
  }

  const onPointerDown = (e: React.PointerEvent) => {
    if (e.button !== 0) return
    e.currentTarget.setPointerCapture(e.pointerId)
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY })
    if (pointers.current.size === 2) {
      gesture.current = { startX: 0, startY: 0, panX: pan.x, panY: pan.y, moved: true, pinch: { dist: pinchState().dist, scale } }
    } else if (pointers.current.size === 1) {
      gesture.current = { startX: e.clientX, startY: e.clientY, panX: pan.x, panY: pan.y, moved: false }
    }
  }

  const onPointerMove = (e: React.PointerEvent) => {
    if (!pointers.current.has(e.pointerId)) return
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY })
    const g = gesture.current
    if (!g) return
    if (g.pinch && pointers.current.size === 2) {
      const { dist, mid } = pinchState()
      zoomAt(g.pinch.scale * (dist / g.pinch.dist), fromCentre(mid.x, mid.y))
      return
    }
    const dx = e.clientX - g.startX
    const dy = e.clientY - g.startY
    if (!g.moved && Math.hypot(dx, dy) > TAP_SLOP) g.moved = true
    if (g.moved && zoomed) setPan({ x: g.panX + dx, y: g.panY + dy })
  }

  const onPointerUp = (e: React.PointerEvent) => {
    const g = gesture.current
    pointers.current.delete(e.pointerId)
    if (pointers.current.size > 0) {
      // A pinch losing a finger becomes a drag from where it is now.
      const [rest] = [...pointers.current.values()]
      gesture.current = { startX: rest.x, startY: rest.y, panX: pan.x, panY: pan.y, moved: true }
      return
    }
    gesture.current = null
    if (!g || g.pinch) return
    const dx = e.clientX - g.startX
    const dy = e.clientY - g.startY
    if (!g.moved) {
      const now = performance.now()
      if (now - lastTap.current < DOUBLE_TAP_MS) {
        lastTap.current = 0
        zoomAt(zoomed ? "fit" : Math.max(1, fit * 2), fromCentre(e.clientX, e.clientY))
      } else lastTap.current = now
      return
    }
    if (!zoomed && onStep && Math.abs(dx) > SWIPE_PX && Math.abs(dx) > Math.abs(dy) * 1.5) onStep(dx < 0 ? 1 : -1)
  }

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return
    if (e.key === "+" || e.key === "=") zoomAt(scale * STEP)
    else if (e.key === "-" || e.key === "_") zoomAt(scale / STEP)
    else if (e.key === "0") zoomAt("fit")
    else if (e.key === "1") zoomAt(1)
    else if (e.key === "r" || e.key === "R") setRotation((r) => (r + (e.shiftKey ? 270 : 90)) % 360)
    else if (e.key === "f" || e.key === "F") setFlipped((f) => !f)
    else return
    e.preventDefault()
  }

  const nextGround = GROUNDS[(GROUNDS.indexOf(ground) + 1) % GROUNDS.length]
  const GroundIcon = nextGround === "checker" ? Grid2x2Icon : nextGround === "light" ? SunIcon : MoonIcon
  const meta = [
    item.size !== undefined ? formatBytes(item.size) : null,
    natural ? `${natural.w} × ${natural.h}` : null,
  ].filter(Boolean)

  return (
    <div className="flex min-h-0 flex-1 flex-col" onKeyDown={onKeyDown}>
      {/* Top bar: what this is, and the ways out of the app. */}
      <div className="flex min-h-12 shrink-0 items-center gap-1 px-2 @container sm:px-3">
        <div className="min-w-0 flex-1 px-1">
          <p className="truncate text-sm font-medium text-white" title={item.name}>
            {item.name}
          </p>
          <p className="truncate text-xs text-white/60 tabular-nums">
            {count > 1 && (
              <span>
                {index + 1} of {count}
                {meta.length > 0 && " · "}
              </span>
            )}
            {meta.join(" · ")}
          </p>
        </div>
        {actions}
        {src && canCopyImages() && (
          <Button
            variant="ghost"
            size="icon-sm"
            className={ON_SCRIM}
            aria-label="Copy image"
            title="Copy image"
            onClick={() =>
              void copyImage(src).then(
                () => toast.success("Image copied"),
                (err) => reportError(err, "Couldn't copy the image")
              )
            }
          >
            <CopyIcon />
          </Button>
        )}
        {src && (
          <Button
            variant="ghost"
            size="icon-sm"
            className={ON_SCRIM}
            aria-label={`Download ${item.name}`}
            title="Download"
            onClick={() => saveImage(src, item.name)}
          >
            <DownloadIcon />
          </Button>
        )}
        {src && (
          <Button
            variant="ghost"
            size="icon-sm"
            className={cn(ON_SCRIM, "max-sm:hidden")}
            aria-label="Open in a new tab"
            title="Open in a new tab"
            nativeButton={false}
            render={<a href={src} target="_blank" rel="noreferrer" />}
          >
            <ExternalLinkIcon />
          </Button>
        )}
        <DialogClose
          render={<Button variant="ghost" size="icon-sm" className={ON_SCRIM} aria-label="Close" title="Close (Esc)" />}
        >
          <XIcon />
        </DialogClose>
      </div>

      {/* The stage. Focusable so the keys work without hunting for a button. */}
      <div
        ref={box}
        tabIndex={0}
        aria-label={`${item.name}. Plus and minus zoom, 0 fits, 1 is actual size, R rotates, F mirrors.`}
        className={cn(
          "relative min-h-0 flex-1 touch-none overflow-hidden outline-none select-none",
          GROUND_CLASS[ground],
          zoomed ? "cursor-grab active:cursor-grabbing" : "cursor-zoom-in"
        )}
        onWheel={(e) => zoomAt(scale * Math.pow(1.0015, -e.deltaY), fromCentre(e.clientX, e.clientY))}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
      >
        {src && !broken ? (
          <img
            src={src}
            alt={item.name}
            draggable={false}
            onLoad={(e) => setNatural({ w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight })}
            onError={() => setBroken(true)}
            className={cn(
              "absolute top-1/2 left-1/2 max-w-none shadow-2xl transition-[opacity] duration-200 motion-reduce:transition-none",
              natural ? "opacity-100" : "opacity-0"
            )}
            style={{
              width: natural ? natural.w * scale : undefined,
              transform: `translate(calc(-50% + ${pan.x}px), calc(-50% + ${pan.y}px)) rotate(${rotation}deg) scaleX(${flipped ? -1 : 1})`,
              imageRendering: scale >= 3 ? "pixelated" : undefined,
            }}
          />
        ) : null}
        {(!src || broken || !natural) && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 text-sm text-white/70">
            {failed || broken ? (
              <>
                <ImageOffIcon className="size-6" />
                <span>{broken ? "This image can't be displayed" : "The harness no longer has this image"}</span>
              </>
            ) : (
              <Spinner className="size-5" />
            )}
          </div>
        )}
        {onStep && (
          <>
            <Button
              variant="secondary"
              size="icon"
              aria-label="Previous image"
              onPointerDown={(e) => e.stopPropagation()}
              onClick={() => onStep(-1)}
              className="absolute top-1/2 left-3 -translate-y-1/2 rounded-full opacity-80 shadow-md hover:opacity-100 max-sm:hidden"
            >
              <ChevronLeftIcon />
            </Button>
            <Button
              variant="secondary"
              size="icon"
              aria-label="Next image"
              onPointerDown={(e) => e.stopPropagation()}
              onClick={() => onStep(1)}
              className="absolute top-1/2 right-3 -translate-y-1/2 rounded-full opacity-80 shadow-md hover:opacity-100 max-sm:hidden"
            >
              <ChevronRightIcon />
            </Button>
          </>
        )}
        {/* The view controls float over the picture, so they are where the
            eye already is and a phone keeps its full height for the image. */}
        <div
          className="absolute bottom-3 left-1/2 flex -translate-x-1/2 items-center gap-0.5 rounded-full bg-black/70 p-1 shadow-lg ring-1 ring-white/10 backdrop-blur-md"
          onPointerDown={(e) => e.stopPropagation()}
        >
          <Button variant="ghost" size="icon-sm" className={cn(ON_SCRIM, "rounded-full")} aria-label="Zoom out" title="Zoom out (-)" onClick={() => zoomAt(scale / STEP)}>
            <MinusIcon />
          </Button>
          <Button
            variant="ghost"
            size="sm"
            className={cn(ON_SCRIM, "w-14 rounded-full px-0 tabular-nums")}
            title={zoomed || zoom !== "fit" ? "Fit to the screen (0)" : "Actual size (1)"}
            aria-label={`Zoom ${Math.round(scale * 100)}%. ${zoom === "fit" ? "Show actual size" : "Fit to the screen"}`}
            onClick={() => zoomAt(zoom === "fit" ? 1 : "fit")}
          >
            {Math.round(scale * 100)}%
          </Button>
          <Button variant="ghost" size="icon-sm" className={cn(ON_SCRIM, "rounded-full")} aria-label="Zoom in" title="Zoom in (+)" onClick={() => zoomAt(scale * STEP)}>
            <PlusIcon />
          </Button>
          <Button
            variant="ghost"
            size="icon-sm"
            className={cn(ON_SCRIM, "rounded-full")}
            aria-label="Fit to the screen"
            aria-pressed={zoom === "fit"}
            title="Fit to the screen (0)"
            onClick={() => zoomAt("fit")}
          >
            <ShrinkIcon />
          </Button>
          <span className="mx-0.5 h-4 w-px bg-white/15" aria-hidden />
          <Button
            variant="ghost"
            size="icon-sm"
            className={cn(ON_SCRIM, "rounded-full")}
            aria-label="Rotate"
            title="Rotate (R)"
            onClick={() => setRotation((r) => (r + 90) % 360)}
          >
            <RotateCwIcon />
          </Button>
          <Button
            variant="ghost"
            size="icon-sm"
            className={cn(ON_SCRIM, "rounded-full")}
            aria-label="Mirror"
            aria-pressed={flipped}
            title="Mirror (F)"
            onClick={() => setFlipped((f) => !f)}
          >
            <FlipHorizontal2Icon />
          </Button>
          <Button
            variant="ghost"
            size="icon-sm"
            className={cn(ON_SCRIM, "rounded-full")}
            aria-label={GROUND_LABEL[nextGround]}
            title={GROUND_LABEL[nextGround]}
            onClick={() => setGround(nextGround)}
          >
            <GroundIcon />
          </Button>
        </div>
      </div>
    </div>
  )
}

function Filmstrip({
  items,
  index,
  srcOf,
  onIndex,
}: {
  items: LightboxItem[]
  index: number
  srcOf: (item: LightboxItem) => string | undefined
  onIndex: (index: number) => void
}) {
  const current = React.useRef<HTMLButtonElement>(null)
  React.useEffect(() => {
    current.current?.scrollIntoView({ block: "nearest", inline: "center", behavior: "smooth" })
  }, [index])
  return (
    <div className="flex shrink-0 justify-center px-2 pt-2 pb-3">
      <div className="flex max-w-full gap-1.5 overflow-x-auto overscroll-contain px-1 py-1 [scrollbar-width:none]">
        {items.map((entry, i) => {
          const src = srcOf(entry)
          const active = i === index
          return (
            <button
              key={entry.id}
              ref={active ? current : undefined}
              type="button"
              onClick={() => onIndex(i)}
              aria-label={`Show ${entry.name}`}
              aria-current={active}
              className={cn(
                "size-12 shrink-0 overflow-hidden rounded-lg bg-white/10 ring-2 transition-[opacity,box-shadow] outline-none focus-visible:ring-white",
                active ? "opacity-100 ring-white" : "opacity-55 ring-transparent hover:opacity-90"
              )}
            >
              {src ? <img src={src} alt="" className="size-full object-cover" draggable={false} /> : null}
            </button>
          )
        })}
      </div>
    </div>
  )
}
