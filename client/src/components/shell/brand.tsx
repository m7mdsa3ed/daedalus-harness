/* -- The brand and the palette --
   The wordmark that goes home and the palette's button. Classic stands them on
   one row in the sidebar's header (`BrandRow`), level with the tab strip; a
   frame with no sidebar can stand either anywhere, and `compact` drops the
   wordmark for a rail. */
import { SearchIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Logo } from "@/components/ui/logo"
import { HEADER_CHIP } from "@/lib/header-chrome"
import { formatChord } from "@/lib/shortcuts"
import { cn } from "@/lib/utils"

export function BrandMark({
  onHome,
  compact = false,
  className,
}: {
  onHome: () => void
  /** The mark alone, for a narrow rail. */
  compact?: boolean
  className?: string
}) {
  return (
    <button
      type="button"
      onClick={onHome}
      aria-label="Go to homepage"
      className={cn(
        "flex shrink-0 items-center gap-2 rounded-md pl-2 outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50",
        className
      )}
    >
      <Logo idle className="size-4 shrink-0" />
      {!compact && <span className="brand-script text-xl leading-none">Daedalus</span>}
    </button>
  )
}

/** The palette's button. `chord` is whatever the palette is bound to on this
    device, so the tooltip says the key that actually works. */
export function PaletteButton({
  chord,
  onOpen,
  className,
}: {
  chord: string
  onOpen: () => void
  className?: string
}) {
  return (
    <Button
      variant="ghost"
      size="icon-xs"
      className={cn(HEADER_CHIP, "text-muted-foreground", className)}
      title={`Search threads and commands (${formatChord(chord)})`}
      aria-label="Search"
      onClick={onOpen}
    >
      <SearchIcon />
    </Button>
  )
}

/** The commit this build came from: the short hash, with the subject and the
    day in its tooltip and its accessible name. Nothing where the build had no
    git history. */
export function BuildCommit({ className }: { className?: string }) {
  const commit = __APP_COMMIT__
  if (!commit) return null
  const day = commit.date ? new Date(commit.date).toLocaleDateString() : ""
  const detail = [commit.subject, day].filter(Boolean).join(" · ")
  return (
    <span
      title={`${commit.hash}${detail ? ` — ${detail}` : ""}`}
      aria-label={`Latest commit ${commit.hash}${detail ? `: ${detail}` : ""}`}
      className={cn(
        "min-w-0 shrink select-text truncate rounded-sm bg-muted px-1.5 py-0.5 font-mono text-[10px] leading-none text-muted-foreground",
        className
      )}
    >
      {commit.hash}
    </span>
  )
}

/** The brand row: the app header's own row (`--app-header-row-h`), a drag
    region, the brand and the build's commit at the start and the palette at the
    end. */
export function BrandRow({
  onHome,
  onOpenPalette,
  paletteChord,
}: {
  onHome: () => void
  onOpenPalette: () => void
  paletteChord: string
}) {
  return (
    <div data-drag-region className="flex h-[var(--app-header-row-h)] items-center gap-2">
      <BrandMark onHome={onHome} />
      <BuildCommit />
      {/* The palette, beside the brand. It is the app's own, not a route's and
          not a dock group's. */}
      <PaletteButton chord={paletteChord} onOpen={onOpenPalette} className="ml-auto" />
    </div>
  )
}
