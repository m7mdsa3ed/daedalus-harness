/* ── How the Browser panel fits its page ──
   Device-local, like the Preview panel's explorer: how wide a pane is, and how
   a page is laid in it, are the reader's properties and follow them to every
   Browser they open. It is deliberately not a panel descriptor, which holds the
   tab being read — a layout saved on another machine must not carry how this
   one likes its bars.

   Three fits, one per question a reader actually has:
     `ratio`  the page keeps 16:9 and the panel letterboxes it (the default,
              because a page is a browser window and its shape is the page's);
     `fill`   the page takes the panel's own box and reflows to whatever the
              sash left — the whole panel, used, at the cost of the page's shape;
     `free`   declare nothing: the page keeps the size it has and the panel
              scales that into itself, so nothing about the current layout moves.

   Never an off switch for the fit — the same bargain as the dictation engine:
   an unknown or unreadable value falls back to the default rather than to a
   panel that declares no size. */
import { createLocalStore } from "@/lib/local-store"
import { isPageFit, type PageFit } from "@/lib/workspace/browser-input"

export interface BrowserPrefs {
  /** How the page is laid inside the panel (`fitPage`). */
  fit: PageFit
}

const DEFAULTS: BrowserPrefs = {
  fit: "ratio",
}

export const browserPrefs = createLocalStore<BrowserPrefs>(
  "daedalus.browser.page",
  (raw) => {
    const value = (raw ?? {}) as Partial<BrowserPrefs>
    return { fit: isPageFit(value.fit) ? value.fit : DEFAULTS.fit }
  },
  DEFAULTS
)

export const setBrowserPrefs = (patch: Partial<BrowserPrefs>) =>
  browserPrefs.set({ ...browserPrefs.get(), ...patch })
