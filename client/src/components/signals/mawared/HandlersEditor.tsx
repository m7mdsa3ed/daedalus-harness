import * as React from "react"
import { fieldsWithoutPair } from "./agent-pair"
import { dropInapplicable, fieldApplies, useDropInapplicable } from "./field-when"
import { ArrowDownIcon, ArrowUpIcon, ChevronRightIcon, PlusIcon, Trash2Icon, ZapIcon } from "lucide-react"
import { Button } from "./ui-compat"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "./ui-compat"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui-compat"
import { Field } from "./fields"
import { handlerSummary } from "./node-meta"
import { StepIcon } from "./StepIcon"
import { Options, Picker, type Option } from "./options"
import { useScopeEnv, completeExpression } from "./completion"
import { ExpressionInput } from "./value-editors"
import { WfSelect } from "./wf-select"
import { fieldClass, quietButtonClass } from "./styles"
import type { NodeTypeInfo, WorkflowDefinition, WorkflowEventHandler, WorkflowNode } from "./workflows-api"
import { cn } from "@/lib/utils"

/*
 * Editor for event handlers (definition.on): each handler is an event, an
 * optional condition and a list of quick steps that run beside the main flow
 * when the event reaches the run. Steps use the same field forms as the step
 * inspector; their expressions see `event` (the payload) as well.
 */

/** Allowed in a handler when the server's metadata has not loaded (types.ts HANDLER_STEP_TYPES). */

function uniqueId(base: string, taken: Set<string>): string {
  if (!taken.has(base)) return base
  let i = 2
  while (taken.has(`${base}_${i}`)) i++
  return `${base}_${i}`
}

/** Ids already used by steps and other handlers' steps: handler step ids share the node id space. */
function takenIds(def: WorkflowDefinition): Set<string> {
  return new Set([...def.nodes.map((n) => n.id), ...(def.on ?? []).flatMap((h) => [h.id, ...(h.steps ?? []).map((s) => s.id)])])
}

/** Event names this workflow can raise to its own handlers: raise steps and declared agent events. */
function localEvents(def: WorkflowDefinition): Option[] {
  const out: Option[] = []
  for (const n of def.nodes) {
    if (n.type === "raise" && typeof n.config?.event === "string" && n.config.event) out.push({ value: n.config.event, label: n.config.event, description: `raised by ${n.name ?? n.id}`, group: "This workflow" })
    if (n.type === "agent.reply" && Array.isArray(n.config?.events)) {
      for (const e of n.config.events as Array<{ name?: unknown; description?: unknown }>) {
        if (typeof e?.name === "string" && e.name) out.push({ value: `agent.${e.name}`, label: `agent.${e.name}`, description: typeof e.description === "string" ? e.description : `agent event of ${n.name ?? n.id}`, group: "Agent events" })
      }
    }
  }
  return out
}

export function HandlersEditor({
  definition,
  nodeInfo,
  onDefinition,
  readOnly,
  focusId,
}: {
  definition: WorkflowDefinition
  nodeInfo: Map<string, NodeTypeInfo>
  onDefinition: (d: WorkflowDefinition) => void
  readOnly?: boolean
  /** A handler to open and scroll to (picked on the canvas). */
  focusId?: string | null
}) {
  const handlers = definition.on ?? []
  const set = (next: WorkflowEventHandler[]) => onDefinition({ ...definition, on: next.length ? next : undefined })
  const update = (i: number, h: WorkflowEventHandler) => set(handlers.map((x, j) => (j === i ? h : x)))
  const add = () => {
    const id = uniqueId("handler", takenIds(definition))
    set([...handlers, { id, event: "", steps: [] }])
  }
  return (
    <div className="grid gap-2">
      {handlers.length === 0 ? <p className="text-xs text-[var(--wf-ink-3)]">No handlers. Add one to plan a follow-up when an agent event or a raised event arrives.</p> : null}
      {handlers.map((h, i) => (
        <HandlerItem
          // Remounts when picked on the canvas, so it opens (open starts from focused).
          key={`${h.id || i}:${focusId === h.id ? "focus" : ""}`}
          handler={h}
          definition={definition}
          nodeInfo={nodeInfo}
          readOnly={readOnly}
          focused={!!focusId && h.id === focusId}
          onChange={(next) => update(i, next)}
          onDelete={() => set(handlers.filter((_, j) => j !== i))}
        />
      ))}
      {!readOnly ? (
        <Button type="button" variant="outline" size="sm" className={cn(fieldClass, "justify-start gap-2")} onClick={add}>
          <PlusIcon className="size-3.5" /> Add handler
        </Button>
      ) : null}
    </div>
  )
}

