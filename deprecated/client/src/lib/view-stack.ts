/* ── A view stack: the Panel's drill-in, for any surface ──
   A row that holds more rows does not open them beside itself, indented under
   it; it pushes them as a view of their own, which slides in over the view it
   was opened from (the opener's view stays mounted and hidden), and the
   surface follows the new view's height. Back takes the view off and the
   caret returns to the row that opened it.

   Lifted out of `ui/panel.tsx`, which keeps it for its submenus, so the
   thread's step groups (`thread-items/rows.tsx`) step into a nested group the
   way a menu steps into a submenu. The views' content is portaled into the
   layer the stack keeps for each one (`layerRef` / `target`), so a nested
   view stays one self-contained component with its own state and hooks. */
import * as React from "react"
import { VIEW_MOTION } from "@/lib/surface-motion"
import { cn } from "@/lib/utils"

export const VIEW_ROOT = "root"

/** Which way the last move went; 0 until the first one since a reset. */
export type ViewMotion = 0 | 1 | -1

export type ViewStack = {
  stack: string[]
  top: string
  depth: number
  motion: ViewMotion
  /** Open view `id` over the one in front. `opener` is the row the caret goes
      back to, the focused element when it is not given; its
      `[data-panel-label]` (else its words) is the view's title. */
  push: (id: string, opener?: HTMLElement | null) => void
  back: () => void
  /** Take `id` and every view above it off the stack. */
  popTo: (id: string) => void
  /** Back to the root, forgetting every opener and title. */
  reset: () => void
  inStack: (id: string) => boolean
  titleOf: (id: string) => string
  openerOf: (id: string) => HTMLElement | undefined
  target: (id: string) => HTMLElement | undefined
  layerRef: (id: string) => (el: HTMLDivElement | null) => void
}

export function useViewStack(): ViewStack {
  const [stack, setStack] = React.useState<string[]>([VIEW_ROOT])
  const [motion, setMotion] = React.useState<ViewMotion>(0)
  const [targets, setTargets] = React.useState<Record<string, HTMLElement>>({})
  const openers = React.useRef(new Map<string, HTMLElement>())
  const titles = React.useRef(new Map<string, string>())
  /* One stable ref callback per layer: a fresh one each render would detach
     and reattach, and each of those is a state update. */
  const layerRefs = React.useRef(new Map<string, (el: HTMLDivElement | null) => void>())

  const push = React.useCallback((id: string, opener?: HTMLElement | null) => {
    const from = opener ?? document.activeElement
    if (from instanceof HTMLElement) {
      openers.current.set(id, from)
      const label = from.querySelector("[data-panel-label]")?.textContent ?? from.textContent ?? ""
      titles.current.set(id, label.trim())
    }
    setMotion(1)
    setStack((current) => (current.includes(id) ? current : [...current, id]))
  }, [])
  const back = React.useCallback(() => {
    setMotion(-1)
    setStack((current) => (current.length > 1 ? current.slice(0, -1) : current))
  }, [])
  const popTo = React.useCallback((id: string) => {
    setStack((current) => {
      const at = current.indexOf(id)
      if (at <= 0) return current
      setMotion(-1)
      return current.slice(0, at)
    })
  }, [])
  const reset = React.useCallback(() => {
    setStack((current) => (current.length === 1 ? current : [VIEW_ROOT]))
    setMotion(0)
    openers.current.clear()
    titles.current.clear()
  }, [])

  return React.useMemo<ViewStack>(
    () => ({
      stack,
      top: stack[stack.length - 1],
      depth: stack.length - 1,
      motion,
      push,
      back,
      popTo,
      reset,
      inStack: (id) => stack.includes(id),
      titleOf: (id) => titles.current.get(id) ?? "",
      openerOf: (id) => openers.current.get(id),
      target: (id) => targets[id],
      layerRef: (id) => {
        let ref = layerRefs.current.get(id)
        if (!ref) {
          ref = (el) =>
            setTargets((current) => {
              if (el) return current[id] === el ? current : { ...current, [id]: el }
              if (!(id in current)) return current
              const { [id]: _gone, ...rest } = current
              return rest
            })
          layerRefs.current.set(id, ref)
        }
        return ref
      },
    }),
    [stack, motion, push, back, popTo, reset, targets]
  )
}

/** The motion a view's layer wears: the view in front slides in from the side
    it came from, and nothing moves before the first push. */
export function viewLayerMotion(state: Pick<ViewStack, "top" | "motion">, id: string): string {
  return cn(
    id === state.top && state.motion !== 0 && VIEW_MOTION,
    id === state.top && state.motion === 1 && "slide-in-from-end-4",
    id === state.top && state.motion === -1 && "slide-in-from-start-4"
  )
}
