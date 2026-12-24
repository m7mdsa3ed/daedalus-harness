import { useState } from "react"
import { CheckIcon, ChevronDownIcon, ChevronUpIcon } from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { cn } from "@/lib/utils"
import { Fold } from "@/components/ui/fold"

export interface ChecklistItem {
  content: string
  status: "completed" | "in_progress" | "pending"
  priority?: "high" | "medium" | "low"
  note?: string
}

const STATUS_LABEL: Record<ChecklistItem["status"], string> = {
  completed: "Done",
  in_progress: "In progress",
  pending: "To do",
}

/** A checklist longer than this shows a peek with a "Show all N" toggle. Three,
    not the whole list: a plan of eight steps drew eight lines in every call's
    pane and in the transcript's plan step, so the one reader question — "how
    far along" — was buried under the answer to a question nobody asked. */
export const CHECKLIST_PEEK = 3

function StatusMark({ status }: { status: ChecklistItem["status"] }) {
  if (status === "completed") {
    return (
      <span className="grid size-4 place-items-center rounded-full bg-primary/15 text-primary">
        <CheckIcon className="size-2.5" strokeWidth={3} />
      </span>
    )
  }
  if (status === "in_progress") {
    return (
      <span className="grid size-4 place-items-center rounded-full ring-[1.5px] ring-primary ring-inset">
        <span className="size-1.5 rounded-full bg-primary" />
      </span>
    )
  }
  return <span className="size-4 rounded-full ring-1 ring-muted-foreground/40 ring-inset" />
}

function ChecklistRow({ item, index }: { item: ChecklistItem; index: number }) {
  return (
    <li
      key={`${item.content}-${index}`}
      aria-current={item.status === "in_progress" ? "step" : undefined}
      className={cn(
        "flex min-w-0 items-start gap-2.5 rounded-lg px-2 py-1.5 text-start",
        item.status === "in_progress" && "bg-muted"
      )}
    >
      <span aria-hidden className="flex h-5 shrink-0 items-center">
        <StatusMark status={item.status} />
      </span>
      <div className="min-w-0 flex-1">
        <span className="sr-only">{STATUS_LABEL[item.status]}: </span>
        <span
          className={cn(
            "break-words text-sm leading-5",
            item.status === "completed"
              ? "text-muted-foreground line-through decoration-muted-foreground/50"
              : item.status === "in_progress"
                ? "font-medium text-foreground"
                : "text-foreground/80"
          )}
        >
          {item.content}
        </span>
        {item.note && (
          <p className="mt-0.5 break-words text-xs leading-snug text-muted-foreground">{item.note}</p>
        )}
      </div>
      {item.priority === "high" && item.status !== "completed" && (
        <Badge variant="destructive" className="mt-0.5 shrink-0">
          high
        </Badge>
      )}
    </li>
  )
}

/**
 * The reader's view of a plan: at most `CHECKLIST_PEEK` rows with a "Show all N"
 * toggle. When there is a current step the peek leads with it — the step in
 * progress and what comes after, rather than the completed rows already done
 * — so the peek answers "what is it doing now" first.
 *
 * One list, not a card per row: a plan of eight steps used to read as eight
 * stacked boxes. Only the step in progress is set apart, by its ground.
 */
export function peekChecklist(items: ChecklistItem[], all: boolean, peek = CHECKLIST_PEEK): { shown: ChecklistItem[]; hidden: number } {
  const total = items.length
  if (all || total <= peek) return { shown: items, hidden: 0 }
  const activeAt = items.findIndex((item) => item.status === "in_progress")
  /* The current step leads the peek when it is past the first few, so the peek
     answers "what is it doing now" rather than the completed rows already done. */
  const shown = activeAt >= peek - 1 ? items.slice(activeAt, activeAt + peek) : items.slice(0, peek)
  return { shown, hidden: total - shown.length }
}

