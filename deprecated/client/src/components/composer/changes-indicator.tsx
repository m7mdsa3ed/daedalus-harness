/* ── What the last turn that wrote anything did to the worktree ──
   The count in the footer's cluster, the file list its popover holds, and the
   way back into source control narrowed to those paths. */
import { formatCount } from "@/components/composer-strip"
import { useMemo, useState } from "react"
import { FileDiffIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Panel, PanelTrigger } from "@/components/ui/panel"
import {
  READING_MARK,
  READING_TRIGGER,
  ReadingBubble,
  ReadingFace,
  OpenInInspector,
  READING_LIST,
  ReadingPopoverContent,
} from "@/components/composer/indicator"
import { shortPath } from "@/lib/tools"
import { withTurnChanges } from "@/components/thread-view/turn-footers"
import { useLayoutOptions } from "@/lib/layout-options"
import { useThread } from "@/lib/store"
import type { ChangedFile, TurnChanges } from "@/lib/workspace/git-api"
import { cn } from "@/lib/utils"

/* Git's own letter for a changed file, and the tone the app already gives that
   outcome elsewhere. A letter rather than four icons: A/M/D/R is the shortest
   thing that is unambiguous, and this list is read at `text-sm` beside a path. */
const FILE_STATUS: Record<ChangedFile["status"], { letter: string; tone: string }> = {
  added: { letter: "A", tone: "text-success" },
  modified: { letter: "M", tone: "text-warning" },
  deleted: { letter: "D", tone: "text-destructive" },
  renamed: { letter: "R", tone: "text-primary" },
}

/** The two figures, in the one place they are spelled. */
export function DiffCount({ added, removed }: { added: number; removed: number }) {
  return (
    <span className="shrink-0 font-mono text-xs tabular-nums">
      <span className="text-success">+{added}</span>{" "}
      <span className="text-destructive">−{removed}</span>
    </span>
  )
}

/** The files a turn changed, git's letter and figures beside each path. The
    composer's popover and the Details panel's Changes section draw the same list. */
export function ChangedFileList({ files, className }: { files: ChangedFile[]; className?: string }) {
  return (
    <ul className={cn("space-y-1", className)}>
      {files.map((file) => (
        <li key={file.path} className="flex items-center gap-2 text-sm">
          <span
            className={cn("grid size-5 shrink-0 place-items-center font-mono font-semibold", FILE_STATUS[file.status].tone)}
            title={file.status}
          >
            {FILE_STATUS[file.status].letter}
          </span>
          {/* shortPath, not truncate: a path clipped at the end loses the
              filename, which is the only part being scanned for. */}
          <span
            className="min-w-0 flex-1 truncate font-mono text-foreground"
            title={file.from ? `${file.from} → ${file.path}` : file.path}
          >
            {shortPath(file.path, 40)}
          </span>
          {file.binary ? (
            <span className="shrink-0 text-xs text-muted-foreground">binary</span>
          ) : (
            <DiffCount added={file.additions} removed={file.deletions} />
          )}
        </li>
      ))}
    </ul>
  )
}

/** The newest gated turn's changes for a thread — what the composer's chip and
    the Details panel's Changes section both read. The same gate as the
    transcript's footer (`withTurnChanges`): git measures a window, not an author.
    `ThreadView` seeds `turnChanges` into the store, so this only reads it. */
export function useLatestChanges(sessionId: string): TurnChanges | undefined {
  const { showConfigNotices } = useLayoutOptions()
  const thread = useThread(sessionId)
  return useMemo(
    () => [...withTurnChanges(thread.items, thread.turnActive, thread.turnChanges, showConfigNotices).values()].at(-1),
    [thread.items, thread.turnActive, thread.turnChanges, showConfigNotices]
  )
}

/**
 * What the last turn that wrote anything did to the worktree, beside the
 * checklist, the workers and the context ring.
 *
 * It was a chip in the transcript, under the turn that earned it — which put
 * the same reading in a different place every turn and scrolled it out of view
 * the moment the next answer arrived. It is the same *kind* of answer as the
 * three beside it: one number that is true of the thread right now, glanced at
 * constantly and read in full rarely. So it is the same shape (a 24px trigger
 * over a popover) in the same cluster, and the file list — which is what a
 * chip could never show without a second surface — is what the popover holds.
 *
 * `changes` is already gated by the caller (`withTurnChanges` +
 * `turnCouldTouchFiles` in thread-view): git measures a *window*, not an
 * author, so a turn that only read or searched is never handed one. Nothing
 * about that bargain moved here.
 */
export function ChangesIndicator({
  changes,
}: {
  changes?: TurnChanges
}) {
  const [open, setOpen] = useState(false)
  if (!changes || changes.files.length === 0) return null

  const count = changes.files.length
  const added = changes.files.reduce((n, f) => n + f.additions, 0)
  const removed = changes.files.reduce((n, f) => n + f.deletions, 0)
  const label = `${count} ${count === 1 ? "file" : "files"}`

  return (
    <Panel open={open} onOpenChange={setOpen}>
      <PanelTrigger
        render={
          <Button
            variant="ghost"
            size="icon-xs"
            className={cn(READING_TRIGGER, "text-muted-foreground hover:text-foreground")}
            title={`${label} — +${added} −${removed}`}
            aria-label={`${label} changed`}
          >
            {/* The subagent count's bargain: the mark rides inside the pill where
                the panel has room for words, and stands bare with the bubble on
                it where it does not — one count, two dresses, never both, both
                shared with the four beside it. */}
            <ReadingFace
              icon={<FileDiffIcon className={READING_MARK} />}
              label={label}
              after={<ReadingBubble>{formatCount(count)}</ReadingBubble>}
            />
          </Button>
        }
      />
      <ReadingPopoverContent
        wide
        heading={label}
        meta={<DiffCount added={added} removed={removed} />}
        action={<OpenInInspector tab="changes" onOpen={() => setOpen(false)} />}
      >
        <p className="text-xs text-muted-foreground">
          What the last turn that wrote anything did to the worktree — git's count, not the
          transcript's, so a shell command that edited a file is in it.
        </p>
        <ChangedFileList files={changes.files} className={cn("-mx-1 px-1", READING_LIST)} />
      </ReadingPopoverContent>
    </Panel>
  )
}
