import { Link } from "react-router"
import { ArrowUpRightIcon, WorkflowIcon } from "lucide-react"
import { HoverCard, HoverCardContent, HoverCardTrigger } from "./ui-compat"
import { useWorkflowCatalog } from "./hooks"
import { useWorkflowEditor } from "./editor-context"
import type { EventListener, WorkflowNode } from "./workflows-api"

/*
 * What an Emit or Subflow step hands work to, on its canvas card: a chip with
 * the number of workflows reached, and a hover list linking to each. Read from
 * the catalog (saved drafts), so an event chosen by expression shows nothing.
 */

type Target = { slug: string; name: string; id?: string; how: string; self: boolean }

const KIND_LABEL: Record<EventListener["kind"], string> = { trigger: "starts", wait: "resumes", interrupt: "interrupts" }

function useTargets(node: WorkflowNode): { title: string; targets: Target[] } | null {
  const catalog = useWorkflowCatalog().data
  const { slug: current } = useWorkflowEditor()
  if (!catalog) return null
  const idOf = (slug: string) => catalog.workflows.find((w) => w.slug === slug)?.id
  if (node.type === "emit") {
    const event = node.config?.event
    if (typeof event !== "string" || !event || event.startsWith("=")) return null
    const targets = (catalog.listeners[event] ?? []).map((l) => ({
      slug: l.slug,
      name: l.name,
      id: idOf(l.slug),
      how: l.detail ? `${KIND_LABEL[l.kind]} · ${l.detail}` : KIND_LABEL[l.kind],
      self: l.slug === current,
    }))
    return { title: `Who hears ${event}`, targets }
  }
  if (node.type === "subflow") {
    const ref = node.config?.signal
    if (typeof ref !== "string" || !ref || ref.startsWith("=")) return null
    // By slug or by id: the runtime takes either (resolveSignal).
    const wf = catalog.workflows.find((w) => w.slug === ref) ?? catalog.workflows.find((w) => w.id === ref)
    const slug = wf?.slug ?? ref
    return { title: "Runs workflow", targets: [{ slug, name: wf?.name ?? ref, id: wf?.id, how: wf ? "as a subflow" : "not found", self: slug === current }] }
  }
  return null
}

export function StepLinks({ node }: { node: WorkflowNode }) {
  const found = useTargets(node)
  if (!found) return null
  const { title, targets } = found
  const none = targets.length === 0
  return (
    <HoverCard openDelay={150} closeDelay={100}>
      <HoverCardTrigger asChild>
        <span
          className="wf-step-links nodrag nopan"
          data-empty={none || undefined}
          aria-label={none ? "No workflow listens" : `${targets.length} workflow${targets.length > 1 ? "s" : ""} reached`}
        >
          <WorkflowIcon className="size-3" />
          {none ? "0" : targets.length}
        </span>
      </HoverCardTrigger>
      <HoverCardContent side="top" align="end" className="wf-scope w-72 p-2" onPointerDown={(e) => e.stopPropagation()}>
        <p className="wf-eyebrow px-1.5 pb-1.5 text-[10px]">{title}</p>
        {none ? (
          <p className="px-1.5 pb-1 text-xs text-[var(--wf-ink-2)]">No workflow triggers on, waits for or is interrupted by this event yet. It is still logged.</p>
        ) : (
          <ul className="grid gap-0.5">
            {targets.map((t, i) => {
              const body = (
                <>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-xs font-medium text-[var(--wf-ink)]">
                      {t.name}
                      {t.self ? <span className="ml-1 font-normal text-[var(--wf-ink-3)]">(this workflow)</span> : null}
                    </span>
                    <span className="wf-mono block truncate text-[10.5px] text-[var(--wf-ink-3)]">{t.how}</span>
                  </span>
                  {t.id !== undefined && !t.self ? <ArrowUpRightIcon className="size-3.5 shrink-0 text-[var(--wf-ink-3)]" /> : null}
                </>
              )
              return (
                <li key={`${t.slug}:${i}`}>
                  {t.id !== undefined && !t.self ? (
                    <Link to={`/signals/${t.id}`} className="flex items-center gap-2 rounded px-1.5 py-1 hover:bg-[var(--wf-panel-2)]">
                      {body}
                    </Link>
                  ) : (
                    <div className="flex items-center gap-2 px-1.5 py-1">{body}</div>
                  )}
                </li>
              )
            })}
          </ul>
        )}
      </HoverCardContent>
    </HoverCard>
  )
}