export function TodoChecklist({ items, className }: { items: ChecklistItem[]; className?: string }) {
  const [all, setAll] = useState(false)
  const total = items.length
  const capped = total > CHECKLIST_PEEK
  const { shown, hidden } = peekChecklist(items, all)
  return (
    <div className={cn("flex min-w-0 flex-col", className)}>
      <Fold open swap={all}>
        <ul className="flex min-w-0 flex-col">
          {shown.map((item, index) => (
            <ChecklistRow key={`${item.content}-${index}`} item={item} index={index} />
          ))}
        </ul>
      </Fold>
      {hidden > 0 && (
        <button
          type="button"
          onClick={() => setAll(true)}
          aria-expanded={false}
          className="inline-flex self-start items-center gap-1 rounded-md px-2 py-1 text-xs text-muted-foreground transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none"
        >
          <ChevronDownIcon className="size-3" />
          Show all {total}
        </button>
      )}
      {capped && all && (
        <button
          type="button"
          onClick={() => setAll(false)}
          aria-expanded
          className="inline-flex self-start items-center gap-1 rounded-md px-2 py-1 text-xs text-muted-foreground transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none"
        >
          <ChevronUpIcon className="size-3" />
          Show less
        </button>
      )}
    </div>
  )
}

/** The same list, uncapped: for a pane the reader opened deliberately (a step's
    expanded detail, the composer's popover), where asking for the whole list is
    the point and a second toggle is noise. */
export function TodoChecklistFull({ items, className }: { items: ChecklistItem[]; className?: string }) {
  return (
    <ul className={cn("flex min-w-0 flex-col", className)}>
      {items.map((item, index) => (
        <ChecklistRow key={`${item.content}-${index}`} item={item} index={index} />
      ))}
    </ul>
  )
}

/**
 * The checklist at a side column's measure: one line a row, the step in progress
 * set apart, the steps still to do under it, and the finished ones folded behind
 * a count — the answer to "what is it doing and what is left" without a screen of
 * struck-through rows. A row's whole text is its `title`.
 */
export function CompactChecklist({ items, className }: { items: ChecklistItem[]; className?: string }) {
  const [showDone, setShowDone] = useState(false)
  const done = items.filter((item) => item.status === "completed")
  const open = items.filter((item) => item.status !== "completed")
  const row = (item: ChecklistItem, index: number) => (
    <li
      key={`${item.content}-${index}`}
      aria-current={item.status === "in_progress" ? "step" : undefined}
      title={item.note ? `${item.content}\n${item.note}` : item.content}
      className={cn(
        "flex min-w-0 items-center gap-2 rounded-md px-1.5 py-1 text-xs leading-4",
        item.status === "in_progress" && "bg-muted"
      )}
    >
      <span aria-hidden className="flex shrink-0 items-center">
        <StatusMark status={item.status} />
      </span>
      <span className="sr-only">{STATUS_LABEL[item.status]}: </span>
      <span
        className={cn(
          "min-w-0 flex-1 truncate",
          item.status === "completed"
            ? "text-muted-foreground line-through decoration-muted-foreground/50"
            : item.status === "in_progress"
              ? "font-medium text-foreground"
              : "text-foreground/80"
        )}
      >
        {item.content}
      </span>
      {item.priority === "high" && item.status !== "completed" && (
        <span aria-label="High priority" className="size-1.5 shrink-0 rounded-full bg-destructive" />
      )}
    </li>
  )
  return (
    <div className={cn("flex min-w-0 flex-col", className)}>
      <ul className="flex max-h-56 min-w-0 flex-col overflow-y-auto overscroll-contain">
        {open.map((item, index) => row(item, index))}
      </ul>
      {done.length > 0 && (
        <>
          <button
            type="button"
            aria-expanded={showDone}
            onClick={() => setShowDone((value) => !value)}
            className="inline-flex self-start items-center gap-1 rounded-md px-1.5 py-1 text-xs text-muted-foreground transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none"
          >
            {showDone ? <ChevronUpIcon className="size-3" /> : <ChevronDownIcon className="size-3" />}
            {showDone ? "Hide" : "Show"} {done.length} done
          </button>
          <Fold open={showDone}>
            {showDone && (
              <ul className="flex max-h-40 min-w-0 flex-col overflow-y-auto overscroll-contain">
                {done.map((item, index) => row(item, index))}
              </ul>
            )}
          </Fold>
        </>
      )}
    </div>
  )
}
