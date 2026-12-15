/* ── One kind's rows under an answer ──
   The model's closing fence for a kind (`lib/suggestions`), drawn in the same
   footer slot Sources and the token figure use. Every kind is this one
   component; what differs is its entry in `SUGGEST_KINDS` — and above all its
   `layout`, because the kinds are not the same object and should not look it:

   - `cards` (follow-ups): a grid of numbered tiles, two across once the panel
     is wide enough. Each tile is a direction — a title, then the message it
     would send — so it reads as a choice between ideas rather than a menu of
     sentences. The tile itself fills the composer; Fork & send sits in its
     foot.
   - `commands` (project commands): one tile per command under the caption,
     a terminal glyph leading it. The project's own name for the command
     titles the row (`SuggestKindDef.title`), the line itself
     sits under it on a `$` prompt in monospace, and the row's end says what a
     click does — Insert, because the click fills a `!` line and runs nothing.
   - `asks` (ask another agent): the pair the line names, its task, and an
     **Ask now** that launches the ask from the click with a config popover
     beside it (`suggestion-ask.tsx`).
   - `list` (replies, files): one card of hairline rows, the shape every
     other list in the app wears.

   Every door is the same contract whatever the dress. A click fills the
   composer like a history recall — replaced, unsent, editable — and nothing
   runs. A `forkable` kind also offers **Fork & send**: the thread is branched
   at this answer's turn and the words go out as the branch's first message,
   leaving this thread where it is. That one sends, because sending is what
   was asked for; it is offered only where the runtime can fork (the caller
   passes `onFork` or nothing). Rows past `FOLDED_ROWS` fold behind "N more"
   so a generous answer does not push the transcript's foot off screen. */
import * as React from "react"
import { ArrowUpRightIcon, ChevronDownIcon, CornerDownLeftIcon, GitBranchIcon, type LucideIcon } from "lucide-react"

import { AskRows, type AskLaunch } from "@/components/suggestion-ask"
import { LABEL } from "@/components/tool-parts"
import { Spinner } from "@/components/ui/spinner"
import type { AskProfiles } from "@/lib/settings"
import type { SuggestGroup, SuggestRow } from "@/lib/suggestions"
import { dominantTextDir } from "@/lib/text-direction"
import { takeoff } from "@/lib/morph"
import { cn } from "@/lib/utils"

/** The list's ground: the registry card's ring over `bg-card`, the same object
    `Group` draws in settings. No shadow — this sits on a transcript that
    already scrolls under a shadowed composer. */
const CARD_OF_ROWS = "min-w-0 divide-y overflow-hidden rounded-xl bg-card ring-1 ring-foreground/10"

/** Rows shown before the rest fold behind "N more". */
const FOLDED_ROWS = 4

const FOCUS_RING = "outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"

const NO_ASK_PROFILES: AskProfiles = {}

interface Folding {
  more: number
  onMore: () => void
}

interface Forking {
  fork?: (row: SuggestRow) => void
  forking: string | null
}

