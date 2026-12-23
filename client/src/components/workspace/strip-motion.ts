/* ── How a strip and its page move ──
   The movement of client-rust's dock, on dockview's own elements:

   - a tab that opens grows out of its mark, and the ones beside it make room;
   - a tab that closes leaves a gap the others close, from where they stood;
   - the page comes from the side its tab is on.

   Widths are the stylesheet's (`.dv-tab`, index.css: the tab in front is wider, on
   a transition), the raised slab is `lib/workspace/tab-glide.ts`, and a tab being
   dragged is dockview's: nothing here answers a `move`. */
import type { DockviewApi, IDockviewPanel } from "dockview-react"

import { MOBILE_BREAKPOINT } from "@/hooks/use-device"
import { GLIDE } from "@/lib/glide"
import { still, travel } from "@/lib/glide-run"

const PAGE_MS = 320
const PAGE_EASE = "cubic-bezier(0.25, 1, 0.5, 1)"
/** How far a page comes from its side, and how far one with no side rises. */
const ASIDE_PX = 26
const BELOW_PX = 10
/** A new tab is this wide when it is only its mark. */
const SHUT_PX = 34

const tabsOf = (api: DockviewApi) =>
  api.groups.flatMap((group) => [...group.element.querySelectorAll<HTMLElement>(":scope > .dv-tabs-and-actions-container .dv-tab")])

/** Tabs make room and close up. Returns the teardown. */
export function watchTabs(api: DockviewApi): () => void {
  let before = new Map<HTMLElement, number>()
  const subs = [
    api.onWillMutateLayout(({ kind }) => {
      before = new Map(kind === "add" || kind === "remove" ? tabsOf(api).map((tab) => [tab, tab.offsetLeft]) : [])
    }),
    api.onDidMutateLayout(({ kind }) => {
      if (before.size === 0 || still() || document.visibilityState !== "visible") return
      const tabs = tabsOf(api)
      /* The new tab is shut before anything is measured: it pushes the rest along by
         growing, and what is left for them to travel is the width it starts with. */
      if (kind === "add")
        for (const tab of tabs) {
          if (before.has(tab)) continue
          tab.animate([{ width: `${SHUT_PX}px`, minWidth: `${SHUT_PX}px` }, {}], {
            duration: 280,
            easing: getComputedStyle(tab).getPropertyValue("--spring-glide") || "ease-out",
          })
        }
      const moved = tabs.map((tab) => ({ tab, by: (before.get(tab) ?? tab.offsetLeft) - tab.offsetLeft }))
      for (const { tab, by } of moved) if (by !== 0) travel(tab, by, GLIDE)
      before.clear()
    }),
  ]
  return () => subs.forEach((sub) => sub.dispose())
}

/** Whether this strip draws only the tab in front, as a phone's does. */
const oneTab = ({ panels, activePanel }: DockviewApi["groups"][number]) =>
  window.innerWidth < MOBILE_BREAKPOINT &&
  panels.every((panel) => panel === activePanel || !panel.view.tab.element.offsetParent)

/** Pages arrive from the side of their tab. Returns the teardown. */
export function watchPages(api: DockviewApi): () => void {
  const front = new Map<string, IDockviewPanel>()
  const note = () => {
    for (const group of api.groups) if (group.activePanel) front.set(group.id, group.activePanel)
  }
  note()
  const turn = () => {
    for (const group of api.groups) {
      const panel = group.activePanel
      const was = front.get(group.id)
      if (!panel || panel === was) continue
      front.set(group.id, panel)
      const pane = panel.view.content.element.parentElement
      /* The first page of a group arrives with the group. And a phone's strip is one
         tab, so its page has no side to come from: the one before it is gone at
         once, and a fade would show the bare ground, through the tab overview too
         as it folds away. */
      if (!was || oneTab(group) || !pane?.classList.contains("dv-render-overlay") || still()) continue
      const [from, to] = [group.panels.indexOf(was), group.panels.indexOf(panel)]
      const start = from < 0 ? `0 ${BELOW_PX}px` : `${to > from ? ASIDE_PX : -ASIDE_PX}px 0`
      pane.animate([{ translate: start }, { translate: "0 0" }], { duration: PAGE_MS, easing: PAGE_EASE })
      /* Sooner seen than still, so nothing is read through. */
      pane.animate([{ opacity: 0 }, { opacity: 1 }], { duration: PAGE_MS * 0.6, easing: PAGE_EASE })
    }
  }
  const subs = [api.onDidActivePanelChange(turn), api.onDidLayoutFromJSON(note), api.onDidRemoveGroup((group) => front.delete(group.id))]
  return () => subs.forEach((sub) => sub.dispose())
}
