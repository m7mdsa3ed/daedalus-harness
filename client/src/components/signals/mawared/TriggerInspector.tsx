import * as React from "react"
import { CopyIcon, PlayIcon, Trash2Icon } from "lucide-react"
import { Input } from "@/components/ui/input"
import { toast } from "@/lib/toast"
import { Textarea } from "@/components/ui/textarea"
import { Button } from "./ui-compat"
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui-compat"
import { useScopeEnv, type ExprScope } from "./completion"
import { FALLBACK_ICON, TRIGGER_ICON, TRIGGER_KINDS, fmtTime, triggerKindLabel, triggerTarget } from "./node-meta"
import { CodeEditor } from "./CodeEditor"
import { StepGuidePanel } from "./StepGuide"
import { SchemaValueEditor } from "./schema-form"
import { quietButtonClass } from "./styles"
import { workflowsApi, type WorkflowDefinition, type WorkflowDetail, type WorkflowTrigger } from "./workflows-api"
import { useWorkflowsMeta } from "./meta"
import { cn } from "@/lib/utils"

/** What a trigger's expressions can read: the event, the polled item, or only settings. */
function triggerScope(t: unknown): ExprScope {
  const v = t && typeof t === "object" ? (t as Record<string, unknown>) : {}
  if (v.type === "event") return { kind: "event", event: v.event }
  if (v.type === "poll") return { kind: "poll" }
  if (v.type === "webhook") return { kind: "webhook" }
  return { kind: "schedule" }
}

/**
 * The side sheet of a selected trigger card: its kind and fields (the server's
 * trigger schema), the step it starts at, and for schedules and polls the last
 * run with a Run now button. The card's position and routed link stay out of the form.
 */
