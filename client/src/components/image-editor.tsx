import * as React from "react"
import {
  ArrowUpRightIcon,
  CheckIcon,
  EraserIcon,
  FlipHorizontal2Icon,
  FlipVertical2Icon,
  Grid2x2Icon,
  HighlighterIcon,
  ImageOffIcon,
  PenLineIcon,
  Redo2Icon,
  RotateCcwIcon,
  RotateCwIcon,
  SquareIcon,
  TypeIcon,
  Undo2Icon,
  XIcon,
  type LucideIcon,
} from "lucide-react"

import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { SegmentedControl } from "@/components/ui/segmented-control"
import { Slider } from "@/components/ui/slider"
import { Spinner } from "@/components/ui/spinner"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import { reportError } from "@/lib/errors"
import { cn } from "@/lib/utils"

/* ── Editing an image before it is sent ──
   The composer's attachments are uploaded the moment they are picked, so an
   edit is a new file that takes the old one's place (`replace` in
   `use-composer-attachments`). Everything happens on a canvas in the page:
   nothing about the image leaves the device until Save.

   The document is small and absolute — an orientation matrix, a crop, the
   markup and three adjustments — so undo is a stack of documents, and the
   same `renderDoc` draws the preview at screen size and the export at full
   size. Markup and the crop live in the *oriented* image's normalised
   coordinates and are carried through a rotate or a mirror with it, so turning
   the picture never strands an arrow. */

type Matrix = readonly [number, number, number, number] // x' = a x + b y, y' = c x + d y
type Pt = { x: number; y: number }
type Rect = { x: number; y: number; w: number; h: number }
type Tool = "pen" | "highlight" | "arrow" | "box" | "text" | "redact" | "pixelate"
type Size = "s" | "m" | "l"
interface Shape {
  tool: Tool
  color: string
  size: Size
  points: Pt[]
  text?: string
}
interface Adjust {
  brightness: number
  contrast: number
  saturation: number
}
interface Doc {
  m: Matrix
  crop: Rect
  shapes: Shape[]
  adjust: Adjust
}
type Mode = "crop" | "adjust" | "draw" | "export"
type Format = "image/png" | "image/jpeg" | "image/webp"

const IDENTITY: Matrix = [1, 0, 0, 1]
const FULL: Rect = { x: 0, y: 0, w: 1, h: 1 }
const NEUTRAL: Adjust = { brightness: 100, contrast: 100, saturation: 100 }
const MIN_CROP = 0.03

const COLORS = ["#ef4444", "#f59e0b", "#22c55e", "#3b82f6", "#ffffff", "#111111"]
const COLOR_NAMES: Record<string, string> = {
  "#ef4444": "Red",
  "#f59e0b": "Amber",
  "#22c55e": "Green",
  "#3b82f6": "Blue",
  "#ffffff": "White",
  "#111111": "Black",
}
/** Stroke width, as a percentage of the image's longer side. */
const STROKE: Record<Size, number> = { s: 0.35, m: 0.7, l: 1.4 }
const TEXT_SIZE: Record<Size, number> = { s: 2.5, m: 4, l: 6.5 }

const TOOLS: { id: Tool; label: string; icon: LucideIcon }[] = [
  { id: "pen", label: "Pen", icon: PenLineIcon },
  { id: "highlight", label: "Highlighter", icon: HighlighterIcon },
  { id: "arrow", label: "Arrow", icon: ArrowUpRightIcon },
  { id: "box", label: "Box", icon: SquareIcon },
  { id: "text", label: "Text", icon: TypeIcon },
  { id: "redact", label: "Redact", icon: EraserIcon },
  { id: "pixelate", label: "Pixelate", icon: Grid2x2Icon },
]

const ASPECTS: { id: string; label: string; ratio: number | null }[] = [
  { id: "free", label: "Free", ratio: null },
  { id: "1:1", label: "1:1", ratio: 1 },
  { id: "4:3", label: "4:3", ratio: 4 / 3 },
  { id: "16:9", label: "16:9", ratio: 16 / 9 },
  { id: "3:4", label: "3:4", ratio: 3 / 4 },
]

const FORMATS: { id: Format; label: string; ext: string }[] = [
  { id: "image/png", label: "PNG", ext: "png" },
  { id: "image/jpeg", label: "JPEG", ext: "jpg" },
  { id: "image/webp", label: "WebP", ext: "webp" },
]

/* ── Geometry ── */

