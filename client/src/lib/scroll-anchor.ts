/* ── Where the reader is ──
   Rows above the screen change size all the time - one is laid out for the first
   time, a sleeping one wakes, a page of history is put on top - and what is being
   read has to stay where it is. The browser has an answer to this (scroll
   anchoring), and it is not enough: Chrome leaves a correction out when the size
   changes in the frame of a wheel tick, which is when it does as somebody scrolls
   back, and a whole answer flew past. Safari has none.

   So it is done here. The thing nearest the top of the screen is remembered with
   its place in the page (not on the screen: scrolling does not change it), and
   when the page has changed under it the scroll follows by as much. Asked after
   layout and before paint (a ResizeObserver), so there is no frame in between. */

export interface ScrollAnchor {
  /** Remember what is at the top of the screen now. */
  take: () => void
  /** Follow what was, if the page moved it, and remember what is there now.
      `scrolled`: the reader has scrolled since, which changes nothing about it. */
  keep: (scrolled?: boolean) => void
}

/** The first of `items`, which stand one under the other, to reach below `line`. */
function firstBelow(items: HTMLCollection, line: number): number {
  let low = 0
  let high = items.length
  while (low < high) {
    const mid = (low + high) >> 1
    if (items[mid].getBoundingClientRect().bottom > line) high = mid
    else low = mid + 1
  }
  return low
}

/** Something that begins on the screen, the higher the better: what is above it can
    then change without taking it along. Down into a row that began further up. */
function pick(content: Element, top: number, bottom: number): Element | null {
  let within = content
  let best: Element | null = null
  for (let depth = 0; depth < 12; depth++) {
    const { children } = within
    let next: Element | null = null
    for (let i = depth === 0 ? firstBelow(children, top) : 0; i < children.length; i++) {
      const child = children[i]
      const box = child.getBoundingClientRect()
      if (box.height === 0 || box.bottom <= top) continue
      if (box.top >= bottom) break
      /* About to be somewhere else (`borrowed`, lib/store/part.ts), or not the page's. */
      if (child.hasAttribute("data-unanchored")) continue
      if (box.top >= top) return child
      next = child
      break
    }
    if (!next) return best
    best = within = next
  }
  return best
}

export function scrollAnchor(viewport: HTMLElement, content: HTMLElement): ScrollAnchor {
  /* The first of these that is still there. A row can be drawn anew when what is
     above it changes: a run of calls the page before ends on is one group now. */
  let at: [el: Element, place: number][] = []
  let scroll = 0
  const placeOf = (el: Element) => el.getBoundingClientRect().top + viewport.scrollTop
  const take = () => {
    const { top, height } = viewport.getBoundingClientRect()
    const el = height > 0 ? pick(content, top, top + height) : null
    at = el ? [[el, placeOf(el)]] : []
    let row = el
    while (row && row.parentElement !== content) row = row.parentElement
    for (let next = row?.nextElementSibling; next && at.length < 4; next = next.nextElementSibling) {
      if (!next.hasAttribute("data-unanchored")) at.push([next, placeOf(next)])
    }
    scroll = viewport.scrollTop
  }
  return {
    take,
    keep: (scrolled = false) => {
      /* Scrolled since, and not by the reader: a jump, measured on the page as it
         is by now. It is where it meant to be. */
      const held = scrolled || Math.abs(viewport.scrollTop - scroll) < 1 ? at.find(([el]) => el.isConnected) : undefined
      if (held) {
        const by = placeOf(held[0]) - held[1]
        if (Math.abs(by) > 0.5) viewport.scrollTop += by
      }
      take()
    },
  }
}
