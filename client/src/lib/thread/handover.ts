/* ── The first message changes views ──
   The New tab page is a draft thread in a view of its own, and sending turns the
   tab into the thread's: another panel, so another view of the same thread. The
   router moves in a transition and a send draws its message at once, so the
   bubble was drawn in the view about to go, and its flight was cut when the
   thread's own view replaced it.

   So the page waits for that view before it lets the send draw anything. The new
   view stands in the page's dress until it is on screen, takes over the words
   that already left the box, and only then does the message land - in the view
   that stays. */
import type { LandingConsole } from "@/components/landing/landing-console"

import { glide, rescope } from "../morph"

const cardIn = (el: Element | null) => el?.querySelector('[data-slot="composer-card"]') ?? null

interface Handover {
  from: Element | null
  /** Where the page had its composer: the two views pad for the header differently. */
  card: DOMRect | undefined
  landing: LandingConsole
  done: () => void
}

/** A send is never held longer than this for a view that did not come (the tab
    was closed under it, the dock refused the route). */
const GIVE_UP_MS = 2000

const waiting = new Map<string, Handover>()

/** Leave `from`, the page's view: runs its `beforeSend`, which navigates, and
    resolves once the thread's view has taken over. */
export async function handOver(
  sessionId: string,
  from: Element | null,
  landing: LandingConsole,
  text: string
): Promise<boolean> {
  const taken = new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer)
      if (waiting.get(sessionId) === handover) waiting.delete(sessionId)
      resolve()
    }
    const handover: Handover = { from, card: cardIn(from)?.getBoundingClientRect(), landing, done }
    const timer = setTimeout(done, GIVE_UP_MS)
    waiting.set(sessionId, handover)
  })
  try {
    if (!(await landing.beforeSend(text))) {
      waiting.get(sessionId)?.done()
      return false
    }
  } catch (error) {
    waiting.get(sessionId)?.done()
    throw error
  }
  await taken
  return true
}

/** The page a mounting view is replacing, so its first frame is the same one. */
export function handedFrom(sessionId: string): LandingConsole | null {
  return waiting.get(sessionId)?.landing ?? null
}

/** `view` is the thread's own. Takes over once its composer is on screen: a
    dock lays a new pane out unseen, and a landing measured there is measured in
    the wrong place. Returns the cancel. */
export function takeOver(sessionId: string, view: Element | null, composer: HTMLElement | null): () => void {
  if (!view || !waiting.has(sessionId)) return () => {}
  let frame = requestAnimationFrame(function look() {
    const handover = waiting.get(sessionId)
    if (!handover) return
    const card = cardIn(composer)
    if (!card?.checkVisibility({ visibilityProperty: true })) {
      frame = requestAnimationFrame(look)
      return
    }
    const at = card.getBoundingClientRect()
    if (handover.card) glide(composer, handover.card.left - at.left, handover.card.top - at.top)
    if (handover.from) rescope(handover.from, view)
    handover.done()
  })
  return () => cancelAnimationFrame(frame)
}