export function SuggestionGroup({
  group,
  onPick,
  onFork,
  onAsk,
  askProfiles,
  className,
}: {
  group: SuggestGroup
  /** Fill the composer with the picked row's words. Replaces, like a history recall. */
  onPick: (text: string) => void
  /** Branch the thread at this turn and send the words there. Absent = the
      runtime cannot fork, and no row offers it. */
  onFork?: (text: string) => Promise<unknown>
  /** Launch a suggested ask from the click. Absent = the server cannot. */
  onAsk?: (launch: AskLaunch) => Promise<unknown>
  /** The thread's "Ask agents" choices, shown where they override a pick. */
  askProfiles?: AskProfiles
  className?: string
}) {
  const { kind, rows } = group
  const [open, setOpen] = React.useState(false)
  const [forking, setForking] = React.useState<string | null>(null)
  if (rows.length === 0) return null
  const layout = kind.layout ?? "list"
  const folded = !open && rows.length > FOLDED_ROWS + 1
  const shown = folded ? rows.slice(0, FOLDED_ROWS) : rows
  const folding: Folding = { more: folded ? rows.length - FOLDED_ROWS : 0, onMore: () => setOpen(true) }

  const fork =
    kind.forkable && onFork
      ? (row: SuggestRow) => {
          if (forking) return
          setForking(row.line)
          /* Failures are recorded into the thread by the action; this only
             clears the row's busy state. */
          onFork(row.fill)
            .catch(() => {})
            .finally(() => setForking(null))
        }
      : undefined

  return (
    <div
      data-slot="suggestion-group"
      data-kind={kind.id}
      data-layout={layout}
      className={cn(
        "mt-1 mb-2 flex min-w-0 flex-col gap-1.5",
        "animate-in fade-in-0 slide-in-from-bottom-1 duration-200 ease-out",
        className
      )}
    >
      {layout === "commands" ? (
        <CommandPanel caption={kind.caption} icon={kind.icon} rows={shown} onPick={onPick} {...folding} />
      ) : (
        <>
          <Caption caption={kind.caption} icon={kind.icon} />
          {layout === "cards" ? (
            <PromptCards rows={shown} onPick={onPick} fork={fork} forking={forking} {...folding} />
          ) : layout === "asks" ? (
            <AskRows rows={shown} onPick={onPick} onAsk={onAsk} askProfiles={askProfiles ?? NO_ASK_PROFILES} />
          ) : (
            <RowList rows={shown} mono={kind.mono} onPick={onPick} fork={fork} forking={forking} {...folding} />
          )}
        </>
      )}
    </div>
  )
}

function Caption({ caption, icon: Icon }: { caption: string; icon: LucideIcon }) {
  return (
    <span className={cn(LABEL, "flex items-center gap-1.5")}>
      {/* The readings line's icon size, so the turn's foot is one column. */}
      <Icon aria-hidden className="size-3 shrink-0 text-muted-foreground/70" />
      {caption}
    </span>
  )
}

/* ── cards: follow-ups ── */

function PromptCards({
  rows,
  onPick,
  fork,
  forking,
  more,
  onMore,
}: { rows: SuggestRow[]; onPick: (text: string) => void } & Forking & Folding) {
  return (
    <div className="grid min-w-0 grid-cols-1 gap-2 @panel-sm:grid-cols-2">
      {rows.map((row, index) => (
        <div
          key={row.line}
          className={cn(
            "group/suggestion relative flex min-w-0 flex-col overflow-hidden rounded-xl ring-1 ring-foreground/10 transition duration-200 ease-out",
            "bg-linear-to-b from-card to-muted/30 shadow-xs",
            "hover:-translate-y-px hover:shadow-md hover:ring-foreground/20 focus-within:ring-foreground/25",
            "motion-reduce:transition-none motion-reduce:hover:translate-y-0"
          )}
        >
          <button
            type="button"
            onClick={(event) => {
              takeoff("msg", event.currentTarget, row.fill)
              onPick(row.fill)
            }}
            title={row.fill}
            className={cn(
              "flex min-w-0 flex-1 cursor-pointer items-start gap-2.5 rounded-xl px-3 pt-3 pb-2.5 text-start",
              FOCUS_RING
            )}
          >
            <span
              aria-hidden
              className={cn(
                "mt-px flex size-5 shrink-0 items-center justify-center rounded-md bg-prose-strong/10 font-mono text-[0.6875rem] font-semibold text-prose-strong tabular-nums ring-1 ring-prose-strong/25 transition-colors",
                "group-hover/suggestion:bg-prose-strong group-hover/suggestion:text-background"
              )}
            >
              {index + 1}
            </span>
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              {row.title && (
                <span dir={dominantTextDir(row.title)} className="truncate text-sm leading-5 font-medium text-prose-heading">
                  {row.title}
                </span>
              )}
              <span
                dir={dominantTextDir(row.text)}
                className={cn(
                  "line-clamp-3 min-w-0",
                  row.title ? "text-[0.8125rem] leading-5 text-muted-foreground" : "text-sm leading-5 text-foreground/90"
                )}
              >
                {row.text}
              </span>
            </span>
            <ArrowUpRightIcon
              aria-hidden
              className={cn(
                "mt-0.5 size-3.5 shrink-0 text-muted-foreground/0 transition",
                "group-hover/suggestion:text-muted-foreground group-focus-within/suggestion:text-muted-foreground"
              )}
            />
          </button>
          {fork && (
            <div className="flex items-center justify-end border-t border-foreground/5 px-1.5 py-1">
              <ForkButton row={row} fork={fork} forking={forking} label />
            </div>
          )}
        </div>
      ))}
      {more > 0 && (
        <button
          type="button"
          onClick={onMore}
          className={cn(
            "flex min-h-12 cursor-pointer items-center justify-center gap-1.5 rounded-xl border border-dashed border-foreground/15 text-xs text-muted-foreground transition-colors",
            "hover:border-foreground/30 hover:text-foreground",
            FOCUS_RING
          )}
        >
          <ChevronDownIcon aria-hidden className="size-3.5" />
          {more} more
        </button>
      )}
    </div>
  )
}

