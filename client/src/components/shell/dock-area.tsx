/* -- The dock's one instance, and the slot a frame puts it in --
   The shell's arrangement is a frame (`lib/shell-layouts.ts`), and frames are
   swapped when the reader picks another layout. The dock must survive that:
   every tab, its ACP connection, its scroll and its saved layout. So no frame
   renders the dock. The shell owns one host element, portals the dock into it
   once (`DockOutlet`), and a frame only says *where* it goes by rendering a
   `DockSlot`; the host element is moved into whichever slot is mounted.

   The move is `moveBefore` where the browser has it (Chromium 133+, so every
   Electron build we ship): an atomic move that keeps scroll offsets, focus and
   iframes as they were. Elsewhere it is `appendChild`, which keeps every React
   state (nothing remounts) but may reset a scroll offset or reload an iframe.
   Between two slots -- the commit that swaps frames -- the host waits in the
   stash, a laid-out but invisible box, so it is never detached.

   Slots are a stack, not an owner: the host is always in the newest live one.
   Suspense hides committed content by detaching its refs and re-attaches them
   on reveal, so a frame suspended under a fallback frame hands the dock to the
   fallback and takes it back, with no slot left holding an empty box. */
import * as React from "react"
import { createPortal } from "react-dom"

type MovableParent = HTMLElement & { moveBefore?: (node: Node, child: Node | null) => void }

function move(node: HTMLElement, into: MovableParent) {
  if (node.parentNode === into) return
  if (node.isConnected && into.isConnected && typeof into.moveBefore === "function") into.moveBefore(node, null)
  else into.appendChild(node)
}

/** The handle the shell keeps for the dock: one element, moved, never recreated. */
export interface DockHost {
  /** What the dock is portalled into. Its classes are the column the dock
      fills (`flex min-h-0 flex-1`), so a slot left `contents` makes it a
      flex child of whatever the frame put the slot in. */
  readonly element: HTMLElement
  /** Where the element waits while no slot holds it. */
  stash: HTMLElement | null
  /** Every mounted slot, oldest first; the host is in the last. */
  readonly slots: HTMLElement[]
}

export function useDockHost(): DockHost {
  const ref = React.useRef<DockHost | null>(null)
  if (!ref.current) {
    const element = document.createElement("div")
    element.className = "flex min-h-0 flex-1"
    ref.current = { element, stash: null, slots: [] }
  }
  return ref.current
}

export const DockHostContext = React.createContext<DockHost | null>(null)

/**
 * Where the frame wants the dock. Exactly one per frame (two live at once is a
 * bug: the newer one takes the dock). `contents` by default,
 * so the dock is a flex child of the slot's parent -- give the slot a class of
 * its own (`flex min-h-0 flex-1 flex-col`, a grid cell) to make it the box.
 */
export function DockSlot({ className = "contents" }: { className?: string }) {
  const host = React.useContext(DockHostContext)
  if (!host) throw new Error("DockSlot rendered outside the shell's DockHostContext")
  /* A ref callback with a cleanup, not an effect: React runs a ref's cleanup
     before it removes the node, so the host is parked while the old slot is
     still in the document, and attaches the new one in the layout phase,
     before the dock's own effects measure anything. */
  const attach = React.useCallback(
    (slot: HTMLDivElement | null) => {
      if (!slot) return
      host.slots.push(slot)
      move(host.element, slot)
      return () => {
        const at = host.slots.lastIndexOf(slot)
        if (at !== -1) host.slots.splice(at, 1)
        const next = host.slots.at(-1) ?? host.stash
        if (next?.isConnected) move(host.element, next)
      }
    },
    [host]
  )
  return <div ref={attach} data-dock-slot className={className} />
}

/** The dock's mount: the stash and the portal. Rendered by the shell after the
    frame, so the frame's slot has the host by the time the dock's effects run. */
export function DockOutlet({ host, children }: { host: DockHost; children: React.ReactNode }) {
  const stash = React.useCallback(
    (element: HTMLDivElement | null) => {
      host.stash = element
    },
    [host]
  )
  return (
    <>
      <div
        ref={stash}
        aria-hidden
        data-dock-stash
        className="pointer-events-none invisible fixed inset-0 -z-10 overflow-hidden"
      />
      {createPortal(children, host.element)}
    </>
  )
}
