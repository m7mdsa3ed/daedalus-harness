/* ── Moving a running command to the background ──
   Only a person does it: the agent waits for every command it runs. The agent
   marks the calls that can be moved (`canBackgroundCall`), so a runtime without
   the act draws no button. The act is the thread view's, handed down as a
   context, and a row drawn outside a live thread simply has none. */
import * as React from "react"
import { ArrowDownToLineIcon } from "lucide-react"
import { useElapsed } from "@/components/step-row"
import { Button } from "@/components/ui/button"
import { useFeature } from "@/lib/queries/surfaces"
import type { ToolItem } from "@/lib/store"
import { canBackgroundCall, toolHeading } from "@/lib/tools"

/** Resolves once the server has answered; rejects when it could not. */
export const BackgroundCommandContext = React.createContext<((toolCallId: string) => Promise<unknown>) | null>(null)

const isMovable = (tool: ToolItem) => tool.status === "in_progress" && canBackgroundCall(tool.meta)

/** The button for the newest of `tools` that is running and can be moved, or
    nothing. A row hands its one call, a folded group all of its own. */
export function BackgroundCommandButton({ tools }: { tools: ReadonlyArray<ToolItem> }) {
  const move = React.useContext(BackgroundCommandContext)
  const tool = tools.filter(isMovable).at(-1)
  if (!move || !tool) return null
  return <MoveButton key={tool.id} tool={tool} move={move} />
}

function MoveButton({ tool, move }: { tool: ToolItem; move: (toolCallId: string) => Promise<unknown> }) {
  const offered = useFeature("backgroundCommand")
  const [busy, setBusy] = React.useState(false)
  /* The live clock's own patience (`StepRow`): a quick command should not
     flash a button. */
  const elapsed = useElapsed(tool.startedAt ?? 0, true)
  if (!offered || elapsed === null || elapsed < 2000) return null
  return (
    <Button
      type="button"
      variant="ghost"
      size="xs"
      disabled={busy}
      onClick={(event) => {
        event.stopPropagation()
        setBusy(true)
        /* The failure is said in the transcript by the action itself. */
        move(tool.id).catch(() => {}).finally(() => setBusy(false))
      }}
      title={`Move "${toolHeading(tool).title}" to the background: the agent goes on without waiting for it`}
      className="shrink-0 text-muted-foreground"
    >
      <ArrowDownToLineIcon />
      <span className="sr-only @panel-sm:not-sr-only">Background</span>
    </Button>
  )
}