export function TriggerInspector({
  trigger,
  data,
  definition,
  issues,
  onChange,
  onDelete,
  onDuplicate,
}: {
  trigger: WorkflowTrigger
  data: WorkflowDetail
  definition: WorkflowDefinition
  issues: string[]
  onChange: (next: WorkflowTrigger) => void
  onDelete: () => void
  onDuplicate: () => void
}) {
  const schema = useWorkflowsMeta().data?.schemas?.triggers.items
  const env = useScopeEnv(triggerScope(trigger))
  const Icon = TRIGGER_ICON[trigger.type] ?? FALLBACK_ICON
  // Editor-only layout stays out of the form and is carried over on every edit.
  const { position, route, ...raw } = trigger
  // A poll saved before HTTP sources has no source.kind: it is an MCP source, and the kind picker needs to say so.
  const src = raw.source as Record<string, unknown> | undefined
  const fields = trigger.type === "poll" && src && typeof src === "object" && src.kind === undefined ? { ...raw, source: { kind: "mcp", ...src } } : raw
  const target = triggerTarget(definition, trigger)
  const targetNode = target ? definition.nodes.find((n) => n.id === target.target) : undefined
  const wf = data.workflow
  const state = data.triggerState.find((s) => s.triggerId === trigger.id)
  const recurring = trigger.type === "schedule" || trigger.type === "poll"
  const manual = trigger.type === "manual" ? trigger : null
  const guide = TRIGGER_KINDS.find((k) => k.type === trigger.type)?.guide

  return (
    <div className="grid">
      <div className="grid gap-3 px-4 pt-4 pb-4" data-cat="trigger">
        <div className="flex items-start gap-3">
          <span className="wf-tile size-9 shrink-0 rounded-full">
            <Icon className="size-4" strokeWidth={2.2} />
          </span>
          <div className="min-w-0 flex-1">
            <p className="truncate text-base font-semibold">{triggerKindLabel(trigger)} trigger</p>
            <p className="wf-mono truncate text-[11px] text-[var(--wf-ink-3)]">{trigger.id}</p>
          </div>
          <div className="flex gap-1">
            <Tooltip>
              <TooltipTrigger asChild>
                <Button type="button" variant="ghost" size="icon-sm" onClick={onDuplicate} aria-label="Duplicate trigger" className={cn(quietButtonClass, "size-7")}>
                  <CopyIcon className="size-4" />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="bottom">Duplicate trigger</TooltipContent>
            </Tooltip>
            <Tooltip>
              <TooltipTrigger asChild>
                <Button type="button" variant="ghost" size="icon-sm" onClick={onDelete} aria-label="Delete trigger" className={cn(quietButtonClass, "size-7 hover:text-[var(--wf-bad)]")}>
                  <Trash2Icon className="size-4" />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="bottom">Delete trigger</TooltipContent>
            </Tooltip>
          </div>
        </div>
        <Textarea
          aria-label="Description"
          rows={2}
          className="-mx-2 min-h-0 resize-none border-transparent bg-transparent px-2 py-1 text-[13px] leading-snug shadow-none placeholder:text-[var(--wf-ink-3)] hover:border-[var(--wf-field-line)] focus-visible:border-[var(--wf-focus)] focus-visible:bg-[var(--wf-field)] focus-visible:ring-0 md:text-[13px] dark:bg-transparent"
          value={typeof trigger.notes === "string" ? trigger.notes : ""}
          placeholder={`Add a description: what starts this run and why. Shown on its card (empty: "${TRIGGER_KINDS.find((k) => k.type === trigger.type)?.description ?? ""}").`}
          onChange={(e) => {
            const { notes: _n, ...rest } = trigger
            onChange(e.target.value ? { ...rest, notes: e.target.value } : rest)
          }}
        />
        <p className="text-xs leading-relaxed text-[var(--wf-ink-3)]">
          {target ? (
            <>
              Starts runs at <b className="font-medium text-[var(--wf-ink-2)]">{targetNode?.name || target.target}</b>
              {target.explicit ? "." : ", the step nothing links into. Drag from the card to a step to pick another."}
            </>
          ) : trigger.entry ? (
            <>
              Starts at <span className="wf-mono">{trigger.entry}</span>, which is not in this workflow.
            </>
          ) : (
            "Not linked to a step yet: drag from the card's handle to the step runs start at."
          )}
        </p>
        {guide ? (
          <StepGuidePanel
            guide={guide}
            // Keep the trigger's id, kind, entry step and canvas layout; replace only its settings.
            onApply={() => onChange({ id: trigger.id, type: trigger.type, ...(trigger.entry ? { entry: trigger.entry } : {}), ...structuredClone(guide.example.config), ...(position ? { position } : {}), ...(route ? { route } : {}) })}
          />
        ) : null}
        {issues.length > 0 ? (
          <ul className="grid gap-1 rounded-lg border border-[color-mix(in_oklch,var(--wf-bad)_35%,transparent)] bg-[color-mix(in_oklch,var(--wf-bad)_7%,transparent)] p-2.5 text-xs text-[var(--wf-bad)]">
            {issues.map((i) => (
              <li key={i}>{i}</li>
            ))}
          </ul>
        ) : null}
        {manual ? (
          <div className="grid gap-2 rounded-md border border-[var(--wf-line)] px-3 py-2 text-[13px]">
            <span className="text-xs text-[var(--wf-ink-3)]">
              {manual.inputSchema
                ? "Start a run by hand with the values its Input schema asks for."
                : "Start a run by hand. Give it a subject to run for; anything goes."}
            </span>
            <ManualStart workflowId={wf.id} trigger={manual} disabled={!wf.activeVersionId} />
          </div>
        ) : null}
        {recurring ? (
          <div className="flex items-center gap-2 rounded-md border border-[var(--wf-line)] px-3 py-2 text-[13px]">
            <span className="text-xs text-[var(--wf-ink-3)]">Last run {fmtTime(state?.lastRunAt)}</span>
            {state?.lastError ? (
              <Tooltip>
                <TooltipTrigger asChild>
                  <span className="min-w-0 truncate text-xs text-[var(--wf-bad)]">{state.lastError}</span>
                </TooltipTrigger>
                <TooltipContent className="max-w-80 break-words">{state.lastError}</TooltipContent>
              </Tooltip>
            ) : null}
            <Tooltip>
              <TooltipTrigger asChild>
                <span className="ml-auto inline-flex" tabIndex={wf.activeVersionId ? undefined : 0}>
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    className="h-7 px-2"
                    disabled={!wf.activeVersionId}
                    onClick={() =>
                      void workflowsApi
                        .runTrigger(wf.id, trigger.id)
                        .then((r) => toast.success(`Started ${r.started}, signalled ${r.signalled}`))
                        .catch((err: Error) => toast.error(err.message))
                    }
                  >
                    <PlayIcon className="size-3" /> Run now
                  </Button>
                </span>
              </TooltipTrigger>
              <TooltipContent>{wf.activeVersionId ? "Run the published trigger now" : "Publish first"}</TooltipContent>
            </Tooltip>
          </div>
        ) : null}
      </div>
      <div className="border-t border-[var(--wf-line)] px-4 py-4">
        <SchemaValueEditor
          schema={schema}
          noWholeExpr
          value={fields}
          env={env}
          minLines={8}
          onChange={(v) => {
            if (!v || typeof v !== "object" || Array.isArray(v)) return
            const next = v as WorkflowTrigger
            // A different entry step makes the routed link stale.
            const keepRoute = route && next.entry === trigger.entry
            onChange({ ...next, ...(position ? { position } : {}), ...(keepRoute ? { route } : {}) })
          }}
        />
      </div>
    </div>
  )
}