const mul = (p: Matrix, q: Matrix): Matrix => [
  p[0] * q[0] + p[1] * q[2],
  p[0] * q[1] + p[1] * q[3],
  p[2] * q[0] + p[3] * q[2],
  p[2] * q[1] + p[3] * q[3],
]
/** Screen operations, in canvas (y-down) space. */
const OPS = {
  cw: [0, -1, 1, 0] as Matrix,
  ccw: [0, 1, -1, 0] as Matrix,
  flipH: [-1, 0, 0, 1] as Matrix,
  flipV: [1, 0, 0, -1] as Matrix,
}
const sideways = (m: Matrix) => m[0] === 0
/** Where a normalised point lands after a screen operation. */
function movePoint(op: keyof typeof OPS, p: Pt): Pt {
  if (op === "cw") return { x: 1 - p.y, y: p.x }
  if (op === "ccw") return { x: p.y, y: 1 - p.x }
  if (op === "flipH") return { x: 1 - p.x, y: p.y }
  return { x: p.x, y: 1 - p.y }
}
function moveRect(op: keyof typeof OPS, r: Rect): Rect {
  const a = movePoint(op, { x: r.x, y: r.y })
  const b = movePoint(op, { x: r.x + r.w, y: r.y + r.h })
  return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(a.x - b.x), h: Math.abs(a.y - b.y) }
}
function applyOp(doc: Doc, op: keyof typeof OPS): Doc {
  return {
    ...doc,
    m: mul(OPS[op], doc.m),
    crop: moveRect(op, doc.crop),
    shapes: doc.shapes.map((shape) => ({ ...shape, points: shape.points.map((p) => movePoint(op, p)) })),
  }
}
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v))
const isNeutral = (a: Adjust) =>
  a.brightness === NEUTRAL.brightness && a.contrast === NEUTRAL.contrast && a.saturation === NEUTRAL.saturation

/* ── Drawing ── */

const supportsCanvasFilter = () =>
  typeof CanvasRenderingContext2D !== "undefined" && "filter" in CanvasRenderingContext2D.prototype

/** The CSS filter formulas, by hand — for a browser whose canvas has no
    `filter` (Safari), so the export matches the preview everywhere. */
function adjustPixels(ctx: CanvasRenderingContext2D, w: number, h: number, a: Adjust) {
  const data = ctx.getImageData(0, 0, w, h)
  const px = data.data
  const b = a.brightness / 100
  const k = a.contrast / 100
  const s = a.saturation / 100
  for (let i = 0; i < px.length; i += 4) {
    let r = px[i] * b
    let g = px[i + 1] * b
    let bl = px[i + 2] * b
    r = (r - 127.5) * k + 127.5
    g = (g - 127.5) * k + 127.5
    bl = (bl - 127.5) * k + 127.5
    px[i] = (0.213 + 0.787 * s) * r + (0.715 - 0.715 * s) * g + (0.072 - 0.072 * s) * bl
    px[i + 1] = (0.213 - 0.213 * s) * r + (0.715 + 0.285 * s) * g + (0.072 - 0.072 * s) * bl
    px[i + 2] = (0.213 - 0.213 * s) * r + (0.715 - 0.715 * s) * g + (0.072 + 0.928 * s) * bl
  }
  ctx.putImageData(data, 0, 0)
}

/** The picture alone, turned and adjusted, at `w` x `h` (oriented size). */
function makeBase(img: HTMLImageElement, m: Matrix, w: number, h: number, adjust: Adjust): HTMLCanvasElement {
  const canvas = document.createElement("canvas")
  canvas.width = w
  canvas.height = h
  const ctx = canvas.getContext("2d")
  if (!ctx) throw new Error("This browser cannot edit images")
  const native = supportsCanvasFilter()
  if (native && !isNeutral(adjust)) {
    ctx.filter = `brightness(${adjust.brightness}%) contrast(${adjust.contrast}%) saturate(${adjust.saturation}%)`
  }
  ctx.save()
  ctx.translate(w / 2, h / 2)
  ctx.transform(m[0], m[2], m[1], m[3], 0, 0)
  const dw = sideways(m) ? h : w
  const dh = sideways(m) ? w : h
  ctx.drawImage(img, -dw / 2, -dh / 2, dw, dh)
  ctx.restore()
  ctx.filter = "none"
  if (!native && !isNeutral(adjust)) adjustPixels(ctx, w, h, adjust)
  return canvas
}

