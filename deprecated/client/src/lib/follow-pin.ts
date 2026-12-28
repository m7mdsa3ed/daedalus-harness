/* When a scroll event lands on a followed transcript, should the pin stay on?

   Three facts come off the event: how close the viewport is to the tail, which
   way it just moved, and whether a gesture the reader made is still recent. The
   edge alone is not enough while a turn streams — the tail is growing, so a
   small wheel or trackpad step lands inside a generous edge and a bottom-first
   check re-pinned the reader, and the next growth pulled them back down. An
   upward gesture wins over the edge; the edge wins over everything else. */

export interface ScrollVerdict {
  /** Distance from the tail is within the edge that still counts as the bottom. */
  atBottom: boolean
  /** This scroll moved the viewport up, away from the tail. */
  movedUp: boolean
  /** It lands within the window of a gesture the reader made. */
  gesturing: boolean
}

export function nextPinned(current: boolean, verdict: ScrollVerdict): boolean {
  if (verdict.gesturing && verdict.movedUp) return false
  if (verdict.atBottom) return true
  if (verdict.gesturing) return false
  return current
}
