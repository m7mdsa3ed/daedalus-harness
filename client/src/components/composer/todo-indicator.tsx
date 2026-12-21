/* ── How far the agent's checklist has got ──
   The reading, and the one place that decides which of the thread's items IS
   the checklist — a `todos` tool call, or failing that the thread's own ACP
   plan. */
import { formatCount } from "@/components/composer-strip"
import { useState } from "react"

import { TodoChecklistFull } from "@/components/todo-checklist"
import { Prose } from "@/components/prose"
import { Button } from "@/components/ui/button"
import { SquareKanbanIcon } from "lucide-react"
import { Panel, PanelTrigger } from "@/components/ui/panel"
import {
  READING_MARK,
  READING_TRIGGER,
  ReadingBubble,
  ReadingFace,
  Ring,
  ReadingPopoverContent,
} from "@/components/composer/indicator"
import { extractPlanBoardCall, extractTodos, planBoardTodos, toolViewOf, type TodoEntry } from "@/lib/tools"
import { sameJson, useSessionMeta, useThreadSelect, type PlanItem, type ThreadState, type ToolItem } from "@/lib/store"
import { boardPath, navigateTo } from "@/lib/router"
import { useThreadPlan, type ThreadPlan } from "@/lib/queries/plan"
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
  /* The plan server's answers each carry the whole plan as the board has it, so
     the newest of them is the reading — a `plan_step` moves one item and its
     input could not say how far the list has got. Newest first, and a plain
     list call (or a plan call still running) newer than every answered one
     hands the reading to the rule below. */
  for (const item of [...thread.items].reverse()) {
    if (item.kind !== "tool" || item.parentId) continue
    if (extractPlanBoardCall(item)) {
      const answered = planBoardTodos(item)
      if (answered) return answered
    }
    if (toolViewOf(item) === "todos") break
  }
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
 *
 * Where the list comes from, in priority order:
 *
 *  1. **the thread's board plan** (`GET /api/sessions/:id/plan`, feature
 *     `planBoard`) whenever it has one — that is the task card a person follows
 *     on the board and a restarted thread picks back up, so it is the plan;
 *  2. a `plan`/`todos` tool call's own answer or input in this transcript;
 *  3. the thread's own ACP `plan` update (Claude Code's adapter sends TodoWrite
 *     that way, and Codex sends a real plan).
 *
 * `boardTodos` is the merge point: a thread on the board plan shows THAT, even
 * while a runtime that still keeps its own list (Codex, OpenCode) also writes
 * one — the board one wins and is named ("on WEB-12") so the two cannot be
 * mistaken for each other. A thread with no board plan (a runtime with the plan
 * server unlinked) reads the transcript as it always did.
 */
/* The card's board is not in the answer — `/board?task=<id>` lands on whichever
   board holds it, because the board workspace redirects a task from another
   board to its own. */

export function boardTodos(plan: ThreadPlan | undefined): TodoEntry[] | null {
  if (!plan || !plan.task || plan.todos.length === 0) return null
  return plan.todos.map((t) => ({ content: t.text, key: t.id, status: t.status }))
}

/** The checklist a thread has right now and where it came from — the board's
    plan when there is one, else the transcript's. One reading for the composer's
    ring and the Details panel's section. */
export function useThreadChecklist(sessionId: string) {
  /* Its own subscription: the list is re-read when the items move and the
     reading renders only when the list itself changed — not per streamed chunk. */
  const transcript = useThreadSelect(sessionId, threadTodos, sameJson)
  /* A started thread only: the route answers 404 for an id the server has not
     minted, which a draft's is. In parallel with the subscription: the first
     drawing shows the transcript's list until the answer lands, then the
     board's. */
  const meta = useSessionMeta(sessionId)
  const { plan } = useThreadPlan(sessionId, !!meta)
  const onBoard = boardTodos(plan)
  const todos = onBoard ?? transcript
  if (!todos) return null
  const total = todos.length
  const completed = todos.filter((todo) => todo.status === "completed").length
  const current =
    todos.find((todo) => todo.status === "in_progress") ??
    todos.find((todo) => todo.status !== "completed")
  return {
    todos,
    total,
    completed,
    current,
    percent: Math.round((completed / total) * 100),
    /** The board card the plan lives on, when it is the board's. */
    card: onBoard ? plan!.task : null,
    markdown: onBoard ? plan!.markdown : undefined,
  }
}

export function TodoIndicator({ sessionId }: { sessionId: string }) {
  const checklist = useThreadChecklist(sessionId)
  const [open, setOpen] = useState(false)
  if (!checklist) return null
  const { todos, total, completed, current, percent, card } = checklist

  return (
    <Panel open={open} onOpenChange={setOpen}>
      <PanelTrigger
        render={
          <Button
            variant="ghost"
            size="icon-xs"
            className={cn(READING_TRIGGER, "text-muted-foreground hover:text-foreground")}
            title={`${card ? `Plan on ${card.key}` : "Checklist"} — ${completed} of ${total} done${current ? ` · ${current.content}` : ""}`}
            aria-label={card ? "Plan" : "Checklist"}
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
        heading={card ? `Plan · ${card.key}` : "Checklist"}
        meta={`${completed}/${total}`}
        action={
          card ? (
            <Button
              variant="ghost"
              size="xs"
              className="-mx-2 -mb-2 justify-start text-muted-foreground hover:text-foreground"
              onClick={() => {
                setOpen(false)
                navigateTo(boardPath(undefined, card.id))
              }}
              title={`Open ${card.key} on the board`}
            >
              <SquareKanbanIcon aria-hidden data-icon="inline-start" />
              Open on board
            </Button>
          ) : undefined
        }
        className="max-h-[min(28rem,var(--available-height))] w-[min(26rem,calc(100vw-1.5rem))]"
      >
        {/* The plan's prose when the board has one — a task's description is the
            brief the plan lives in, and opening the popover is where a reader
            looks for it. Clipped to a few lines so the todos stay in view. */}
        {card && checklist.markdown && (
          <div className="max-h-32 overflow-y-auto overscroll-contain rounded-lg bg-muted/40 px-2 py-1.5">
            <Prose text={checklist.markdown} className="text-xs" />
          </div>
        )}
        {/* The popover shell is the one scroller: it is already capped and
            overflow-y-auto, so a capped list inside it scrolled twice. The rows
            carry their own inset, so the list reaches the card's edge and the
            marks stand under the heading. The popover is "where is it now", so
            it is always the whole list, never a revision's changes. */}
        <TodoChecklistFull items={todos} className="-mx-2" />
      </ReadingPopoverContent>
    </Panel>
  )
}
