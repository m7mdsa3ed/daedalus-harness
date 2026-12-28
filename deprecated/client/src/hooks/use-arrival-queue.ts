import * as React from "react"
import { useReducedMotion } from "motion/react"

import { admit, beatFor, type Arrival } from "@/lib/arrival-queue"

/**
 * A live transcript's items, with calls that landed together let in one beat
 * apart (`lib/arrival-queue.ts`). `live` is the turn being open: a finished
 * thread, a replay into a fresh view, calm motion and reduced motion all get
 * every item at once. `scope` is the thread: a new one starts from what it
 * already holds, never from a queue.
 *
 * The timer is a ref, not an effect's cleanup: a streaming turn re-renders on
 * every chunk, and a timer reset by each one would never fire.
 */
export function useArrivalQueue<T extends Arrival>(items: T[], live: boolean, calm: boolean, scope: string): T[] {
  const reduced = useReducedMotion()
  const admitted = React.useRef<{ scope: string; ids: Set<string> } | null>(null)
  if (admitted.current === null || admitted.current.scope !== scope) {
    admitted.current = { scope, ids: new Set(items.map((item) => item.id)) }
  }
  const ids = admitted.current.ids
  const queueing = live && !calm && !reduced
  if (!queueing) for (const item of items) ids.add(item.id)
  const { cut, waiting } = queueing ? admit(items, ids) : { cut: items.length, waiting: 0 }

  const [, letIn] = React.useReducer((n: number) => n + 1, 0)
  const latest = React.useRef(items)
  latest.current = items
  const timer = React.useRef(0)
  const lastAt = React.useRef(0)
  React.useEffect(() => {
    if (waiting === 0 || timer.current) return
    const delay = Math.max(0, lastAt.current + beatFor(waiting) - performance.now())
    timer.current = window.setTimeout(() => {
      timer.current = 0
      const now = latest.current
      const next = now.find((item) => !ids.has(item.id))
      if (next) ids.add(next.id)
      lastAt.current = performance.now()
      letIn()
    }, delay)
  })
  React.useEffect(() => () => window.clearTimeout(timer.current), [])

  return React.useMemo(() => (cut === items.length ? items : items.slice(0, cut)), [items, cut])
}
