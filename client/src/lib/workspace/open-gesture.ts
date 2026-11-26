/* ── A click that says where ──
   A place-shaped row (a thread, a project, a settings section, a nav row) is
   clicked to go there in the tab in front. The browser's own modifiers say the
   other two shapes, so a reader who knows them never needs the row's menu:
   ⌘/Ctrl-click or a middle click is a tab of its own, Shift-click a column
   beside the tab in front. Every row reads its click through `openGesture`
   and lands it through `openWithGesture`, so no row spells them differently.

   A phone has no column to make (the fold takes it back), so Shift there is a
   new tab like the others. */
import type * as React from "react"

import { MOBILE_BREAKPOINT } from "@/hooks/use-device"
import { navigateTo } from "@/lib/router"
import { openBeside, openInNewTab } from "@/lib/workspace/open-threads"

export type OpenGesture = "here" | "newTab" | "beside"

export function openGesture(event: React.MouseEvent | MouseEvent): OpenGesture {
  if (event.button === 1 || event.metaKey || event.ctrlKey) return "newTab"
  if (event.shiftKey) return window.innerWidth < MOBILE_BREAKPOINT ? "newTab" : "beside"
  return "here"
}

/** Land `path` the way the click asked. Answers false for a plain click, which
    is the row's own navigation to make (it may close a drawer or focus a
    composer first). A window without a dock just navigates. */
export function openWithGesture(event: React.MouseEvent | MouseEvent, path: string): boolean {
  const gesture = openGesture(event)
  if (gesture === "here") return false
  event.preventDefault()
  const landed = gesture === "beside" ? openBeside(path) : openInNewTab(path)
  if (!landed) navigateTo(path)
  return true
}

/** The middle button never raises `click` on a button, so a row that wants it
    listens for `auxclick` too — and cancels the press, or the button starts the
    platform's autoscroll. Spread onto the row. */
export function middleClickProps(path: string | null | undefined) {
  if (!path) return {}
  return {
    onMouseDown: (event: React.MouseEvent) => {
      if (event.button === 1) event.preventDefault()
    },
    onAuxClick: (event: React.MouseEvent) => {
      if (event.button === 1) openWithGesture(event, path)
    },
  }
}
