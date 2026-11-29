/* ── The project a first message reads as belonging to ──
   Drawn in the scope row beside the project picker while a suggestion stands
   (`lib/classify-ahead.ts`, `server/src/classify/project.ts`). One action,
   no dialog: Switch re-points this draft — the same id, so what was typed and
   attached stays in the box — and x dismisses it for this draft, which counts
   as the reader's own pick so it is not asked again. It never takes focus,
   and no percentage is on its face: a reader who did not know a model was
   reading their words should not be handed a number. */
import { XIcon } from "lucide-react"
import { ProjectIcon } from "@/components/entity-icon"
import { Button } from "@/components/ui/button"
import { READING_MARK } from "@/components/composer/indicator"
import { useProjectSuggestion, setProjectSuggestion } from "@/lib/classify-ahead"
import type { Actions } from "@/lib/actions"
import type { Project, SessionMeta } from "@/lib/settings"

export function ProjectSuggestionChip({
  meta,
  actions,
  projects,
}: {
  meta: SessionMeta
  actions: Actions
  projects: Project[]
}) {
  const suggestion = useProjectSuggestion(meta.id)
  const target = suggestion && projects.find((p) => p.id === suggestion.projectId)
  if (!suggestion || !target || suggestion.fromProjectId !== meta.projectId || meta.handPicked?.includes("project")) {
    return null
  }
  const dismiss = () => {
    setProjectSuggestion(meta.id, null)
    actions.configureDraft(meta.id, { handPicked: [...(meta.handPicked ?? []), "project"] }, false)
  }
  return (
    <span
      className="flex h-6 min-w-0 shrink items-center gap-0.5 rounded-pill bg-muted/60 ps-1.5 text-xs text-muted-foreground animate-in fade-in-0 motion-reduce:animate-none"
      title={suggestion.reason}
    >
      <span className="truncate">Looks like</span>
      <Button
        variant="ghost"
        size="xs"
        className="h-5 min-w-0 gap-1 rounded-pill px-1.5 font-medium text-foreground"
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => actions.configureDraft(meta.id, { projectId: target.id }, true, { suggested: true })}
        aria-label={`Switch this thread to ${target.name}`}
      >
        <ProjectIcon project={target} className={READING_MARK} />
        <span className="max-w-32 truncate">{target.name}</span>
        <span className="text-primary">Switch</span>
      </Button>
      <Button
        variant="ghost"
        size="icon-xs"
        className="size-5 rounded-pill"
        onMouseDown={(e) => e.preventDefault()}
        onClick={dismiss}
        aria-label="Dismiss the project suggestion"
      >
        <XIcon className="size-3" />
      </Button>
    </span>
  )
}
