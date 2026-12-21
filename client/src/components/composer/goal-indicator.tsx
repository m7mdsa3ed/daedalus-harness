/* ── The session's goal ──
   A long-running objective the runtime keeps working toward across turns (AIR
   `_session/goal`: Claude Code's Stop-hook judge, Codex's token-budgeted goal).
   The runtime reports it and the server keeps the newest (`goal` event,
   `caught_up.goal`), so this is a reading like the ring beside it: one fact
   about the thread right now, drawn in the scope row's cluster and absent when
   there is none.

   The controls are the runtime's, never a list of our own: a button is drawn
   only for an action the live process offers (`thread.goalActions`, which
   `caught_up.goalActions` has the last word on), and Claude, which
   takes `set` and `clear` alone, gets no Pause. Nothing is dispatched on a
   press — the absolute `goal` event moves the chip, this device's included — so
   a failure is the reply's, and it toasts. */
import * as React from "react"
import { Target } from "lucide-react"
import type { GoalAction, ThreadGoal } from "@daedalus/protocol"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/busy-button"
import { Button as PlainButton } from "@/components/ui/button"
import { Textarea } from "@/components/ui/textarea"
import { Panel, PanelTrigger } from "@/components/ui/panel"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import {
  READING_LIST,
  READING_MARK,
  READING_TRIGGER,
  ReadingPopoverContent,
} from "@/components/composer/indicator"
import { useCoarsePointer } from "@/hooks/use-device"
import type { Actions } from "@/lib/actions"
import { reportError } from "@/lib/errors"
import { formatDuration } from "@/lib/quota"
import { useFeature } from "@/lib/queries/surfaces"
import type { ThreadState } from "@/lib/store"
import { formatTokens } from "@/lib/tokens"
import { cn } from "@/lib/utils"

/** The longest objective the form takes — the runtimes' own cap. */
export const GOAL_MAX_CHARS = 4000

type GoalActions = Pick<Actions, "goal">

const STATUS_LABEL: Record<ThreadGoal["status"], string> = {
  active: "Active",
  paused: "Paused",
  blocked: "Blocked",
  complete: "Complete",
  limited: "Limited",
}

/* The tone is what the status asks of the reader: working (primary), done
   (success), stopped on something they may need to fix (warning), stood down
   (muted). Every one is a token the theme already chooses. */
const STATUS_TONE: Record<ThreadGoal["status"], string> = {
  active: "text-primary",
  paused: "text-muted-foreground",
  blocked: "text-warning",
  complete: "text-success",
  limited: "text-warning",
}

const ACTION_ERROR: Record<GoalAction, string> = {
  set: "Couldn't set the goal",
  pause: "Couldn't pause the goal",
  resume: "Couldn't resume the goal",
  clear: "Couldn't clear the goal",
}

function elapsedLabel(seconds: number): string | null {
  if (!(seconds > 0)) return null
  return seconds < 60 ? `${Math.round(seconds)}s` : formatDuration(seconds * 1000)
}

function tokensLabel(goal: ThreadGoal): string | null {
  if (goal.tokensUsed === undefined) return null
  return goal.tokenBudget
    ? `${formatTokens(goal.tokensUsed)}/${formatTokens(goal.tokenBudget)}`
    : formatTokens(goal.tokensUsed)
}

/** The numbers a runtime reports beside its goal, short enough for the face:
    Claude's iteration count, Codex's token spend and elapsed time. */
export function goalMetrics(goal: ThreadGoal): string[] {
  const out: string[] = []
  if (goal.iterations !== undefined) out.push(`${goal.iterations} iter`)
  const tokens = tokensLabel(goal)
  if (tokens) out.push(`${tokens} tok`)
  const elapsed = goal.timeUsedSeconds !== undefined ? elapsedLabel(goal.timeUsedSeconds) : null
  if (elapsed) out.push(elapsed)
  return out
}

export function GoalStatusBadge({ status, className }: { status: ThreadGoal["status"]; className?: string }) {
  return (
    <Badge variant="outline" className={cn("h-4 px-1.5 text-3xs", STATUS_TONE[status], className)}>
      {STATUS_LABEL[status]}
    </Badge>
  )
}

/**
 * The objective being written: a textarea capped at `GOAL_MAX_CHARS`, sent as
 * `set` — which replaces a goal that is already there. ⌘/Ctrl+Enter sends.
 * Shared by the chip's Replace and the "+" menu's Set a goal.
 */