/**
 * Steps that run when a run fails (definition.onFailure): quick step types
 * only, in order, e.g. notify a person or write the failure to the CRM. They
 * see the failed run's state, error and last output.
 */
export function OnFailureEditor({
  definition,
  nodeInfo,
  onDefinition,
  readOnly,
}: {
  definition: WorkflowDefinition
  nodeInfo: Map<string, NodeTypeInfo>
  onDefinition: (d: WorkflowDefinition) => void
  readOnly?: boolean
}) {
  const steps = React.useMemo(() => definition.onFailure ?? [], [definition.onFailure])
  const stepTypes = React.useMemo(() => [...nodeInfo.values()].filter((t) => t.handlerSafe).map((t) => t.type), [nodeInfo])
  const scopeNodes = React.useMemo(() => [...definition.nodes, ...steps], [definition.nodes, steps])
  const [adding, setAdding] = React.useState("")
  const setSteps = (next: WorkflowNode[]) => onDefinition({ ...definition, onFailure: next.length ? next : undefined })
  const move = (i: number, by: number) => {
    const next = [...steps]
    const [s] = next.splice(i, 1)
    next.splice(i + by, 0, s)
    setSteps(next)
  }
  const addStep = (type: string) => {
    const info = nodeInfo.get(type)
    const taken = new Set([...takenIds(definition), ...steps.map((s) => s.id)])
    const id = uniqueId(`failed_${type.split(".").pop()!.replace(/[^\w]/g, "_")}`, taken)
    setSteps([...steps, { id, type, name: info?.label, config: info?.guide ? structuredClone(info.guide.example.config) : {} }])
    setAdding("")
  }
  return (
    <div className="grid gap-2">
      {steps.length === 0 ? <p className="text-xs text-[var(--wf-ink-3)]">Nothing runs on failure. Failed runs still show in the Inbox.</p> : null}
      {steps.map((s, i) => (
        <HandlerStep
          key={s.id}
          step={s}
          info={nodeInfo.get(s.type)}
          nodes={scopeNodes}
          first={i === 0}
          last={i === steps.length - 1}
          readOnly={readOnly}
          onChange={(next) => setSteps(steps.map((x, j) => (j === i ? next : x)))}
          onDelete={() => setSteps(steps.filter((_, j) => j !== i))}
          onMove={(by) => move(i, by)}
        />
      ))}
      {!readOnly ? (
        <WfSelect
          aria-label="Add step on failure"
          value={adding}
          placeholder="Add step…"
          onChange={addStep}
          options={stepTypes.map((t) => ({ value: t, label: `${nodeInfo.get(t)?.label ?? t} · ${t}` }))}
        />
      ) : null}
    </div>
  )
}

