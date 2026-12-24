/* ── The vocabulary source control is read in ──
   What every part of the view agrees on: what a repository's read is worth so
   far, the one icon button, and the look of a section's heading, a row and a
   changed file, so a branch, a stash and a file read as one list.
   Nothing here talks to the server and nothing here holds state.

   What a *row* is no longer lives here: the four-groups-of-rows model it used
   to describe is gone, and one entry per path with a staged tri-state is
   `lib/workspace/working-set.ts`. */
import * as React from "react"
import { PlusSignIcon } from "@hugeicons/core-free-icons"
import { HugeiconsIcon } from "@hugeicons/react"
import { ChevronRightIcon } from "lucide-react"

import { Count } from "@/components/settings/primitives"
import { Button } from "@/components/ui/busy-button"
import { Spinner } from "@/components/ui/spinner"
import { useCoarsePointer } from "@/hooks/use-device"
import { cn } from "@/lib/utils"
import { basename } from "@/lib/workspace/fs-api"
import type { GitStatus } from "@/lib/workspace/git-api"

export interface RepoState {
  status: GitStatus | null
  error: string | null
  loading: boolean
}

/** An icon button with its label as a tooltip — the row actions are icon-only
    for room, and an icon with no name is a guess. The tap target is 44px on a
    finger and 24px with a mouse; both draw the same 14px glyph, so the row's
    rhythm does not change with the pointer. */
export function IconAction({
  label,
  icon,
  onClick,
  disabled,
  className,
  variant = "ghost",
  loading,
}: {
  label: string
  icon: typeof PlusSignIcon
  onClick: () => void
  disabled?: boolean
  className?: string
  variant?: React.ComponentProps<typeof Button>["variant"]
  loading?: boolean
}) {
  const coarse = useCoarsePointer()
  return (
    <Button
      title={label}
      variant={variant}
      size="icon-xs"
      disabled={disabled}
      loading={loading}
      onClick={onClick}
      aria-label={label}
      className={cn(coarse ? "size-11" : "size-6", className)}
    >
      {loading ? <Spinner className="size-3.5" /> : <HugeiconsIcon icon={icon} strokeWidth={2} className="size-3.5" />}
    </Button>
  )
}

/** `+12 −3` — drawn only where git counted something. */
export function LineCounts({
  insertions,
  deletions,
  className,
}: {
  insertions?: number | null
  deletions?: number | null
  className?: string
}) {
  if (!insertions && !deletions) return null
  return (
    <span className={cn("shrink-0 font-mono text-xs tabular-nums", className)}>
      {!!insertions && <span className="text-success">+{insertions}</span>}
      {!!insertions && !!deletions && " "}
      {!!deletions && <span className="text-destructive">−{deletions}</span>}
    </span>
  )
}

/** A row of any list here: the app's tree row (`files/file-tree.tsx`). The list
    holding it is `ROWS`, which is what keeps its corners off the pane's edge. */
export const rowClass = ({ coarse, active }: { coarse: boolean; active?: boolean }) =>
  cn("group flex w-full min-w-0 items-center gap-2 rounded-md px-2 text-left text-sm hover:bg-muted", coarse ? "min-h-11" : "min-h-7", active && "bg-muted")

export const ROWS = "flex flex-col gap-px px-1 pb-1"

/** What a pointer reveals on a row; a finger and a keyboard always have it. */
export const revealed = (coarse: boolean) =>
  !coarse && "opacity-0 group-hover:opacity-100 focus-visible:opacity-100 has-focus-visible:opacity-100"

/** A section's heading: the Details panel's fold line, with room for a tick
    before it and verbs after. Without `onToggle` it is a plain caption. */
export function SectionHead({
  title,
  icon,
  count,
  lines,
  open,
  onToggle,
  leading,
  actions,
  coarse,
}: {
  title: string
  /** In the chevron's place, for a section that does not fold. */
  icon?: React.ReactNode
  count?: number | null
  lines?: { insertions: number; deletions: number }
  open?: boolean
  onToggle?: () => void
  leading?: React.ReactNode
  actions?: React.ReactNode
  coarse: boolean
}) {
  const body = (
    <>
      <span aria-hidden className="grid size-4 shrink-0 place-items-center [&_svg]:size-3">
        {onToggle ? (
          <ChevronRightIcon className={cn("transition-transform motion-reduce:transition-none", open && "rotate-90")} />
        ) : (
          icon
        )}
      </span>
      <span className="min-w-0 truncate text-foreground">{title}</span>
      {!!count && <Count>{count}</Count>}
      {/* Only where the pane has room for them beside the verbs. */}
      {lines && <LineCounts {...lines} className="hidden font-normal @min-[24rem]:inline" />}
    </>
  )
  const box = "flex min-w-0 flex-1 items-center gap-2 self-stretch text-start"
  return (
    <div className={cn("flex items-center gap-2 pr-2 pl-3 text-xs font-medium text-muted-foreground", coarse ? "min-h-11" : "min-h-8")}>
      {leading}
      {onToggle ? (
        <button type="button" aria-expanded={open} onClick={onToggle} className={cn(box, "rounded-sm outline-none hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50")}>
          {body}
        </button>
      ) : (
        <div className={box}>{body}</div>
      )}
      {actions && <div className="flex shrink-0 items-center">{actions}</div>}
    </div>
  )
}

/** A changed file as a row says it: its letter, its name, its folder dimmed
    after it, its lines. The name gives way last. */
export function ChangedFile({
  mark,
  path,
  from,
  insertions,
  deletions,
  binary,
}: {
  mark: string
  path: string
  from?: string
  insertions?: number | null
  deletions?: number | null
  binary?: boolean
}) {
  const dir = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : ""
  return (
    <>
      <span className={cn("w-4 shrink-0 text-center font-mono text-xs font-medium", MARK_CLASS[mark] ?? "text-muted-foreground")}>{mark}</span>
      <span className={cn("min-w-0 truncate", mark === "D" && "line-through opacity-70")}>{basename(path)}</span>
      <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">{from ? `← ${from}` : dir}</span>
      {binary ? <span className="shrink-0 text-xs text-muted-foreground">binary</span> : <LineCounts insertions={insertions} deletions={deletions} />}
    </>
  )
}

/** A status letter's colour — the working set's and a commit's. */
const MARK_CLASS: Record<string, string> = {
  A: "text-success",
  "?": "text-success",
  M: "text-warning",
  D: "text-destructive",
  U: "text-destructive",
  R: "text-primary",
  C: "text-primary",
}