export function GoalForm({
  sessionId,
  actions,
  initial = "",
  submitLabel,
  onDone,
  onCancel,
}: {
  sessionId: string
  actions: GoalActions
  initial?: string
  submitLabel: string
  onDone: () => void
  onCancel: () => void
}) {
  const coarse = useCoarsePointer()
  const size = coarse ? "sm" : "xs"
  const [text, setText] = React.useState(initial)
  const [busy, setBusy] = React.useState(false)
  const objective = text.trim()

  const submit = async () => {
    if (!objective || busy) return
    setBusy(true)
    try {
      await actions.goal(sessionId, "set", objective)
      onDone()
    } catch (err) {
      reportError(err, ACTION_ERROR.set)
    } finally {
      setBusy(false)
    }
  }

  return (
    <form
      className="flex flex-col gap-2"
      onSubmit={(event) => {
        event.preventDefault()
        void submit()
      }}
    >
      <Textarea
        autoFocus
        value={text}
        maxLength={GOAL_MAX_CHARS}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
            event.preventDefault()
            void submit()
          }
        }}
        placeholder="What should the agent keep working toward?"
        aria-label="Goal objective"
        className="max-h-48 min-h-20 text-sm"
      />
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs tabular-nums text-muted-foreground">
          {text.length}/{GOAL_MAX_CHARS}
        </span>
        <div className="flex gap-1.5">
          <PlainButton type="button" variant="ghost" size={size} onClick={onCancel}>
            Cancel
          </PlainButton>
          <Button type="submit" size={size} disabled={!objective} loading={busy}>
            {submitLabel}
          </Button>
        </div>
      </div>
    </form>
  )
}

/**
 * The goal's reading in the composer's scope row: the target mark (in the
 * status's tone) on a narrow panel, and from `@panel-sm` up the objective,
 * truncated, with its status chip and whatever numbers the runtime reports.
 * The popover holds the whole objective, the judge's last reason, and the
 * runtime's own actions. Draws nothing without a goal or the server feature.
 */
/** The goal in full — its objective, the runtime's last check and numbers, and
    what the runtime offers to do about it. The chip's popover and the Details
    panel's Goal section draw the same body. */
export function GoalBody({
  thread,
  sessionId,
  actions,
  editing,
  onEditing,
  onCleared,
}: {
  thread: Pick<ThreadState, "goal" | "goalActions">
  sessionId: string
  actions: GoalActions
  editing: boolean
  onEditing: (editing: boolean) => void
  onCleared?: () => void
}) {
  const coarse = useCoarsePointer()
  const [busy, setBusy] = React.useState<GoalAction | null>(null)
  const goal = thread.goal
  if (!goal) return null
  const offered = new Set(thread.goalActions)
  const size = coarse ? "sm" : "xs"
  const tokens = tokensLabel(goal)
  const elapsed = goal.timeUsedSeconds !== undefined ? elapsedLabel(goal.timeUsedSeconds) : null

  const run = async (action: Exclude<GoalAction, "set">) => {
    setBusy(action)
    try {
      await actions.goal(sessionId, action)
      if (action === "clear") onCleared?.()
    } catch (err) {
      reportError(err, ACTION_ERROR[action])
    } finally {
      setBusy(null)
    }
  }

  /* Pause only what is running, resume only what is stopped short of done:
     the runtime would refuse the rest, and a button that can only fail is
     not a control. */
  const canPause = offered.has("pause") && goal.status === "active"
  const canResume = offered.has("resume") && goal.status !== "active" && goal.status !== "complete"

  return (
    <>
      {editing ? (
        <GoalForm
          sessionId={sessionId}
          actions={actions}
          initial={goal.objective}
          submitLabel="Replace"
          onDone={() => onEditing(false)}
          onCancel={() => onEditing(false)}
        />
      ) : (
        <>
          <p className={cn("text-sm whitespace-pre-wrap break-words", READING_LIST)}>{goal.objective}</p>
          {goal.lastReason && (
            <div className="space-y-0.5 rounded-lg bg-muted/50 px-2.5 py-2">
              <p className="text-xs font-medium text-muted-foreground">Last check</p>
              <p className="text-xs whitespace-pre-wrap break-words">{goal.lastReason}</p>
            </div>
          )}
          {(goal.iterations !== undefined || tokens || elapsed) && (
            <dl className="space-y-1 text-sm">
              {goal.iterations !== undefined && (
                <GoalRow label="Iterations">{goal.iterations}</GoalRow>
              )}
              {tokens && <GoalRow label={goal.tokenBudget ? "Tokens / budget" : "Tokens"}>{tokens}</GoalRow>}
              {elapsed && <GoalRow label="Time">{elapsed}</GoalRow>}
            </dl>
          )}
          {(canPause || canResume || offered.has("set") || offered.has("clear")) && (
            <div className="flex flex-wrap items-center gap-1.5 pt-1">
              {canPause && (
                <Button variant="outline" size={size} loading={busy === "pause"} disabled={busy !== null} onClick={() => void run("pause")}>
                  Pause
                </Button>
              )}
              {canResume && (
                <Button variant="outline" size={size} loading={busy === "resume"} disabled={busy !== null} onClick={() => void run("resume")}>
                  Resume
                </Button>
              )}
              {offered.has("set") && (
                <Button variant="outline" size={size} disabled={busy !== null} onClick={() => onEditing(true)}>
                  Replace
                </Button>
              )}
              {offered.has("clear") && (
                <Button
                  variant="ghost"
                  size={size}
                  className="ms-auto text-destructive hover:text-destructive"
                  loading={busy === "clear"}
                  disabled={busy !== null}
                  onClick={() => void run("clear")}
                >
                  Clear
                </Button>
              )}
            </div>
          )}
        </>
      )}
    </>
  )
}