function HandlerItem({
  handler,
  definition,
  nodeInfo,
  onChange,
  onDelete,
  readOnly,
  focused,
}: {
  handler: WorkflowEventHandler
  definition: WorkflowDefinition
  nodeInfo: Map<string, NodeTypeInfo>
  onChange: (h: WorkflowEventHandler) => void
  onDelete: () => void
  readOnly?: boolean
  focused?: boolean
}) {
  const [open, setOpen] = React.useState(!handler.event || !!focused)
  const ref = React.useRef<HTMLDivElement>(null)
  React.useEffect(() => {
    if (!focused) return
    ref.current?.scrollIntoView({ block: "start", behavior: "smooth" })
  }, [focused])
  // Quick step types come from the node types themselves (handlerSafe).
  const stepTypes = React.useMemo(() => [...nodeInfo.values()].filter((t) => t.handlerSafe).map((t) => t.type), [nodeInfo])
  const env = useScopeEnv({ kind: "interrupt", event: handler.event })
  const complete = React.useCallback((t: string, c: number) => completeExpression(env, t, c), [env])
  const local = React.useMemo(() => localEvents(definition), [definition])
  const steps = React.useMemo(() => handler.steps ?? [], [handler.steps])
  // Steps see the main flow's steps plus the earlier steps of this handler (nodes.<id>).
  const scopeNodes = React.useMemo(() => [...definition.nodes, ...steps], [definition.nodes, steps])
  const [adding, setAdding] = React.useState("")

  const setSteps = (next: WorkflowNode[]) => onChange({ ...handler, steps: next })
  const move = (i: number, by: number) => {
    const next = [...steps]
    const [s] = next.splice(i, 1)
    next.splice(i + by, 0, s)
    setSteps(next)
  }
  const addStep = (type: string) => {
    const info = nodeInfo.get(type)
    const id = uniqueId(type.split(".").pop()!.replace(/[^\w]/g, "_"), takenIds(definition))
    setSteps([...steps, { id, type, name: info?.label, config: info?.guide ? structuredClone(info.guide.example.config) : {} }])
    setAdding("")
  }

  return (
    <Collapsible ref={ref} open={open} onOpenChange={setOpen} className={cn("rounded-lg border border-dashed border-[var(--wf-line)]", focused && "border-solid border-[var(--wf-accent)]")} data-cat="handler">
      <div className="flex items-center gap-2 px-2.5 py-2">
        <CollapsibleTrigger className="flex min-w-0 flex-1 items-center gap-2 text-left">
          <ChevronRightIcon className={cn("size-3.5 shrink-0 text-[var(--wf-ink-3)] transition-transform", open && "rotate-90")} />
          <span className="wf-node-chip size-6 shrink-0 rounded-full">
            <ZapIcon className="size-3" strokeWidth={2.4} />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block truncate text-[13px] font-semibold">On · {handler.event || "choose an event"}</span>
            <span className="wf-mono block truncate text-[10.5px] text-[var(--wf-ink-3)]">{handlerSummary(handler)}</span>
          </span>
        </CollapsibleTrigger>
        {!readOnly ? (
          <Tooltip>
            <TooltipTrigger asChild>
              <Button type="button" variant="ghost" size="icon-sm" onClick={onDelete} aria-label="Delete handler" className={cn(quietButtonClass, "size-7 hover:text-[var(--wf-bad)]")}>
                <Trash2Icon className="size-4" />
              </Button>
            </TooltipTrigger>
            <TooltipContent side="left">Delete handler</TooltipContent>
          </Tooltip>
        ) : null}
      </div>
      <CollapsibleContent className="grid gap-4 border-t border-[var(--wf-line)] px-3 pt-3 pb-4">
        <fieldset disabled={readOnly} className="contents">
          <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)] gap-3">
            <Label className="grid gap-1.5 font-normal">
              <span className="text-[13px] font-medium">Id</span>
              <Input className={cn(fieldClass, "wf-mono text-xs")} value={handler.id} onChange={(e) => onChange({ ...handler, id: e.target.value.replace(/[^\w-]/g, "") })} />
            </Label>
            <div className="grid gap-1.5">
              <span className="text-[13px] font-medium">Event</span>
              <Options source="events" nodes={definition.nodes}>
                {({ options, loading }) => (
                  <Picker compact value={handler.event} options={[...local, ...options.map((o) => ({ ...o, group: "Platform" }))]} loading={loading} placeholder="agent.follow_up_later" onChange={(v) => onChange({ ...handler, event: v ?? "" })} />
                )}
              </Options>
            </div>
          </div>
          <div className="grid gap-1.5">
            <span className="text-[13px] font-medium">Only when</span>
            <ExpressionInput bare value={handler.when ?? ""} onChange={(v) => onChange({ ...handler, when: v ? v.replace(/^=/, "") : undefined })} complete={complete} readOnly={readOnly} placeholder="event.reason != null" />
            <span className="text-xs text-[var(--wf-ink-3)]">Optional. Sees event, state, settings, subject.</span>
          </div>

          <div className="grid gap-2">
            <span className="wf-eyebrow">Steps · run in order</span>
            {steps.length === 0 ? <p className="text-xs text-[var(--wf-ink-3)]">No steps yet.</p> : null}
            {steps.map((s, i) => (
              <HandlerStep
                key={s.id}
                step={s}
                info={nodeInfo.get(s.type)}
                nodes={scopeNodes}
                first={i === 0}
                last={i === steps.length - 1}
                readOnly={readOnly}
                onChange={(next) => setSteps(steps.map((x, j) => (j === i ? next : x)))}
                onDelete={() => setSteps(steps.filter((_, j) => j !== i))}
                onMove={(by) => move(i, by)}
              />
            ))}
            {!readOnly ? (
              <WfSelect
                aria-label="Add step"
                value={adding}
                placeholder="Add step…"
                onChange={addStep}
                options={stepTypes.map((t) => ({ value: t, label: `${nodeInfo.get(t)?.label ?? t} · ${t}` }))}
              />
            ) : null}
          </div>
        </fieldset>
      </CollapsibleContent>
    </Collapsible>
  )
}