function drawShape(ctx: CanvasRenderingContext2D, shape: Shape, w: number, h: number, base: HTMLCanvasElement) {
  const unit = Math.max(w, h) / 100
  const width = STROKE[shape.size] * unit
  const pts = shape.points.map((p) => ({ x: p.x * w, y: p.y * h }))
  if (pts.length === 0) return
  ctx.save()
  ctx.lineCap = "round"
  ctx.lineJoin = "round"
  ctx.strokeStyle = shape.color
  ctx.fillStyle = shape.color
  ctx.lineWidth = width
  const [a, b = a] = pts
  const box = { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(a.x - b.x), h: Math.abs(a.y - b.y) }
  switch (shape.tool) {
    case "pen":
    case "highlight": {
      if (shape.tool === "highlight") {
        ctx.globalAlpha = 0.4
        ctx.globalCompositeOperation = "multiply"
        ctx.lineWidth = width * 4
        ctx.lineCap = "square"
      }
      ctx.beginPath()
      ctx.moveTo(pts[0].x, pts[0].y)
      if (pts.length === 1) ctx.lineTo(pts[0].x + 0.01, pts[0].y)
      for (const p of pts.slice(1)) ctx.lineTo(p.x, p.y)
      ctx.stroke()
      break
    }
    case "arrow": {
      const angle = Math.atan2(b.y - a.y, b.x - a.x)
      const head = Math.max(width * 4, unit * 1.5)
      const back = { x: b.x - Math.cos(angle) * head * 0.8, y: b.y - Math.sin(angle) * head * 0.8 }
      ctx.beginPath()
      ctx.moveTo(a.x, a.y)
      ctx.lineTo(back.x, back.y)
      ctx.stroke()
      ctx.beginPath()
      ctx.moveTo(b.x, b.y)
      ctx.lineTo(b.x - Math.cos(angle - 0.45) * head, b.y - Math.sin(angle - 0.45) * head)
      ctx.lineTo(b.x - Math.cos(angle + 0.45) * head, b.y - Math.sin(angle + 0.45) * head)
      ctx.closePath()
      ctx.fill()
      break
    }
    case "box":
      ctx.strokeRect(box.x, box.y, box.w, box.h)
      break
    case "redact":
      ctx.fillStyle = "#000"
      ctx.fillRect(box.x, box.y, box.w, box.h)
      break
    case "pixelate": {
      if (box.w < 1 || box.h < 1) break
      const block = Math.max(4, Math.max(w, h) / 70)
      const tw = Math.max(1, Math.ceil(box.w / block))
      const th = Math.max(1, Math.ceil(box.h / block))
      const tmp = document.createElement("canvas")
      tmp.width = tw
      tmp.height = th
      tmp.getContext("2d")?.drawImage(base, box.x, box.y, box.w, box.h, 0, 0, tw, th)
      ctx.imageSmoothingEnabled = false
      ctx.drawImage(tmp, 0, 0, tw, th, box.x, box.y, box.w, box.h)
      break
    }
    case "text": {
      if (!shape.text) break
      const size = TEXT_SIZE[shape.size] * unit
      ctx.font = `600 ${size}px ui-sans-serif, system-ui, sans-serif`
      ctx.textBaseline = "top"
      ctx.lineWidth = Math.max(1, size * 0.14)
      ctx.strokeStyle = shape.color === "#111111" || shape.color === "#f59e0b" ? "#ffffff" : "#000000"
      ctx.strokeText(shape.text, a.x, a.y)
      ctx.fillText(shape.text, a.x, a.y)
      break
    }
  }
  ctx.restore()
}

function renderDoc(ctx: CanvasRenderingContext2D, base: HTMLCanvasElement, w: number, h: number, shapes: Shape[]) {
  ctx.clearRect(0, 0, w, h)
  ctx.drawImage(base, 0, 0, w, h)
  for (const shape of shapes) drawShape(ctx, shape, w, h, base)
}

function canvasBlob(canvas: HTMLCanvasElement, type: Format, quality: number): Promise<Blob> {
  return new Promise((resolve, reject) =>
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error("The image could not be encoded"))),
      type,
      type === "image/png" ? undefined : quality
    )
  )
}

/** Follow a press anywhere on the page until it lifts. */
function trackPointer(start: React.PointerEvent, onMove: (e: PointerEvent) => void, onUp: (e: PointerEvent) => void) {
  start.preventDefault()
  const move = (e: PointerEvent) => e.pointerId === start.pointerId && onMove(e)
  const up = (e: PointerEvent) => {
    if (e.pointerId !== start.pointerId) return
    window.removeEventListener("pointermove", move)
    window.removeEventListener("pointerup", up)
    window.removeEventListener("pointercancel", up)
    onUp(e)
  }
  window.addEventListener("pointermove", move)
  window.addEventListener("pointerup", up)
  window.addEventListener("pointercancel", up)
}

const withExt = (name: string, ext: string) => {
  const dot = name.lastIndexOf(".")
  return `${dot > 0 ? name.slice(0, dot) : name || "image"}.${ext}`
}

/* ── The editor ── */

