/* -- The header band --
   An overlay spanning the top of the column the dock is in -- the column's bar,
   not the window's. The dock's top groups join this row (`data-header-band`;
   `syncHeaderOverlap` in workspace/dock-header.ts measures how much of a panel
   it covers), and a strip cannot join a row above the box it is in, so a frame
   puts `HeaderBand` inside the same positioned box as its `DockSlot`.

   Two contracts a frame must keep: exactly one `HeaderBand` mounted (the dock
   finds it by `[data-app-header]`, and measures `[data-header-left]` for what
   a strip in the row must reserve), and the box it stands in is
   `position: relative`. A band that mounts later -- a frame swap -- announces
   itself (`announceAppHeader`) so the dock re-measures against it.

   `pointer-events-none`, with each occupant turning it back on: its own box is
   nothing but the ground its chips stand on plus the blur. Left live it
   swallows every press between them. Below `md` the header is the same
   container as the transcript (`px-4`); `px-1` above, where the chips stand
   on the card's own edge. */
import * as React from "react"
import { GitBranch, XIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { ProgressiveBlur } from "@/components/ui/progressive-blur"
import { SidebarTrigger } from "@/components/ui/sidebar"
import type { PresetId } from "@/components/workspace/dock-context"
import { announceAppHeader } from "@/components/workspace/dock-header"
import { LayoutMenu } from "@/components/workspace/tab-actions"
import { HEADER_CHIP } from "@/lib/header-chrome"
import { AssistantKey } from "@/components/assistant/assistant-key"
import type { SidebarVariant } from "@/lib/layout-options"
import { IS_POPOUT } from "@/lib/popout"
import { navigateTo, threadPath } from "@/lib/router"
import type { SessionMeta } from "@/lib/settings"
import { TagChip, effectiveTags, useThreadTags } from "@/lib/thread-tags"
import { cn } from "@/lib/utils"

export function HeaderBand({
  sidebarVariant,
  captionClear = true,
  className,
  children,
}: {
  /** `inset` draws no blur: the strip stands in the row above the card there. */
  sidebarVariant: SidebarVariant
  /** Keep the gutter for the window's caption buttons (Electron, WCO). False
      when another column stands under them at the window's right edge. */
  captionClear?: boolean
  className?: string
  /** The left cluster's occupants (`HeaderControls`, or a frame's own). */
  children?: React.ReactNode
}) {
  React.useLayoutEffect(() => announceAppHeader(), [])
  return (
    <header
      data-app-header
      data-drag-region
      data-caption-clear={captionClear ? undefined : "false"}
      className={cn(
        "pointer-events-none absolute inset-x-0 top-0 z-30 flex h-[var(--app-header-h)] items-center gap-1 bg-transparent px-4 pt-[var(--app-inset-top)] md:px-1",
        className
      )}
    >
      {/* The strip is an overlay at every width (`index.css`) and the
          transcript scrolls up under the tabs and this bar, so the bar carries
          a progressive blur that takes those lines out of focus before they
          reach the chips. Caveat: a backdrop filter turns off the window's
          vibrancy/acrylic across the band. */}
      <ProgressiveBlur
        position="top"
        height="calc(100% + 1rem)"
        blurLevels={[0.4, 0.8, 1.4, 2.2, 3.4, 5.4, 8.6, 14]}
        className={cn("absolute inset-x-0 top-0 -z-10", sidebarVariant === "inset" && "hidden")}
      />
      {/* One 4px gutter at every width, the same one the tab strip keeps
          between its tabs and its +/list buttons (`tab-actions.tsx`). */}
      <div data-header-left className="flex min-w-0 items-center gap-1">
        {children}
      </div>
    </header>
  )
}

export interface HeaderControlsProps {
  isMobile: boolean
  /** The thread in front's parent, when it is a branch. */
  forkedFrom: SessionMeta | undefined
  /** The thread in front itself, for its tag chips. */
  active?: SessionMeta
  /** The dock's arrangement presets. */
  onLayoutPick: (preset: PresetId) => void
  /** The sidebar's toggle. Off for a frame with no shadcn sidebar to toggle. */
  sidebarToggle?: boolean
}

/** Classic's header occupants: the sidebar toggle, the dock's layout menu (not
    on a phone, which has no splits), a popout's close, and a branch's chip. No
    title and no crumb -- every route is a tab, and the tab says the name. */
export function HeaderControls({ isMobile, forkedFrom, active, onLayoutPick, sidebarToggle = true }: HeaderControlsProps) {
  const vocabulary = useThreadTags()
  const tags = active ? effectiveTags(active, vocabulary).filter((t) => t.id !== "deleted" && t.id !== "hidden") : []
  return (
    <>
      {sidebarToggle && <SidebarTrigger className={cn(HEADER_CHIP, "pointer-events-auto shrink-0")} />}
      <AssistantKey />
      {!isMobile && (
        <LayoutMenu
          onPick={onLayoutPick}
          className={cn(HEADER_CHIP, "pointer-events-auto shrink-0 [-webkit-app-region:no-drag]")}
        />
      )}
      {IS_POPOUT && window.desktop?.closeWindow && (
        <Button
          variant="ghost"
          size="icon-xs"
          className={cn(HEADER_CHIP, "pointer-events-auto shrink-0 [-webkit-app-region:no-drag]")}
          onClick={() => void window.desktop?.closeWindow?.()}
          title="Close window"
          aria-label="Close window"
        >
          <XIcon className="size-3.5" />
        </Button>
      )}
      {/* The thread in front's tags — what it is (Signal, GitHub, Done,
          Closed, your own), drawn here once so the tab strip stays titles. */}
      {tags.length > 0 && (
        <span className="pointer-events-auto hidden shrink-0 items-center gap-1 md:inline-flex">
          {tags.slice(0, 3).map((tag) => (
            <TagChip key={tag.id} tag={tag} />
          ))}
        </span>
      )}
      {/* A branch says where it came from, once, beside the tab that names it.
          Clicking goes to the parent thread as it is now. */}
      {forkedFrom && (
        <Button
          variant="outline"
          size="xs"
          title={`Open ${forkedFrom.title}`}
          className="pointer-events-auto hidden min-w-0 shrink-0 text-muted-foreground sm:inline-flex"
          onClick={() => navigateTo(threadPath(forkedFrom.id), { pick: true })}
        >
          <GitBranch />
          <span className="max-w-36 truncate">{forkedFrom.title}</span>
        </Button>
      )}
    </>
  )
}
