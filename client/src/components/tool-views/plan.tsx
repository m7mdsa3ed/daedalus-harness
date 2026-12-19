/* The `plan` server's calls as a layout of their own: `plan_step`, `plan_get`
   and `plan_note` each answer the whole plan as the board holds it, and drawn
   through the generic MCP view that was a JSON object to open (`plan_set` is a
   todo list and gets the checklist layout already). The answer's todos are what
   the plan IS now — that is the pane, one checklist as `TodoChecklist` draws a
   plan's steps, with the refusal said in a sentence first when `{applied: false}`. */
import { TodoChecklist } from "@/components/todo-checklist"
import type { McpToolViewProps } from "@/components/tool-views/mcp-registry"
import { planBoardTodos, planWriteRefused } from "@/lib/tools"

export function PlanCallDetail({ item }: McpToolViewProps) {
  const todos = planBoardTodos(item)
  const refused = planWriteRefused(item)
  if (!todos && !refused) return null
  return (
    <div className="flex min-w-0 flex-col gap-2 px-2 py-1.5">
      {refused && (
        <p className="text-sm text-muted-foreground">
          Not written — the plan had changed since it was read. This is the plan as it stands.
        </p>
      )}
      {todos && <TodoChecklist items={todos} className="-mx-2" />}
    </div>
  )
}