/* ── commands: project commands ── */

function CommandPanel({
  caption,
  icon: Icon,
  rows,
  onPick,
  more,
  onMore,
}: { caption: string; icon: LucideIcon; rows: SuggestRow[]; onPick: (text: string) => void } & Folding) {
  /* The follow-up tiles' language, not a panel with a title bar: the caption
     sits above like every other kind's, and each command is a tile of its own
     — a terminal glyph, the project's name for it, and the line in monospace
     on a `$` prompt, with no box nested inside the box. */
  return (
    <>
      <Caption caption={caption} icon={Icon} />
      <div className="flex min-w-0 flex-col gap-1.5">
        {rows.map((row) => (
          <button
            key={row.line}
            type="button"
            onClick={(event) => {
              takeoff("msg", event.currentTarget, row.fill)
              onPick(row.fill)
            }}
            title={`Insert into the composer: ${row.fill}`}
            className={cn(
              "group/suggestion flex w-full min-w-0 cursor-pointer items-center gap-3 rounded-xl px-3 py-2.5 text-start ring-1 ring-foreground/10 transition duration-200 ease-out",
              "bg-linear-to-b from-card to-muted/30 shadow-xs",
              "hover:-translate-y-px hover:shadow-md hover:ring-foreground/20 focus-visible:ring-foreground/25",
              "motion-reduce:transition-none motion-reduce:hover:translate-y-0 pointer-coarse:py-3",
              FOCUS_RING
            )}
          >
            <span
              aria-hidden
              className={cn(
                "flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground ring-1 ring-foreground/10 transition-colors",
                "group-hover/suggestion:bg-foreground group-hover/suggestion:text-background"
              )}
            >
              <Icon className="size-4" />
            </span>
            <span className="flex min-w-0 flex-1 flex-col">
              {row.title && (
                <span dir={dominantTextDir(row.title)} className="truncate text-sm leading-5 font-medium text-prose-heading">
                  {row.title}
                </span>
              )}
              <span className="flex min-w-0 items-baseline gap-1.5 font-mono text-xs leading-5">
                <span aria-hidden className="shrink-0 text-muted-foreground/60 select-none">
                  $
                </span>
                <span
                  className={cn(
                    "truncate transition-colors",
                    row.title ? "text-muted-foreground" : "text-foreground/90",
                    "group-hover/suggestion:text-foreground"
                  )}
                >
                  {row.text}
                </span>
              </span>
            </span>
            <span
              className={cn(
                "flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-xs text-muted-foreground opacity-0 transition",
                "group-hover/suggestion:opacity-100 group-focus-visible/suggestion:opacity-100 pointer-coarse:opacity-100"
              )}
            >
              <CornerDownLeftIcon aria-hidden className="size-3" />
              <span className="hidden @panel-sm:inline">Insert</span>
            </span>
          </button>
        ))}
        {more > 0 && (
          <div className={CARD_OF_ROWS}>
            <MoreRow more={more} onMore={onMore} />
          </div>
        )}
      </div>
    </>
  )
}

