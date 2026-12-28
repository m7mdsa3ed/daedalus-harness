/* Folds the real journal through both reducers and reports the first place
   they part company, item by item. */
import { applySessionUpdate as next } from "@/lib/store/session-update"
import { applySessionUpdate as prev } from "@/lib/store/session-update-old"
import type { ThreadItem } from "@/lib/store/items"

export async function equiv(thread: string) {
  const res = await fetch(`http://localhost:4001/api/sessions/${thread}/replay?cursor=0`, {
    headers: { authorization: "Bearer admin" },
  })
  const parsed = JSON.parse(await res.text())
  const events = parsed.frames.flatMap((f: { events: unknown[] }) => f.events).filter((e: { update?: unknown }) => e.update)

  let a: ThreadItem[] = []
  let b: ThreadItem[] = []
  const report: unknown[] = []
  for (let i = 0; i < events.length; i++) {
    const ev = events[i]
    a = prev(a, ev.update, true, undefined, undefined)
    b = next(b, ev.update, true, undefined, undefined)
    if (report.length < 4 && JSON.stringify(a) !== JSON.stringify(b)) {
      const diffs: { at: number; old?: unknown; new?: unknown }[] = []
      for (let k = 0; k < Math.max(a.length, b.length); k++) {
        if (JSON.stringify(a[k]) !== JSON.stringify(b[k])) diffs.push({ at: k, old: a[k], new: b[k] })
      }
      report.push({ event: i, kind: (ev.update as { sessionUpdate: string }).sessionUpdate, diffs: diffs.slice(0, 2) })
    }
  }
  return { events: events.length, oldItems: a.length, newItems: b.length, identical: JSON.stringify(a) === JSON.stringify(b), report }
}
