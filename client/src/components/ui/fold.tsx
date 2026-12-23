/* ── Fold ── what a row holds, uncovered and put away on the app's spring
   (`lib/fold-run.ts`). Clicked twice, or ten times, it turns round where it is.

   Folded, it holds nothing: the content is mounted by the open and unmounted once
   the close has landed. While it is closing it draws what it held when it was
   told to (a group's rows are gone from its props by then) and is `inert`. One
   that mounts open stands open. */
import * as React from "react"
import { useReducedMotion } from "motion/react"

import { useFollowSettle } from "@/components/thread-view/dormant"
import { foldRun } from "@/lib/fold-run"
import { useLayoutOptionsContext } from "@/lib/layout-options"

export function Fold({
  open,
  swap,
  className,
  children,
}: {
  open: boolean
  /** Moves when what is held is exchanged for something of another height (a
      peeking group opening): the box goes from the one to the other. */
  swap?: unknown
  /** On the box that moves. */
  className?: string
  children: React.ReactNode
}) {
  const box = React.useRef<HTMLDivElement>(null)
  const content = React.useRef<HTMLDivElement>(null)
  const [held, setHeld] = React.useState(open)
  if (open && !held) setHeld(true)
  const last = React.useRef(children)
  if (open) last.current = children

  const { calmMotion } = useLayoutOptionsContext()
  const reduced = useReducedMotion()
  const still = calmMotion || !!reduced
  const settle = useFollowSettle()
  const run = React.useRef<ReturnType<typeof foldRun> | null>(null)
  const landed = React.useRef<(open: boolean) => void>(() => {})
  landed.current = (opened) => {
    if (!opened) {
      /* The next open is a new box, and a run is about one box. */
      run.current = null
      setHeld(false)
    }
    settle?.()
  }

  const was = React.useRef({ open, swap })
  /* The height that is leaving, read while the page still shows it. */
  const from = React.useRef(0)
  if (was.current.open !== open || was.current.swap !== swap) from.current = box.current?.offsetHeight ?? 0

  React.useLayoutEffect(() => {
    const before = was.current
    was.current = { open, swap }
    if (before.open === open && before.swap === swap) return
    if (before.open === open && !open) return
    const [outer, inner] = [box.current, content.current]
    if (!outer || !inner) return
    if (still || document.visibilityState !== "visible") {
      run.current?.stop()
      run.current = null
      outer.removeAttribute("style")
      inner.removeAttribute("style")
      landed.current(open)
      return
    }
    run.current ??= foldRun(outer, inner, (opened) => landed.current(opened))
    run.current.go(open, from.current)
  }, [open, swap, still])

  React.useEffect(
    () => () => {
      run.current?.stop()
      run.current = null
    },
    []
  )

  if (!open && !held) return null
  return (
    <div ref={box} data-slot="fold" inert={!open} className={className}>
      {/* A block formatting context: a margin inside is part of the height. */}
      <div ref={content} className="flow-root min-w-0">
        {last.current}
      </div>
    </div>
  )
}