/**
 * Start a run by hand (`POST /api/signals/:id/start`), which is what a `manual`
 * trigger exists for. The engine has always taken a subject and an input; the
 * builder offered no way to give it one, so a signal with a manual trigger
 * could only be started by curl.
 *
 * The fields are the trigger's own `inputSchema` when it declares one — the
 * server checks that schema on start, so inventing a form that contradicts it
 * would only produce a 422. Without one, a subject and free-form JSON are
 * enough, which is also the whole surface the route takes.
 */
function ManualStart({ workflowId, trigger, disabled }: { workflowId: string; trigger: WorkflowTrigger; disabled?: boolean }) {
  const [subject, setSubject] = React.useState("manual")
  const [input, setInput] = React.useState("{}")
  const [busy, setBusy] = React.useState(false)
  const schema = trigger.inputSchema as { properties?: Record<string, unknown> } | undefined
  const fields = React.useMemo(() => Object.keys(schema?.properties ?? {}), [schema])
  // One field per declared property, shown as a key of the input object.
  const [values, setValues] = React.useState<Record<string, string>>({})

  const start = async () => {
    setBusy(true)
    try {
      let payload: unknown
      if (fields.length > 0) {
        payload = Object.fromEntries(fields.filter((k) => values[k] !== undefined && values[k] !== "").map((k) => [k, values[k]]))
      } else {
        payload = input.trim() ? JSON.parse(input) : {}
      }
      const { instance } = await workflowsApi.start(workflowId, { subject: { type: "manual", id: subject.trim() || "manual" }, input: payload })
      toast.success(`Started a run for ${subject || "manual"}`)
      void instance
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="grid gap-2">
      <label className="grid gap-1">
        <span className="text-[11px] text-[var(--wf-ink-3)]">Subject</span>
        <Input value={subject} onChange={(e) => setSubject(e.target.value)} placeholder="manual" className="h-8" />
      </label>
      {fields.length > 0 ? (
        fields.map((key) => (
          <label key={key} className="grid gap-1">
            <span className="wf-mono text-[11px] text-[var(--wf-ink-3)]">{key}</span>
            <Input value={values[key] ?? ""} onChange={(e) => setValues((v) => ({ ...v, [key]: e.target.value }))} className="h-8" />
          </label>
        ))
      ) : (
        <label className="grid gap-1">
          <span className="text-[11px] text-[var(--wf-ink-3)]">Input (JSON, optional)</span>
          <CodeEditor value={input} onChange={setInput} minLines={3} />
        </label>
      )}
      <Button type="button" size="xs" className="h-7 self-start px-2" disabled={disabled || busy} onClick={() => void start()}>
        <PlayIcon className="size-3" /> Start now
      </Button>
      {disabled ? <span className="text-[11px] text-[var(--wf-ink-3)]">Publish the signal first.</span> : null}
    </div>
  )
}
