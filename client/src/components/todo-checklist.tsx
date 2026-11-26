import { CheckIcon } from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { cn } from "@/lib/utils"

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

// One list, not a card per row: a plan of eight steps used to read as eight
// stacked boxes. Only the step in progress is set apart, by its ground.
export function TodoChecklist({ items, className }: { items: ChecklistItem[]; className?: string }) {
  return (
    <ul className={cn("flex min-w-0 flex-col", className)}>
      {items.map((item, index) => (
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
      ))}
    </ul>
  )
}