export function GoalIndicator({
  thread,
  sessionId,
  actions,
}: {
  thread: Pick<ThreadState, "goal" | "goalActions">
  sessionId: string
  actions: GoalActions
}) {
  const enabled = useFeature("sessionGoal")
  const [open, setOpen] = React.useState(false)
  const [editing, setEditing] = React.useState(false)
  const goal = thread.goal
  if (!enabled || !goal) return null

  const metrics = goalMetrics(goal)
  const tone = STATUS_TONE[goal.status]

  return (
    <Panel
      open={open}
      onOpenChange={(next) => {
        setOpen(next)
        if (!next) setEditing(false)
      }}
    >
      <PanelTrigger
        render={
          <Button
            variant="ghost"
            size="icon-xs"
            className={cn(
              READING_TRIGGER,
              "min-w-0 text-muted-foreground hover:text-foreground @panel-sm:max-w-64"
            )}
            title={`Goal — ${STATUS_LABEL[goal.status]}${metrics.length ? ` · ${metrics.join(" · ")}` : ""}\n${goal.objective}`}
            aria-label={`Goal, ${STATUS_LABEL[goal.status]}`}
          >
            {/* The bare mark where the panel is narrow; the status rides its tone. */}
            <span className="@panel-sm:hidden inline-flex items-center justify-center">
              <Target className={cn(READING_MARK, tone)} />
            </span>
            {/* A face of its own rather than `ReadingFace`: that one truncates
                the whole label, and here only the objective may give way — the
                status and the numbers are what the reading is for. */}
            <span className="hidden @panel-sm:inline-flex h-5 max-w-full min-w-0 items-center gap-1 text-xs leading-none font-medium whitespace-nowrap">
              <Target className={cn(READING_MARK, "shrink-0", tone)} />
              <span className="min-w-0 truncate">{goal.objective}</span>
              <GoalStatusBadge status={goal.status} className="shrink-0" />
              {metrics.length > 0 && (
                <span className="shrink-0 font-normal tabular-nums text-muted-foreground">
                  {metrics.join(" · ")}
                </span>
              )}
            </span>
          </Button>
        }
      />
      <ReadingPopoverContent
        heading={editing ? "Replace goal" : "Goal"}
        meta={editing ? undefined : <GoalStatusBadge status={goal.status} />}
        className="w-80 max-w-[calc(100vw-2rem)]"
      >
        <GoalBody
          thread={thread}
          sessionId={sessionId}
          actions={actions}
          editing={editing}
          onEditing={setEditing}
          onCleared={() => setOpen(false)}
        />
      </ReadingPopoverContent>
    </Panel>
  )
}

function GoalRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-2">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="tabular-nums">{children}</dd>
    </div>
  )
}

/** "Set a goal" from the "+" menu, for a thread with none: the same form in a
    dialog, since the menu that opened it has already closed. */
export function GoalDialog({
  open,
  onOpenChange,
  sessionId,
  actions,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  sessionId: string
  actions: GoalActions
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="gap-4">
        <DialogHeader>
          <DialogTitle>Set a goal</DialogTitle>
          <DialogDescription>
            The agent keeps working toward it across turns until it is done, paused or cleared.
          </DialogDescription>
        </DialogHeader>
        {open && (
          <GoalForm
            sessionId={sessionId}
            actions={actions}
            submitLabel="Set goal"
            onDone={() => onOpenChange(false)}
            onCancel={() => onOpenChange(false)}
          />
        )}
      </DialogContent>
    </Dialog>
  )
}
