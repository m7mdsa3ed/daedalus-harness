/* ── What is before the top ──
   A thread is opened on its newest part (lib/store/part.ts). The rest comes a page
   at a time as the reader goes up, asked for a couple of screens ahead so that it
   is there before they are; this row is what they meet if they outrun it, or if
   it could not be read. It stands for as long as there is more, at one height, so
   nothing moves when it changes what it says. */
import * as React from "react"

import { Button } from "@/components/ui/button"
import { MessageScrollerItem } from "@/components/ui/message-scroller"
import { Spinner } from "@/components/ui/spinner"
import type { ThreadPart } from "@/lib/store/part"

/** How far above the screen a page is asked for. */
const AHEAD = "200% 0px 0px 0px"
/** Pages read one after another before the reader has moved: enough to fill any
    screen, and not the whole of a thread whose view folds each into one line. */
const UNASKED = 3
/** And after they have. A page may be all a child's work, and show nothing new. */
const ASKED = 24

const UP_KEYS = new Set(["ArrowUp", "PageUp", "Home"])

export function EarlierRow({
  part,
  viewport,
  onLoad,
}: {
  part: ThreadPart
  viewport: HTMLElement | null
  onLoad: () => void
}) {
  const ref = React.useRef<HTMLDivElement>(null)
  const load = React.useRef(onLoad)
  load.current = onLoad
  const left = React.useRef(UNASKED)
  const { from, loading, error } = part

  React.useEffect(() => {
    if (!viewport) return
    const moved = () => (left.current = ASKED)
    const onKey = (event: KeyboardEvent) => {
      if (UP_KEYS.has(event.key)) moved()
    }
    viewport.addEventListener("wheel", moved, { passive: true })
    viewport.addEventListener("touchmove", moved, { passive: true })
    viewport.addEventListener("pointerdown", moved, { passive: true })
    viewport.addEventListener("keydown", onKey)
    return () => {
      viewport.removeEventListener("wheel", moved)
      viewport.removeEventListener("touchmove", moved)
      viewport.removeEventListener("pointerdown", moved)
      viewport.removeEventListener("keydown", onKey)
    }
  }, [viewport])

  /* Watched anew for every page: an observer says what it sees when it starts, so
     a page that did not fill the screen is followed by the next. */
  React.useEffect(() => {
    const row = ref.current
    if (!row || !viewport || loading || error) return
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting && entry.rootBounds?.height) || left.current <= 0) return
        left.current -= 1
        observer.disconnect()
        load.current()
      },
      { root: viewport, rootMargin: AHEAD }
    )
    observer.observe(row)
    return () => observer.disconnect()
  }, [viewport, from, loading, error])

  return (
    <MessageScrollerItem messageId="earlier" data-unanchored="" className="[content-visibility:visible]">
      <div ref={ref} className="flex h-10 items-center justify-center gap-2 text-sm text-muted-foreground" aria-live="polite">
        {loading ? (
          <>
            <Spinner aria-hidden className="size-3.5" />
            Loading earlier messages
          </>
        ) : (
          <>
            {error && <span className="min-w-0 truncate">Couldn't load earlier messages. {error}</span>}
            <Button variant="ghost" size="sm" onClick={onLoad}>
              {error ? "Try again" : "Load earlier messages"}
            </Button>
          </>
        )}
      </div>
    </MessageScrollerItem>
  )
}
