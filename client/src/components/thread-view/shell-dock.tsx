import * as React from "react"
import { AnimatePresence, m, useReducedMotion } from "motion/react"
import { ChevronRightIcon, TerminalIcon } from "lucide-react"
import type { BackgroundShell } from "@daedalus/protocol"
import { useNow } from "@/components/composer/agents-indicator"
import { DISCLOSE_EXIT, StepMeta } from "@/components/step-row"
import { BackgroundJobs, JumpableJobs } from "@/components/thread-view/thread-status"
import { BADGE, RUN_OPEN, RunHead } from "@/components/workflow-run"
import { useLayoutOptionsContext } from "@/lib/layout-options"
import { formatDuration } from "@/lib/tokens"
import { cn } from "@/lib/utils"

/** The newest line a job printed, for the folded line's caption. */
function lastLine(tail: string | undefined): string | undefined {
  return tail?.split("\n").filter((line) => line.trim()).at(-1)
}

/**
 * The thread's background shell commands, on the composer — the same capsule a
 * workflow run past its turn is drawn as (`WorkflowRun` with `where="dock"`):
 * folded, one line on the card's top edge with the command, its newest output
 * and how long it has run; open, the job list the foot's status line draws,
 * each a jump to the call that started it. Mounted only while the agent lists
 * a job (`thread.shells`), so it goes when the last one exits.
 */
export function ShellDock({
  jobs,
  locate,
  onCancel,
}: {
  jobs: readonly BackgroundShell[]
  locate?: (id: string) => string | undefined
  /** Stop one job, where the runtime takes a per-job stop (`canKillShell`). */
  onCancel?: (jobId: string) => void | Promise<unknown>
}) {
  const view = useLayoutOptionsContext()
  const systemReducedMotion = useReducedMotion()
  const reduceMotion = view.calmMotion || !!systemReducedMotion
  const [open, setOpen] = React.useState(false)
  const bodyRef = React.useRef<HTMLDivElement>(null)
  const now = useNow(true)
  const toggle = () => setOpen((v) => !v)

  const only = jobs.length === 1 ? jobs[0] : undefined
  const name = only ? only.description || only.command : `${jobs.length} background commands`
  const newest = [...jobs].sort((a, b) => b.startedAt - a.startedAt).find((job) => job.tail)
  const caption = lastLine(newest?.tail)
  const startedAt = Math.min(...jobs.map((job) => job.startedAt))
  const list = [...jobs]

  return (
    <div className="pointer-events-auto relative h-9 last:-mb-1">
      <div
        data-run=""
        data-wide=""
        data-where="dock"
        data-still={reduceMotion ? "" : undefined}
        data-run-docked="shells"
        data-open={open ? "" : undefined}
        data-live=""
        className="run-cap"
      >
        <span aria-hidden data-cap-ground="" />
        <div data-cap-head="" className="flex min-w-0 items-center gap-x-2 px-2.5 py-1">
          <RunHead
            open={open}
            onToggle={toggle}
            icon={TerminalIcon}
            name={name}
            badge={BADGE.running}
            caption={caption}
            active
            paused={false}
          />
          <button
            type="button"
            tabIndex={-1}
            aria-hidden
            onClick={toggle}
            className="grid size-4 shrink-0 place-items-center text-muted-foreground transition-colors hover:text-foreground @panel-sm:order-last"
          >
            <ChevronRightIcon className={cn("size-4 transition-transform duration-300", open && "rotate-90")} />
          </button>
          <div className="hidden min-h-5 min-w-0 shrink-0 items-center @panel-sm:flex">
            <StepMeta parts={[formatDuration(Math.max(0, now - startedAt))]} />
          </div>
        </div>
        <div data-cap-body="">
          <AnimatePresence initial={false}>
            {open && (
              <m.div
                key="shell-body"
                ref={bodyRef}
                initial={reduceMotion ? false : { height: 0 }}
                animate={{ height: "auto" }}
                exit={{ height: 0, transition: reduceMotion ? { duration: 0 } : DISCLOSE_EXIT }}
                transition={reduceMotion ? { duration: 0 } : RUN_OPEN}
                /* Capped to the room over the composer and scrolled inside it,
                   once it has opened, as a docked run's board is. */
                onAnimationComplete={() => {
                  if (open && bodyRef.current) bodyRef.current.style.overflow = "hidden auto"
                }}
                className="max-h-[min(60dvh,30rem)] overflow-hidden overscroll-contain"
              >
                <div className="flex min-w-0 flex-col gap-3 border-t pt-3 pb-1.5">
                  {locate ? (
                    <JumpableJobs jobs={list} locate={locate} onCancel={onCancel} />
                  ) : (
                    <BackgroundJobs jobs={list} onCancel={onCancel} />
                  )}
                </div>
              </m.div>
            )}
          </AnimatePresence>
        </div>
      </div>
    </div>
  )
}