function HandlerStep({
  step,
  info,
  nodes,
  first,
  last,
  onChange,
  onDelete,
  onMove,
  readOnly,
}: {
  step: WorkflowNode
  info: NodeTypeInfo | undefined
  nodes: WorkflowNode[]
  first: boolean
  last: boolean
  onChange: (s: WorkflowNode) => void
  onDelete: () => void
  onMove: (by: number) => void
  readOnly?: boolean
}) {
  const [open, setOpen] = React.useState(false)
  const allFields = info?.fields ?? []
  useDropInapplicable(step, allFields, onChange, readOnly)
  const setConfig = (key: string, value: unknown) => {
    const config = { ...step.config }
    if (value === undefined) delete config[key]
    else config[key] = value
    onChange({ ...step, config: dropInapplicable(allFields, config) })
  }
  const patchConfig = (patch: Record<string, unknown>) => {
    const config = { ...step.config }
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined) delete config[k]
      else config[k] = v
    }
    onChange({ ...step, config: dropInapplicable(allFields, config) })
  }
  return (
    <Collapsible open={open} onOpenChange={setOpen} className="rounded-md border border-[var(--wf-line)] bg-[var(--wf-panel-2)]" data-cat={info?.category}>
      <div className="flex items-center gap-1.5 px-2 py-1.5">
        <CollapsibleTrigger className="flex min-w-0 flex-1 items-center gap-2 text-left">
          <ChevronRightIcon className={cn("size-3 shrink-0 text-[var(--wf-ink-3)] transition-transform", open && "rotate-90")} />
          <span className="wf-tile size-6 shrink-0">
            <StepIcon info={info} className="size-3" strokeWidth={2.2} />
          </span>
          <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium">{step.name ?? info?.label ?? step.type}</span>
          <span className="wf-mono shrink-0 text-[10px] text-[var(--wf-ink-3)]">{step.id}</span>
        </CollapsibleTrigger>
        {!readOnly ? (
          <>
            <Button type="button" variant="ghost" size="icon-sm" disabled={first} onClick={() => onMove(-1)} aria-label="Move up" className={cn(quietButtonClass, "size-6")}>
              <ArrowUpIcon className="size-3.5" />
            </Button>
            <Button type="button" variant="ghost" size="icon-sm" disabled={last} onClick={() => onMove(1)} aria-label="Move down" className={cn(quietButtonClass, "size-6")}>
              <ArrowDownIcon className="size-3.5" />
            </Button>
            <Button type="button" variant="ghost" size="icon-sm" onClick={onDelete} aria-label="Delete step" className={cn(quietButtonClass, "size-6 hover:text-[var(--wf-bad)]")}>
              <Trash2Icon className="size-3.5" />
            </Button>
          </>
        ) : null}
      </div>
      <CollapsibleContent className="grid gap-4 border-t border-[var(--wf-line)] px-3 pt-3 pb-3">
        <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)] gap-3">
          <Label className="grid gap-1.5 font-normal">
            <span className="text-[13px] font-medium">Name</span>
            <Input className={fieldClass} value={step.name ?? ""} placeholder={info?.label ?? step.type} disabled={readOnly} onChange={(e) => onChange({ ...step, name: e.target.value || undefined })} />
          </Label>
          <Label className="grid gap-1.5 font-normal">
            <span className="text-[13px] font-medium">Id</span>
            <Input className={cn(fieldClass, "wf-mono text-xs")} value={step.id} disabled={readOnly} onChange={(e) => onChange({ ...step, id: e.target.value.replace(/[^\w-]/g, "") })} />
          </Label>
        </div>
        <Textarea
          aria-label="Description"
          rows={2}
          className={cn(fieldClass, "min-h-0 resize-none text-[13px]")}
          value={step.notes ?? ""}
          placeholder="What this step does and why."
          disabled={readOnly}
          onChange={(e) => onChange({ ...step, notes: e.target.value || undefined })}
        />
        {info ? null : <p className="text-xs text-[var(--wf-bad)]">Unknown step type {step.type}.</p>}
        {fieldsWithoutPair(allFields).filter((f) => fieldApplies(f, step.config)).map((f) => (
          <Field key={f.key} field={f} node={step} nodes={nodes} onChange={(v) => setConfig(f.key, v)} onPatch={patchConfig} readOnly={readOnly} />
        ))}
      </CollapsibleContent>
    </Collapsible>
  )
}