export function ImageEditor({
  src,
  name,
  mimeType,
  onCancel,
  onSave,
}: {
  src: string
  name: string
  mimeType: string
  onCancel: () => void
  onSave: (file: File) => void
}) {
  const [img, setImg] = React.useState<HTMLImageElement | null>(null)
  const [loadFailed, setLoadFailed] = React.useState(false)
  React.useEffect(() => {
    const image = new Image()
    image.decoding = "async"
    image.onload = () => setImg(image)
    image.onerror = () => setLoadFailed(true)
    image.src = src
  }, [src])

  const [doc, setDoc] = React.useState<Doc>({ m: IDENTITY, crop: FULL, shapes: [], adjust: NEUTRAL })
  const [history, setHistory] = React.useState<{ past: Doc[]; future: Doc[] }>({ past: [], future: [] })
  const commit = React.useCallback((next: Doc, before: Doc) => {
    setHistory((h) => ({ past: [...h.past.slice(-49), before], future: [] }))
    setDoc(next)
  }, [])
  const undo = () => {
    const prev = history.past.at(-1)
    if (!prev) return
    setHistory({ past: history.past.slice(0, -1), future: [doc, ...history.future] })
    setDoc(prev)
  }
  const redo = () => {
    const [next, ...rest] = history.future
    if (!next) return
    setHistory({ past: [...history.past, doc], future: rest })
    setDoc(next)
  }

  const [mode, setMode] = React.useState<Mode>("crop")
  const [aspect, setAspect] = React.useState("free")
  const [tool, setTool] = React.useState<Tool>("arrow")
  const [color, setColor] = React.useState(COLORS[0])
  const [size, setSize] = React.useState<Size>("m")
  const initialFormat: Format = FORMATS.some((f) => f.id === mimeType) ? (mimeType as Format) : "image/png"
  const [format, setFormat] = React.useState<Format>(initialFormat)
  const [quality, setQuality] = React.useState(90)
  const [scale, setScale] = React.useState(100)
  const [fileName, setFileName] = React.useState(name)
  const [saving, setSaving] = React.useState(false)
  const [confirmDiscard, setConfirmDiscard] = React.useState(false)

  const dirty =
    history.past.length > 0 || format !== initialFormat || scale !== 100 || fileName.trim() !== name

  /* ── Sizes ── */
  const natural = img ? { w: img.naturalWidth, h: img.naturalHeight } : null
  const oriented = natural && (sideways(doc.m) ? { w: natural.h, h: natural.w } : natural)
  const stage = React.useRef<HTMLDivElement>(null)
  const [area, setArea] = React.useState({ w: 0, h: 0 })
  React.useLayoutEffect(() => {
    const el = stage.current
    if (!el) return
    const observer = new ResizeObserver(([entry]) => setArea({ w: entry.contentRect.width, h: entry.contentRect.height }))
    observer.observe(el)
    return () => observer.disconnect()
  }, [])
  const fit =
    oriented && area.w > 0 ? Math.min((area.w - 32) / oriented.w, (area.h - 32) / oriented.h, 2) : 0
  const view = oriented && fit > 0 ? { w: Math.round(oriented.w * fit), h: Math.round(oriented.h * fit) } : null

  /* ── Preview ── */
  const canvas = React.useRef<HTMLCanvasElement>(null)
  const dpr = typeof window === "undefined" ? 1 : Math.min(2, window.devicePixelRatio || 1)
  const pw = view ? Math.round(view.w * dpr) : 0
  const ph = view ? Math.round(view.h * dpr) : 0
  const base = React.useMemo(
    () => (img && pw > 0 ? makeBase(img, doc.m, pw, ph, doc.adjust) : null),
    [img, doc.m, doc.adjust, pw, ph]
  )
  const [draft, setDraft] = React.useState<Shape | null>(null)
  React.useEffect(() => {
    const ctx = canvas.current?.getContext("2d")
    if (!ctx || !base) return
    renderDoc(ctx, base, pw, ph, draft ? [...doc.shapes, draft] : doc.shapes)
  }, [base, doc.shapes, draft, pw, ph])

  const toNorm = (clientX: number, clientY: number): Pt => {
    const rect = canvas.current?.getBoundingClientRect()
    if (!rect || rect.width === 0) return { x: 0, y: 0 }
    return { x: clamp((clientX - rect.left) / rect.width, 0, 1), y: clamp((clientY - rect.top) / rect.height, 0, 1) }
  }

  /* ── Crop ── */
  /** The aspect as a ratio of normalised width to normalised height. */
  const aspectNorm = (id = aspect) => {
    const ratio = ASPECTS.find((a) => a.id === id)?.ratio
    return ratio && oriented ? ratio * (oriented.h / oriented.w) : null
  }
  const pickAspect = (id: string) => {
    setAspect(id)
    const r = aspectNorm(id)
    if (!r) return
    // The largest box of that shape, centred on the current crop.
    const cx = doc.crop.x + doc.crop.w / 2
    const cy = doc.crop.y + doc.crop.h / 2
    let w = Math.min(1, r)
    let h = w / r
    if (h > 1) {
      h = 1
      w = r
    }
    const x = clamp(cx - w / 2, 0, 1 - w)
    const y = clamp(cy - h / 2, 0, 1 - h)
    commit({ ...doc, crop: { x, y, w, h } }, doc)
  }

  type Handle = "move" | "new" | "n" | "s" | "e" | "w" | "nw" | "ne" | "sw" | "se"
  const startCrop = (handle: Handle, e: React.PointerEvent) => {
    if (e.button !== 0) return
    e.stopPropagation()
    const before = doc
    const start = toNorm(e.clientX, e.clientY)
    const c0 = doc.crop
    const r = aspectNorm()
    /** Resize from a fixed corner, keeping the aspect when one is set. */
    const fromAnchor = (anchor: Pt, p: Pt): Rect => {
      const dx = p.x - anchor.x
      const dy = p.y - anchor.y
      const sx = dx < 0 ? -1 : 1
      const sy = dy < 0 ? -1 : 1
      const maxW = sx > 0 ? 1 - anchor.x : anchor.x
      const maxH = sy > 0 ? 1 - anchor.y : anchor.y
      let w = Math.max(MIN_CROP, Math.abs(dx))
      let h = Math.max(MIN_CROP, Math.abs(dy))
      if (r) {
        w = Math.min(Math.max(w, h * r), maxW, maxH * r)
        h = w / r
      } else {
        w = Math.min(w, maxW)
        h = Math.min(h, maxH)
      }
      return { x: sx > 0 ? anchor.x : anchor.x - w, y: sy > 0 ? anchor.y : anchor.y - h, w, h }
    }
    let latest = c0
    trackPointer(
      e,
      (ev) => {
        const p = toNorm(ev.clientX, ev.clientY)
        const dx = p.x - start.x
        const dy = p.y - start.y
        let next: Rect = c0
        if (handle === "move") next = { ...c0, x: clamp(c0.x + dx, 0, 1 - c0.w), y: clamp(c0.y + dy, 0, 1 - c0.h) }
        else if (handle === "new") next = fromAnchor(start, p)
        else if (handle.length === 2) {
          const anchor = { x: handle.includes("w") ? c0.x + c0.w : c0.x, y: handle.includes("n") ? c0.y + c0.h : c0.y }
          next = fromAnchor(anchor, p)
        } else {
          const right = c0.x + c0.w
          const bottom = c0.y + c0.h
          if (handle === "n") {
            const y = clamp(p.y, 0, bottom - MIN_CROP)
            next = { ...c0, y, h: bottom - y }
          } else if (handle === "s") next = { ...c0, h: clamp(p.y - c0.y, MIN_CROP, 1 - c0.y) }
          else if (handle === "w") {
            const x = clamp(p.x, 0, right - MIN_CROP)
            next = { ...c0, x, w: right - x }
          } else next = { ...c0, w: clamp(p.x - c0.x, MIN_CROP, 1 - c0.x) }
        }
        latest = next
        setDoc((d) => ({ ...d, crop: next }))
      },
      () => {
        if (latest !== c0) commit({ ...before, crop: latest }, before)
      }
    )
  }

  /* ── Draw ── */
  const [textAt, setTextAt] = React.useState<{ at: Pt; value: string } | null>(null)
  const commitText = () => {
    if (textAt && textAt.value.trim()) {
      commit({ ...doc, shapes: [...doc.shapes, { tool: "text", color, size, points: [textAt.at], text: textAt.value.trim() }] }, doc)
    }
    setTextAt(null)
  }
  const startDraw = (e: React.PointerEvent) => {
    if (e.button !== 0 || mode !== "draw") return
    const at = toNorm(e.clientX, e.clientY)
    if (tool === "text") {
      e.preventDefault()
      commitText()
      setTextAt({ at, value: "" })
      return
    }
    const before = doc
    let shape: Shape = { tool, color, size, points: [at] }
    setDraft(shape)
    trackPointer(
      e,
      (ev) => {
        const p = toNorm(ev.clientX, ev.clientY)
        shape =
          tool === "pen" || tool === "highlight"
            ? { ...shape, points: [...shape.points, p] }
            : { ...shape, points: [shape.points[0], p] }
        setDraft(shape)
      },
      () => {
        setDraft(null)
        const [a, b] = shape.points
        const tooSmall = tool !== "pen" && tool !== "highlight" && (!b || Math.hypot(b.x - a.x, b.y - a.y) < 0.01)
        if (!tooSmall) commit({ ...before, shapes: [...before.shapes, shape] }, before)
      }
    )
  }

  /* ── Adjust: one undo step per slider drag ── */
  const adjustStart = React.useRef<Doc | null>(null)
  const setAdjust = (key: keyof Adjust, value: number) => {
    if (!adjustStart.current) adjustStart.current = doc
    setDoc((d) => ({ ...d, adjust: { ...d.adjust, [key]: value } }))
  }
  const endAdjust = () => {
    const before = adjustStart.current
    adjustStart.current = null
    if (before) setHistory((h) => ({ past: [...h.past.slice(-49), before], future: [] }))
  }

  /* ── Export ── */
  const cropPx = oriented && {
    x: Math.round(doc.crop.x * oriented.w),
    y: Math.round(doc.crop.y * oriented.h),
    w: Math.max(1, Math.round(doc.crop.w * oriented.w)),
    h: Math.max(1, Math.round(doc.crop.h * oriented.h)),
  }
  const out = cropPx && {
    w: Math.max(1, Math.round((cropPx.w * scale) / 100)),
    h: Math.max(1, Math.round((cropPx.h * scale) / 100)),
  }
  const ext = FORMATS.find((f) => f.id === format)?.ext ?? "png"

  const save = async () => {
    if (!img || !oriented || !cropPx || !out) return
    setSaving(true)
    try {
      const fullBase = makeBase(img, doc.m, oriented.w, oriented.h, doc.adjust)
      const full = document.createElement("canvas")
      full.width = oriented.w
      full.height = oriented.h
      const fctx = full.getContext("2d")
      if (!fctx) throw new Error("This browser cannot edit images")
      renderDoc(fctx, fullBase, oriented.w, oriented.h, doc.shapes)
      const result = document.createElement("canvas")
      result.width = out.w
      result.height = out.h
      const rctx = result.getContext("2d")
      if (!rctx) throw new Error("This browser cannot edit images")
      if (format === "image/jpeg") {
        // JPEG has no transparency: put it on white rather than black.
        rctx.fillStyle = "#fff"
        rctx.fillRect(0, 0, out.w, out.h)
      }
      rctx.imageSmoothingQuality = "high"
      rctx.drawImage(full, cropPx.x, cropPx.y, cropPx.w, cropPx.h, 0, 0, out.w, out.h)
      const blob = await canvasBlob(result, format, quality / 100)
      onSave(new File([blob], withExt(fileName.trim() || name, ext), { type: format }))
    } catch (err) {
      reportError(err, "Couldn't save the edited image")
      setSaving(false)
    }
  }

  const requestClose = () => (dirty ? setConfirmDiscard(true) : onCancel())

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.target instanceof HTMLInputElement) return
    const mod = e.metaKey || e.ctrlKey
    if (mod && e.key.toLowerCase() === "z") {
      if (e.shiftKey) redo()
      else undo()
    } else if (mod && e.key.toLowerCase() === "y") redo()
    else if (mod && e.key === "Enter") void save()
    else return
    e.preventDefault()
  }

  const crop = doc.crop
  const handles: Handle[] = aspect === "free" ? ["nw", "n", "ne", "e", "se", "s", "sw", "w"] : ["nw", "ne", "se", "sw"]
  const handlePos: Record<string, string> = {
    nw: "-top-1.5 -left-1.5 cursor-nwse-resize",
    n: "-top-1.5 left-1/2 -translate-x-1/2 cursor-ns-resize",
    ne: "-top-1.5 -right-1.5 cursor-nesw-resize",
    e: "top-1/2 -right-1.5 -translate-y-1/2 cursor-ew-resize",
    se: "-right-1.5 -bottom-1.5 cursor-nwse-resize",
    s: "-bottom-1.5 left-1/2 -translate-x-1/2 cursor-ns-resize",
    sw: "-bottom-1.5 -left-1.5 cursor-nesw-resize",
    w: "top-1/2 -left-1.5 -translate-y-1/2 cursor-ew-resize",
  }
  const cropped = crop.x > 0.0005 || crop.y > 0.0005 || crop.w < 0.999 || crop.h < 0.999

  return (
    <Dialog
      open
      disablePointerDismissal
      onOpenChange={(open, details) => {
        if (open) return
        if (dirty) {
          details.cancel()
          setConfirmDiscard(true)
        } else onCancel()
      }}
    >
      <DialogContent
        showCloseButton={false}
        className="flex h-(--float-h) w-(--float-w) max-w-none flex-col gap-0 overflow-hidden rounded-none bg-background p-0 ring-0 sm:h-[min(52rem,calc(var(--float-h)-2rem))] sm:w-[min(72rem,calc(var(--float-w)-2rem))] sm:max-w-none sm:rounded-3xl sm:ring-1"
        onKeyDown={onKeyDown}
      >
        {/* Header */}
        <div className="flex min-h-14 shrink-0 items-center gap-1 border-b px-2 sm:px-3">
          <Button variant="ghost" size="icon-sm" aria-label="Cancel" title="Cancel (Esc)" onClick={requestClose}>
            <XIcon />
          </Button>
          <div className="min-w-0 flex-1 px-1">
            <DialogTitle className="text-sm">Edit image</DialogTitle>
            <DialogDescription className="truncate text-xs">
              {name}
              {out && ` · ${out.w} × ${out.h}`}
            </DialogDescription>
          </div>
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="Undo"
            title="Undo (Ctrl+Z)"
            disabled={history.past.length === 0}
            onClick={undo}
          >
            <Undo2Icon />
          </Button>
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="Redo"
            title="Redo (Ctrl+Shift+Z)"
            disabled={history.future.length === 0}
            onClick={redo}
          >
            <Redo2Icon />
          </Button>
          <Button size="sm" className="ml-1" onClick={() => void save()} disabled={!img || saving || !dirty} title="Save (Ctrl+Enter)">
            {saving ? <Spinner /> : <CheckIcon data-icon="inline-start" />}
            {saving ? "Saving…" : "Save"}
          </Button>
        </div>

        {/* Stage */}
        <div
          ref={stage}
          className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden bg-[conic-gradient(var(--muted)_25%,transparent_0_50%,var(--muted)_0_75%,transparent_0)] bg-[length:20px_20px] select-none"
        >
          {loadFailed ? (
            <div className="flex flex-col items-center gap-2 text-sm text-muted-foreground">
              <ImageOffIcon className="size-6" />
              This image can't be opened for editing
            </div>
          ) : !view ? (
            <Spinner className="size-5 text-muted-foreground" />
          ) : (
            <div
              className={cn(
                "relative shadow-xl ring-1 ring-foreground/10 touch-none",
                mode === "draw" && (tool === "text" ? "cursor-text" : "cursor-crosshair")
              )}
              style={{ width: view.w, height: view.h }}
              onPointerDown={(e) => (mode === "crop" ? startCrop("new", e) : startDraw(e))}
            >
              <canvas ref={canvas} width={pw} height={ph} className="block size-full" aria-label={`Preview of ${name}`} role="img" />
              {/* The crop: everything outside it dimmed, handles only while cropping. */}
              {(mode === "crop" || cropped) && (
                <div className="pointer-events-none absolute inset-0 overflow-hidden">
                  <div
                    className={cn(
                      "absolute shadow-[0_0_0_9999px_rgb(0_0_0/0.55)]",
                      mode === "crop" && "pointer-events-auto cursor-move ring-1 ring-white"
                    )}
                    style={{
                      left: `${crop.x * 100}%`,
                      top: `${crop.y * 100}%`,
                      width: `${crop.w * 100}%`,
                      height: `${crop.h * 100}%`,
                    }}
                    onPointerDown={mode === "crop" ? (e) => startCrop("move", e) : undefined}
                  >
                    {mode === "crop" && (
                      <>
                        {/* Rule of thirds */}
                        <div className="pointer-events-none absolute inset-0 grid grid-cols-3 grid-rows-3">
                          {Array.from({ length: 9 }, (_, i) => (
                            <div key={i} className="border-[0.5px] border-white/30" />
                          ))}
                        </div>
                        {handles.map((h) => (
                          <span
                            key={h}
                            onPointerDown={(e) => startCrop(h, e)}
                            className={cn(
                              "absolute size-3 rounded-full border-2 border-white bg-primary shadow pointer-coarse:size-5",
                              handlePos[h]
                            )}
                          />
                        ))}
                      </>
                    )}
                  </div>
                </div>
              )}
              {textAt && (
                <input
                  autoFocus
                  value={textAt.value}
                  placeholder="Type, then Enter"
                  onChange={(e) => setTextAt({ ...textAt, value: e.target.value })}
                  onPointerDown={(e) => e.stopPropagation()}
                  onBlur={commitText}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") commitText()
                    else if (e.key === "Escape") {
                      e.stopPropagation()
                      setTextAt(null)
                    }
                  }}
                  className="absolute min-w-32 rounded-md border border-dashed border-white/80 bg-black/30 px-1 font-semibold outline-none placeholder:text-white/60"
                  style={{
                    left: `${textAt.at.x * 100}%`,
                    top: `${textAt.at.y * 100}%`,
                    color,
                    fontSize: (TEXT_SIZE[size] * Math.max(view.w, view.h)) / 100,
                  }}
                />
              )}
            </div>
          )}

          {confirmDiscard && (
            <div className="absolute inset-x-3 top-3 z-10 mx-auto flex max-w-md flex-wrap items-center gap-2 rounded-2xl border bg-popover p-3 text-sm shadow-lg" role="alertdialog" aria-label="Discard your edits?">
              <span className="min-w-0 flex-1 font-medium">Discard your edits?</span>
              <Button variant="ghost" size="sm" autoFocus onClick={() => setConfirmDiscard(false)}>
                Keep editing
              </Button>
              <Button variant="destructive" size="sm" onClick={onCancel}>
                Discard
              </Button>
            </div>
          )}
        </div>

        {/* Controls */}
        <div className="flex shrink-0 flex-col gap-3 border-t bg-popover px-3 pt-3 pb-[max(0.75rem,var(--safe-bottom))]">
          <div className="flex min-h-9 flex-wrap items-center justify-center gap-2">
            {mode === "crop" && (
              <>
                <ToggleGroup size="sm" spacing={0} variant="outline" value={[aspect]} onValueChange={(v) => v[0] && pickAspect(v[0])} aria-label="Crop shape">
                  {ASPECTS.map((a) => (
                    <ToggleGroupItem key={a.id} value={a.id} className="px-2.5 tabular-nums">
                      {a.label}
                    </ToggleGroupItem>
                  ))}
                </ToggleGroup>
                <span className="mx-1 h-5 w-px bg-border max-sm:hidden" aria-hidden />
                <div className="flex items-center gap-1">
                  <IconTool label="Rotate left" icon={RotateCcwIcon} onClick={() => commit(applyOp(doc, "ccw"), doc)} />
                  <IconTool label="Rotate right" icon={RotateCwIcon} onClick={() => commit(applyOp(doc, "cw"), doc)} />
                  <IconTool label="Mirror horizontally" icon={FlipHorizontal2Icon} onClick={() => commit(applyOp(doc, "flipH"), doc)} />
                  <IconTool label="Mirror vertically" icon={FlipVertical2Icon} onClick={() => commit(applyOp(doc, "flipV"), doc)} />
                  {cropped && (
                    <Button variant="ghost" size="sm" onClick={() => commit({ ...doc, crop: FULL }, doc)}>
                      Clear crop
                    </Button>
                  )}
                </div>
              </>
            )}

            {mode === "adjust" && (
              <div className="grid w-full max-w-2xl grid-cols-1 gap-x-6 gap-y-2 sm:grid-cols-3">
                {(
                  [
                    ["brightness", "Brightness"],
                    ["contrast", "Contrast"],
                    ["saturation", "Saturation"],
                  ] as const
                ).map(([key, label]) => (
                  <label key={key} className="flex flex-col gap-1.5 text-xs text-muted-foreground">
                    <span className="flex items-center justify-between">
                      <span className="font-medium text-foreground">{label}</span>
                      <span className="tabular-nums">{doc.adjust[key] - 100 > 0 ? "+" : ""}{doc.adjust[key] - 100}</span>
                    </span>
                    <Slider
                      aria-label={label}
                      min={key === "saturation" ? 0 : 20}
                      max={key === "saturation" ? 200 : 180}
                      step={1}
                      value={[doc.adjust[key]]}
                      onValueChange={(v) => setAdjust(key, Array.isArray(v) ? v[0] : v)}
                      onValueCommitted={endAdjust}
                    />
                  </label>
                ))}
                <div className="flex justify-center gap-2 sm:col-span-3">
                  <Button
                    variant="outline"
                    size="xs"
                    onClick={() => commit({ ...doc, adjust: { ...doc.adjust, saturation: 0 } }, doc)}
                  >
                    Black & white
                  </Button>
                  <Button
                    variant="ghost"
                    size="xs"
                    disabled={isNeutral(doc.adjust)}
                    onClick={() => commit({ ...doc, adjust: NEUTRAL }, doc)}
                  >
                    Reset adjustments
                  </Button>
                </div>
              </div>
            )}

            {mode === "draw" && (
              <>
                <div className="flex max-w-full items-center gap-0.5 overflow-x-auto rounded-full border p-0.5 [scrollbar-width:none]" role="radiogroup" aria-label="Markup tool">
                  {TOOLS.map((t) => (
                    <Button
                      key={t.id}
                      variant={tool === t.id ? "secondary" : "ghost"}
                      size="icon-sm"
                      role="radio"
                      aria-checked={tool === t.id}
                      aria-label={t.label}
                      title={t.label}
                      className="shrink-0 rounded-full"
                      onClick={() => setTool(t.id)}
                    >
                      <t.icon />
                    </Button>
                  ))}
                </div>
                {tool !== "redact" && tool !== "pixelate" && (
                  <div className="flex items-center gap-1" role="radiogroup" aria-label="Colour">
                    {COLORS.map((c) => (
                      <button
                        key={c}
                        type="button"
                        role="radio"
                        aria-checked={color === c}
                        aria-label={COLOR_NAMES[c]}
                        title={COLOR_NAMES[c]}
                        onClick={() => setColor(c)}
                        className={cn(
                          "size-6 rounded-full ring-1 ring-foreground/15 ring-offset-2 ring-offset-popover transition-shadow outline-none focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:size-8",
                          color === c && "ring-2 ring-foreground"
                        )}
                        style={{ background: c }}
                      />
                    ))}
                  </div>
                )}
                {tool !== "redact" && tool !== "pixelate" && (
                  <ToggleGroup size="sm" spacing={0} variant="outline" value={[size]} onValueChange={(v) => v[0] && setSize(v[0] as Size)} aria-label="Size">
                    <ToggleGroupItem value="s" aria-label="Small">S</ToggleGroupItem>
                    <ToggleGroupItem value="m" aria-label="Medium">M</ToggleGroupItem>
                    <ToggleGroupItem value="l" aria-label="Large">L</ToggleGroupItem>
                  </ToggleGroup>
                )}
                {doc.shapes.length > 0 && (
                  <Button variant="ghost" size="sm" onClick={() => commit({ ...doc, shapes: [] }, doc)}>
                    Clear markup
                  </Button>
                )}
              </>
            )}

            {mode === "export" && (
              <div className="grid w-full max-w-2xl grid-cols-1 gap-3 sm:grid-cols-2">
                <label className="flex flex-col gap-1.5 text-xs">
                  <span className="font-medium">File name</span>
                  <Input
                    value={fileName}
                    onChange={(e) => setFileName(e.target.value)}
                    onKeyDown={(e) => e.key === "Escape" && e.stopPropagation()}
                    className="h-8"
                  />
                </label>
                <div className="flex flex-col gap-1.5 text-xs">
                  <span className="font-medium">Format</span>
                  <ToggleGroup size="sm" spacing={0} variant="outline" value={[format]} onValueChange={(v) => v[0] && setFormat(v[0] as Format)} aria-label="Format">
                    {FORMATS.map((f) => (
                      <ToggleGroupItem key={f.id} value={f.id} className="flex-1">
                        {f.label}
                      </ToggleGroupItem>
                    ))}
                  </ToggleGroup>
                </div>
                <label className="flex flex-col gap-1.5 text-xs text-muted-foreground">
                  <span className="flex justify-between">
                    <span className="font-medium text-foreground">Size</span>
                    <span className="tabular-nums">
                      {scale}%{out && ` · ${out.w} × ${out.h}`}
                    </span>
                  </span>
                  <Slider aria-label="Size" min={10} max={100} step={5} value={[scale]} onValueChange={(v) => setScale(Array.isArray(v) ? v[0] : v)} />
                </label>
                <label className={cn("flex flex-col gap-1.5 text-xs text-muted-foreground", format === "image/png" && "opacity-50")}>
                  <span className="flex justify-between">
                    <span className="font-medium text-foreground">Quality</span>
                    <span className="tabular-nums">{format === "image/png" ? "Lossless" : `${quality}%`}</span>
                  </span>
                  <Slider
                    aria-label="Quality"
                    min={40}
                    max={100}
                    step={5}
                    disabled={format === "image/png"}
                    value={[quality]}
                    onValueChange={(v) => setQuality(Array.isArray(v) ? v[0] : v)}
                  />
                </label>
                <p className="text-xs text-muted-foreground sm:col-span-2">
                  Saving re-encodes the image, which also drops its metadata (camera, location). Smaller sizes
                  and JPEG/WebP send fewer bytes to the model.
                  {natural && ` Original: ${natural.w} × ${natural.h}.`}
                </p>
              </div>
            )}
          </div>

          <SegmentedControl<Mode>
            className="mx-auto max-w-md"
            value={mode}
            onChange={(next) => {
              commitText()
              setMode(next)
            }}
            segments={[
              { value: "crop", label: "Crop" },
              { value: "adjust", label: "Adjust" },
              { value: "draw", label: "Markup" },
              { value: "export", label: "Export" },
            ]}
          />
        </div>
      </DialogContent>
    </Dialog>
  )
}

function IconTool({ label, icon: Icon, onClick }: { label: string; icon: LucideIcon; onClick: () => void }) {
  return (
    <Button variant="ghost" size="icon-sm" aria-label={label} title={label} onClick={onClick}>
      <Icon />
    </Button>
  )
}
