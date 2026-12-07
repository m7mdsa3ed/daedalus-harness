import * as React from "react"
import { Link } from "react-router"
import { toast } from "@/lib/toast"
import { AlertTriangleIcon, Loader2Icon } from "lucide-react"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "./ui-compat"
import { useDeleteWorkflow } from "./hooks"
import { WorkflowApiError, type DeleteBlockers } from "./workflows-api"

function isDeleteBlockers(v: unknown): v is DeleteBlockers {
  return !!v && typeof v === "object" && "liveInstances" in v && "referencedBy" in v
}

export function DeleteWorkflowDialog({
  workflow,
  onOpenChange,
  onDeleted,
}: {
  workflow: { id: string; name: string; slug: string } | null
  onOpenChange: (open: boolean) => void
  onDeleted?: () => void
}) {
  const remove = useDeleteWorkflow()
  const [blocked, setBlocked] = React.useState<{ message: string; details: DeleteBlockers } | null>(null)

  function close() {
    setBlocked(null)
    onOpenChange(false)
  }

  function handleDelete(e: React.MouseEvent) {
    // Keep the dialog open: a 409 turns it into the "Delete anyway" step.
    e.preventDefault()
    if (!workflow) return
    remove.mutate(
      { id: workflow.id, force: blocked !== null },
      {
        onSuccess: (res) => {
          toast.success(`Deleted ${workflow.name}`, { description: res.cancelled ? `Cancelled ${res.cancelled} live run${res.cancelled === 1 ? "" : "s"}.` : undefined })
          close()
          onDeleted?.()
        },
        onError: (err) => {
          if (err instanceof WorkflowApiError && err.status === 409 && isDeleteBlockers(err.details)) {
            setBlocked({ message: err.message, details: err.details })
          }
        },
      },
    )
  }

  const d = blocked?.details
  return (
    <AlertDialog open={workflow !== null} onOpenChange={(open) => !open && close()}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{blocked ? `${workflow?.name} is still in use` : "Delete workflow?"}</AlertDialogTitle>
          <AlertDialogDescription asChild>
            <div className="grid gap-3">
              {d ? (
                <>
                  <p>{blocked.message}</p>
                  <ul className="grid gap-1.5 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-amber-900 dark:border-amber-900 dark:bg-amber-950/30 dark:text-amber-200">
                    {d.liveInstances > 0 ? (
                      <li className="flex gap-2">
                        <AlertTriangleIcon className="mt-0.5 size-4 shrink-0" />
                        <span>
                          {d.liveInstances} live run{d.liveInstances === 1 ? "" : "s"} ({d.running} running, {d.waiting} waiting)
                          {d.childInstances ? ` and ${d.childInstances} subflow run${d.childInstances === 1 ? "" : "s"} they started` : ""} will be cancelled and their resources released.
                        </span>
                      </li>
                    ) : null}
                    {d.referencedBy.map((raw) => typeof raw === "string" ? { id: undefined, slug: raw, name: raw, in: [] as string[] } : raw).map((r) => (
                      <li key={r.id ?? r.slug} className="flex gap-2">
                        <AlertTriangleIcon className="mt-0.5 size-4 shrink-0" />
                        <span>
                          <Link to={`/signals/${r.id ?? r.slug}`} className="font-medium underline underline-offset-2">
                            {r.name ?? r.slug}
                          </Link>{" "}
                          runs it from its {(r.in ?? []).join(" and ") || "definition"}. That step will fail until you change it.
                        </span>
                      </li>
                    ))}
                  </ul>
                  <p>Deleting also removes its versions, run history, calls log and notifications. This cannot be undone.</p>
                </>
              ) : (
                <p>
                  This will permanently delete the workflow "{workflow?.name}" (<span className="font-mono text-xs">{workflow?.slug}</span>) with its versions, run history and notifications. This
                  action cannot be undone.
                </p>
              )}
            </div>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={remove.isPending}>Cancel</AlertDialogCancel>
          <AlertDialogAction variant="destructive" onClick={handleDelete} disabled={remove.isPending}>
            {remove.isPending ? <Loader2Icon className="size-4 animate-spin" /> : null}
            {blocked ? "Delete anyway" : "Delete"}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