/* ── list: replies, files, agents ── */

function RowList({
  rows,
  mono,
  onPick,
  fork,
  forking,
  more,
  onMore,
}: { rows: SuggestRow[]; mono?: boolean; onPick: (text: string) => void } & Forking & Folding) {
  return (
    <div className={CARD_OF_ROWS}>
      {rows.map((row) => (
        <div
          key={row.line}
          className="group/suggestion flex min-w-0 transition-colors hover:bg-muted focus-within:bg-muted"
        >
          <button
            type="button"
            onClick={(event) => {
              takeoff("msg", event.currentTarget, row.fill)
              onPick(row.fill)
            }}
            title={row.fill}
            className={cn(
              "flex min-w-0 flex-1 cursor-pointer px-3 py-2 text-start pointer-coarse:py-3",
              FOCUS_RING,
              "focus-visible:ring-inset",
              mono ? "items-center" : "items-start"
            )}
          >
            <span
              dir={dominantTextDir(row.text)}
              className={cn(
                "min-w-0 flex-1 text-muted-foreground transition-colors group-hover/suggestion:text-foreground group-focus-within/suggestion:text-foreground",
                mono ? "truncate font-mono text-xs leading-5" : "line-clamp-2 text-sm leading-5"
              )}
            >
              {row.text}
            </span>
          </button>
          {fork && (
            <div className="flex shrink-0 items-start py-1.5 pe-1.5">
              <ForkButton row={row} fork={fork} forking={forking} hover />
            </div>
          )}
        </div>
      ))}
      {more > 0 && <MoreRow more={more} onMore={onMore} />}
    </div>
  )
}

/* ── shared pieces ── */

function MoreRow({ more, onMore }: Folding) {
  return (
    <button
      type="button"
      onClick={onMore}
      className={cn(
        "flex w-full cursor-pointer items-center gap-1.5 px-3 py-1.5 text-start text-xs text-muted-foreground transition-colors",
        "hover:bg-muted hover:text-foreground focus-visible:bg-muted",
        FOCUS_RING,
        "focus-visible:ring-inset"
      )}
    >
      <ChevronDownIcon aria-hidden className="size-3.5" />
      {more} more
    </button>
  )
}

function ForkButton({
  row,
  fork,
  forking,
  label,
  hover,
}: {
  row: SuggestRow
  fork: (row: SuggestRow) => void
  forking: string | null
  /** Always say "Fork & send" (a tile's foot has the room). */
  label?: boolean
  /** Hidden until the row is hovered or focused; a finger always sees it. */
  hover?: boolean
}) {
  const busy = forking === row.line
  return (
    <button
      type="button"
      onClick={() => fork(row)}
      disabled={forking !== null}
      aria-label="Fork this thread here and send"
      title="Fork this thread at this answer and send it there"
      className={cn(
        "flex shrink-0 cursor-pointer items-center gap-1 rounded-md px-2 py-1 text-xs text-muted-foreground transition",
        "hover:bg-background hover:text-foreground disabled:cursor-default disabled:opacity-60",
        FOCUS_RING,
        hover &&
          !busy &&
          "opacity-0 group-hover/suggestion:opacity-100 group-focus-within/suggestion:opacity-100 pointer-coarse:opacity-100"
      )}
    >
      {busy ? <Spinner className="size-3" /> : <GitBranchIcon aria-hidden className="size-3" />}
      <span className={label ? undefined : "hidden @panel-sm:inline"}>Fork &amp; send</span>
    </button>
  )
}
