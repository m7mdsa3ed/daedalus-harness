import * as React from "react"
import { toast } from "@/lib/toast"
import { Loader2Icon, RocketIcon, SparklesIcon } from "lucide-react"
import { Button } from "./ui-compat"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Textarea } from "@/components/ui/textarea"
import { Checkbox } from "@/components/ui/checkbox"
import { workflowsApi, type WorkflowDefinition } from "./workflows-api"

/** Asks for the note of the version about to be published, with an AI button that drafts it from the changes. */
export function PublishDialog({
  open,
  workflowId,
  nextVersion,
  publishing,
  draft,
  migrateByDefault = false,
  onOpenChange,
  onPublish,
}: {
  open: boolean
  workflowId: string
  nextVersion: number
  publishing: boolean
  /** The editor's current (possibly unsaved) draft, so the AI describes what will actually be published. */
  draft: WorkflowDefinition
  /** Built-in workflows move their running instances by default (they live as long as a contact). */
  migrateByDefault?: boolean
  onOpenChange: (open: boolean) => void
  onPublish: (note: string, migrate: boolean) => Promise<void>
}) {
  const [note, setNote] = React.useState("")
  const [migrate, setMigrate] = React.useState(migrateByDefault)
  const [suggesting, setSuggesting] = React.useState(false)

  async function suggest() {
    setSuggesting(true)
    try {
      const res = await workflowsApi.suggestVersionNote(workflowId, draft)
      setNote(res.note)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setSuggesting(false)
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) setNote("")
        onOpenChange(next)
      }}
    >
      <DialogContent className="wf-scope sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Publish version {nextVersion}</DialogTitle>
          <DialogDescription>Describe what changed in this version. The settings are published with it.</DialogDescription>
        </DialogHeader>
        <div className="grid gap-2">
          <Textarea
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder="What's new in this version?"
            rows={4}
            disabled={suggesting}
            autoFocus
          />
          <div>
            <Button type="button" variant="outline" size="sm" onClick={() => void suggest()} disabled={suggesting || publishing}>
              {suggesting ? <Loader2Icon className="size-3.5 animate-spin" /> : <SparklesIcon className="size-3.5" />}
              Write with AI
            </Button>
          </div>
          <label className="flex items-start gap-2 text-sm">
            <Checkbox checked={migrate} onCheckedChange={(v) => setMigrate(v === true)} disabled={publishing} className="mt-0.5" />
            <span className="grid">
              <span>Move running instances to this version</span>
              <span className="text-xs text-muted-foreground">Each moves at its next step, if the step it is on still exists. Otherwise it finishes on its current version.</span>
            </span>
          </label>
        </div>
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={() => {
              setNote("")
              onOpenChange(false)
            }} disabled={publishing}>
            Cancel
          </Button>
          <Button type="button" onClick={() => onPublish(note.trim(), migrate).then(() => setNote(""), () => undefined)} disabled={publishing || suggesting}>
            {publishing ? <Loader2Icon className="size-3.5 animate-spin" /> : <RocketIcon className="size-3.5" />}
            Publish
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
