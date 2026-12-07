/* ── How far the agent's checklist has got ──
   The reading, and the one place that decides which of the thread's items IS
   the checklist — a `todos` tool call, or failing that the thread's own ACP
   plan. */
import { formatCount } from "@/components/composer-strip"
import { useMemo, useState } from "react"

import { TodoChecklist } from "@/components/todo-checklist"
import { Button } from "@/components/ui/button"
import { Panel, PanelTrigger } from "@/components/ui/panel"
import {
  READING_MARK,
  READING_TRIGGER,
  ReadingBubble,
  ReadingFace,
  Ring,
  ReadingPopoverContent,
} from "@/components/composer/indicator"
import { extractTodos, toolViewOf } from "@/lib/tools"
import { type PlanItem, type ThreadState, type ToolItem } from "@/lib/store"
import { cn } from "@/lib/utils"

/**
 * The agent's checklist, when it arrives through a tool call instead of ACP's
 * `plan` channel. Claude Code's `TodoWrite` and OpenCode's `todowrite` both
 * send the list as tool *input* and return nothing worth reading, and neither
 * maps to ACP's `plan` channel — so without this the most-repeated call in a
 * long thread has no surface at all. A real ACP plan is NOT read here: it
 * arrives as its own session update, at its own point in the conversation, so
 * the transcript draws it in place (`PlanStep`). This one has no such point —
 * it is the input of a call the agent makes over and over, and a row per
 * revision is what one collapsed reading exists to avoid.
 *
 * `toolViewOf` is the single place that says "this call IS a todo list"; the
 * newest such call wins, so an agent revising its list mid-turn replaces the
 * reading rather than stacking one per revision.
 */
export function threadTodos(thread: Pick<ThreadState, "items">) {
  const todoItem = [...thread.items]
    .reverse()
    // Not a subagent's: a child's checklist is its own, drawn in its rail, and
    // letting it win here handed the reading to whichever worker wrote last.
    .find((item): item is ToolItem => item.kind === "tool" && !item.parentId && toolViewOf(item) === "todos")
  /* Claude Code's ACP adapter now sends TodoWrite as an ACP `plan` update
     rather than a tool call with input, so with no such call the thread's own
     plan (never a subagent's) is the checklist. */
  const planItem = todoItem
    ? null
    : [...thread.items]
        .reverse()
        .find((item): item is PlanItem => item.kind === "plan" && !item.parentId && item.entries.length > 0)
  const todos = todoItem ? extractTodos(todoItem) : planItem ? planItem.entries : null
  return todos && todos.length > 0 ? todos : null
}

/**
 * How far the agent's checklist has got, beside the context ring.
 *
 * A trigger and a popover, not a row: the checklist is the same *kind* of
 * answer as the context reading — one number that is true of the thread right
 * now, wanted at a glance and read in full only when something looks wrong —
 * so it is drawn the same way and stands in the same cluster. It has been a
 * card on the composer's shelf (folded behind a 14px sliver) and a card at the
 * foot of the transcript (a screenful of scrolling from view); both were the
 * whole list, permanently, for a question that is usually "how far along".
 *
 * The ring is the progress and the popover is the steps. The list inside it
 * scrolls — a popover is a fixed surface with a viewport of its own, which is
 * the thing the shelf could not offer without taking the room from the
 * transcript.
 */
export function TodoIndicator({ thread }: { thread: ThreadState }) {
  // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on the one field it reads
  const todos = useMemo(() => threadTodos(thread), [thread.items])
  const [open, setOpen] = useState(false)
  if (!todos) return null

  const total = todos.length
  const completed = todos.filter((todo) => todo.status === "completed").length
  const current =
    todos.find((todo) => todo.status === "in_progress") ??
    todos.find((todo) => todo.status !== "completed")
  const percent = Math.round((completed / total) * 100)

  return (
    <Panel open={open} onOpenChange={setOpen}>
      <PanelTrigger
        render={
          <Button
            variant="ghost"
            size="icon-xs"
            className={cn(READING_TRIGGER, "text-muted-foreground hover:text-foreground")}
            title={`Checklist — ${completed} of ${total} done${current ? ` · ${current.content}` : ""}`}
            aria-label="Checklist"
          >
            {/* The dial rides inside the pill — its own dress rather than a
                generic glyph, but the same one-face bargain. The count rides
                the dial on a narrow panel and becomes the pill's `2/5` where
                there is room — the same bargain the other four readings
                strike, so the cluster is one row. */}
            <ReadingFace
              icon={<Ring percent={percent} className={READING_MARK} />}
              label={`${completed}/${total}`}
              after={<ReadingBubble>{formatCount(completed)}</ReadingBubble>}
            />
          </Button>
        }
      />
      <ReadingPopoverContent
        heading="Checklist"
        meta={`${completed}/${total}`}
        className="max-h-[min(28rem,var(--available-height))] w-[min(26rem,calc(100vw-1.5rem))]"
      >
        {/* The popover shell is the one scroller: it is already capped and
            overflow-y-auto, so a capped list inside it scrolled twice. The rows
            carry their own inset, so the list reaches the card's edge and the
            marks stand under the heading. The popover is "where is it now", so
            it is always the whole list, never a revision's changes. */}
        <TodoChecklist items={todos} className="-mx-2" />
      </ReadingPopoverContent>
    </Panel>
  )
}
