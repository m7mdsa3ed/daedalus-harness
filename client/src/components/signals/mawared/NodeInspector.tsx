import * as React from "react"
import { fieldsWithoutPair } from "./agent-pair"
import { fieldsWithoutTable } from "./DecisionTable"
import { dropInapplicable, fieldApplies, useDropInapplicable } from "./field-when"
import {
  BracesIcon,
  CheckSquareIcon,
  ChevronRightIcon,
  CodeIcon,
  CopyIcon,
  DatabaseIcon,
  HashIcon,
  ListIcon,
  ListTreeIcon,
  TextIcon,
  ToggleLeftIcon,
  Trash2Icon,
  TypeIcon,
  AsteriskIcon,
  BotIcon,
  GlobeIcon,
  LayersIcon,
  SettingsIcon,
  ShieldAlertIcon,
  SlidersHorizontalIcon,
  TableIcon,
  type LucideIcon,
} from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "./ui-compat"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import { Textarea } from "@/components/ui/textarea"
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui-compat"
import { toast } from "@/lib/toast"
import { useCompletionEnv, type JsonSchema } from "./completion"
import { Field } from "./fields"
import { useNodeTypes } from "./hooks"
import { SchemaValueEditor } from "./schema-form"
import { StepGuidePanel } from "./StepGuide"
import { nodePorts } from "./node-meta"
import type { SectionInfo } from "./structure"
import { WfSelect } from "./wf-select"
import { StepIcon } from "./StepIcon"
import { fieldClass, quietButtonClass, textButtonClass } from "./styles"
import type { FieldSpec, NodeTypeInfo, PortDef, StateOp, WorkflowNode } from "./workflows-api"
import { cn } from "@/lib/utils"
import { Fold } from "@/components/ui/fold"

/** What each section holds, said under its title. */
const SECTION_HINTS: Record<string, string> = {
  Required: "Fill these in before the step can run.",
  Settings: "How the step behaves.",
  Agent: "Which agent, profile and model answer the turn.",
  Advanced: "Optional settings with sensible defaults.",
  "Keep in state": "What the step writes to the run's state when it completes.",
  "Errors & retries": "What happens when the step fails.",
}

const SECTION_ICONS: Record<string, LucideIcon> = {
  Required: AsteriskIcon,
  Settings: SlidersHorizontalIcon,
  Agent: BotIcon,
  Request: GlobeIcon,
  Advanced: SettingsIcon,
  "Keep in state": DatabaseIcon,
  "Errors & retries": ShieldAlertIcon,
}

/** The three things a failure of a step can do, after its retries (WorkflowNode.onError). */
const ON_ERROR: Array<{ value: NonNullable<WorkflowNode["onError"]>; label: string; help: string }> = [
  { value: "fail", label: "Fail the run", help: "The run stops with the error." },
  { value: "continue", label: "Follow the error port", help: "The step gets an error exit: link it to what should happen instead." },
  { value: "ignore", label: "Report it and go on", help: "The run goes on by the step's first exit as if it had completed; its output is { error, failed: true }." },
]

const FREE_OBJECT: JsonSchema = { type: "object", additionalProperties: true }
/** The state-operations field of the Set step, for a step's own writes, when the step types have none to borrow. */
const ASSIGN_FIELD: FieldSpec = { key: "ops", label: "State writes", kind: "json", editor: "stateOps" }

const isErrorPort = (p: PortDef) => p.id === "error" || p.kind === "error"

/** A titled group, always open, headed like the form designer's: icon tile, title, one line of purpose, count. */
const NO_SECTION = "__none"

function Section({ title, children, count, bare }: { title: string; children: React.ReactNode; count?: number; bare?: boolean }) {
  const hint = SECTION_HINTS[title]
  const Icon = SECTION_ICONS[title] ?? LayersIcon
  return (
    <section aria-label={title} className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-2.5 border-t border-[var(--wf-line)] px-3 pt-3.5 pb-4">
      <div className="flex min-w-0 items-start gap-2.5 px-1">
        <span className="grid size-7 shrink-0 place-items-center rounded-md bg-[var(--wf-accent-soft)]/60 text-[var(--wf-accent)]">
          <Icon aria-hidden className="size-3.5" />
        </span>
        <span className="grid min-w-0 flex-1 gap-0.5">
          <span className="text-[13px] font-semibold text-[var(--wf-ink)]">{title}</span>
          {hint ? <span className="text-[11px] leading-snug text-[var(--wf-ink-3)]">{hint}</span> : null}
        </span>
        {count ? <span className="wf-mono mt-0.5 rounded bg-[var(--wf-panel-2)] px-1.5 text-[10px] leading-4 text-[var(--wf-ink-3)]">{count}</span> : null}
      </div>
      <div className={cn("grid min-w-0 grid-cols-[minmax(0,1fr)]", bare ? "@container" : "gap-5 px-1")}>{children}</div>
    </section>
  )
}

function fieldIcon(f: FieldSpec): LucideIcon {
  if (f.editor === "jsonSchema") return ListTreeIcon
  if (f.editor === "decisionTable") return TableIcon
  if (f.source || f.kind === "select" || f.editor === "agentPair") return CheckSquareIcon
  switch (f.kind) {
    case "textarea":
      return TextIcon
    case "number":
      return HashIcon
    case "boolean":
      return ToggleLeftIcon
    case "expression":
    case "code":
      return CodeIcon
    case "json":
      return BracesIcon
    case "list":
      return ListIcon
    default:
      return TypeIcon
  }
}

function summarize(f: FieldSpec, v: unknown): { text: string; muted: boolean } {
  if (v === undefined || v === "" || v === null) return { text: "not set", muted: true }
  if (typeof v === "boolean") return { text: v ? "on" : "off", muted: false }
  if (f.kind === "select" && f.options) return { text: f.options.find((o) => o.value === v)?.label ?? String(v), muted: false }
  if (f.editor === "jsonSchema" && typeof v === "object" && !Array.isArray(v)) {
    const n = Object.keys((v as { properties?: object }).properties ?? {}).length
    return { text: `${n} field${n === 1 ? "" : "s"}`, muted: false }
  }
  if (Array.isArray(v)) return { text: `${v.length} item${v.length === 1 ? "" : "s"}`, muted: false }
  if (typeof v === "object") {
    const n = Object.keys(v).length
    return { text: `${n} key${n === 1 ? "" : "s"}`, muted: false }
  }
  const t = String(v).replace(/\s+/g, " ")
  return { text: t.length > 40 ? `${t.slice(0, 37)}...` : t, muted: false }
}

/**
 * A section's fields as the form designer draws them: one row per field (type
 * glyph, label, help line, what it holds now); a row opens its editor under it.
 */
function FieldList({ fields, node, open, onOpen, render }: { fields: FieldSpec[]; node: WorkflowNode; open: string | null; onOpen: (k: string | null) => void; render: (f: FieldSpec) => React.ReactNode }) {
  return (
    <ol className="grid min-w-0 grid-cols-[minmax(0,1fr)] overflow-hidden rounded-lg border border-[var(--wf-line)] bg-[var(--wf-panel)]">
      {fields.map((f) => {
        const on = open === f.key
        const Icon = fieldIcon(f)
        const v = node.config?.[f.key]
        const lacking = f.required && (v === undefined || v === "")
        const sum = summarize(f, v)
        return (
          <li key={f.key} className="min-w-0 border-t border-[var(--wf-line)] first:border-t-0">
            <button
              type="button"
              aria-expanded={on}
              onClick={() => onOpen(on ? null : f.key)}
              className={cn(
                "relative flex min-h-10 w-full min-w-0 items-center gap-2.5 px-2.5 py-1.5 text-left transition-colors focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--wf-accent)]",
                on ? "bg-[var(--wf-accent-soft)]/50" : "hover:bg-[var(--wf-panel-2)]/60"
              )}
            >
              {on ? <span aria-hidden className="absolute inset-y-1.5 left-0 w-0.5 rounded-full bg-[var(--wf-accent)]" /> : null}
              <Icon aria-hidden className={cn("size-3.5 shrink-0", on ? "text-[var(--wf-accent)]" : "text-[var(--wf-ink-3)]")} />
              <span className="grid min-w-0 flex-1">
                <span className="flex min-w-0 items-center gap-1">
                  <span className="min-w-0 truncate text-[12.5px] font-medium text-[var(--wf-ink)]">{f.label}</span>
                  {f.required ? <span className="shrink-0 text-[var(--wf-accent)]" aria-label="required">*</span> : null}
                </span>
                {f.help ? <span className="line-clamp-1 text-[11px] leading-snug text-[var(--wf-ink-3)]">{f.help}</span> : null}
              </span>
              <span className={cn("max-w-[42%] min-w-0 shrink-0 truncate pl-2 text-right text-[11px]", lacking ? "text-[var(--wf-bad)]" : sum.muted ? "text-[var(--wf-ink-3)]" : "wf-mono text-[var(--wf-ink-2)]")}>
                {lacking ? "required" : sum.text}
              </span>
              <ChevronRightIcon aria-hidden className={cn("size-3.5 shrink-0 text-[var(--wf-ink-3)] transition-transform", on && "rotate-90")} />
            </button>
            <Fold open={on}>{on ? <div className="min-w-0 border-t border-[var(--wf-line)] bg-[var(--wf-panel-2)]/30 p-3">{render(f)}</div> : null}</Fold>
          </li>
        )
      })}
    </ol>
  )
}

export function NodeInspector({
  node,
  info,
  nodes,
  issues,
  onChange,
  onDelete,
  onDuplicate,
  readOnly,
  sections = [],
}: {
  node: WorkflowNode
  info: NodeTypeInfo | undefined
  nodes: WorkflowNode[]
  /** The signal's sections, for the step's Section pick (structure.ts sectionsOf). Empty: no pick. */
  sections?: SectionInfo[]
  issues: string[]
  onChange: (node: WorkflowNode) => void
  onDelete: () => void
  onDuplicate: () => void
  readOnly?: boolean
}) {
  const allFields = info?.fields ?? []
  useDropInapplicable(node, allFields, onChange, readOnly)
  // The Set step's state-operations field edits a step's own writes too: same editor, same completion.
  const setOps = useNodeTypes().data?.nodeTypes.find((t) => t.type === "set")?.fields.find((f) => f.editor === "stateOps")
  const assignField = React.useMemo<FieldSpec>(() => ({ ...(setOps ?? ASSIGN_FIELD), key: "ops", label: "State writes", required: false, section: undefined, help: undefined }), [setOps])
  const assignNode = React.useMemo<WorkflowNode>(() => ({ ...node, config: { ops: node.assign } }), [node])
  const env = useCompletionEnv(node, nodes)
  const onError = node.onError ?? "fail"
  const setConfig = (key: string, value: unknown) => {
    const config = { ...node.config }
    if (value === undefined) delete config[key]
    else config[key] = value
    onChange({ ...node, config: dropInapplicable(allFields, config) })
  }
  const patchConfig = (patch: Record<string, unknown>) => {
    const config = { ...node.config }
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined) delete config[k]
      else config[k] = v
    }
    onChange({ ...node, config: dropInapplicable(allFields, config) })
  }

  const fields = fieldsWithoutTable(fieldsWithoutPair(allFields)).filter((f) => fieldApplies(f, node.config))
  const groups = new Map<string, FieldSpec[]>()
  for (const f of fields) {
    const key = f.section ?? (f.required ? "Required" : "Settings")
    groups.set(key, [...(groups.get(key) ?? []), f])
  }
  const order = ["Required", "Settings", ...[...groups.keys()].filter((k) => k !== "Required" && k !== "Settings" && k !== "Advanced"), "Advanced"]
  const ports = nodePorts(node, info)
  // One field open at a time, starting on the first required one still empty.
  const [openField, setOpenField] = React.useState<string | null>(() => fields.find((f) => f.required && (node.config?.[f.key] === undefined || node.config?.[f.key] === ""))?.key ?? null)

  return (
    <div className="grid">
      <div className="grid gap-3 px-4 pt-4 pb-4" data-cat={info?.category}>
        <div className="flex items-start gap-3">
          <span className="wf-tile size-9 shrink-0">
            <StepIcon info={info} className="size-4" strokeWidth={2.2} />
          </span>
          <div className="min-w-0 flex-1">
            <Input
              aria-label="Node name"
              className="h-auto truncate rounded-none border-0 bg-transparent px-0 py-0 text-base font-semibold shadow-none placeholder:text-[var(--wf-ink-3)] focus-visible:ring-0 md:text-base dark:bg-transparent"
              value={node.name ?? ""}
              placeholder={info?.label ?? node.type}
              disabled={readOnly}
              onChange={(e) => onChange({ ...node, name: e.target.value || undefined })}
            />
            <div className="wf-mono flex items-center gap-1.5 text-[11px] text-[var(--wf-ink-3)]">
              <span>{node.type}</span>
              <span>·</span>
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button type="button" variant="ghost" size="xs" className={cn(textButtonClass, "text-[11px]")} onClick={() => void navigator.clipboard.writeText(node.id).then(() => toast.success("Step id copied"))}>
                    {node.id}
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="bottom">Copy id (used as nodes.{node.id} in expressions)</TooltipContent>
              </Tooltip>
            </div>
          </div>
          {!readOnly ? (
            <div className="flex gap-1">
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button type="button" variant="ghost" size="icon-sm" onClick={onDuplicate} aria-label="Duplicate step" className={cn(quietButtonClass, "size-7")}>
                    <CopyIcon className="size-4" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="bottom">Duplicate step</TooltipContent>
              </Tooltip>
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button type="button" variant="ghost" size="icon-sm" onClick={onDelete} aria-label="Delete step" className={cn(quietButtonClass, "size-7 hover:text-[var(--wf-bad)]")}>
                    <Trash2Icon className="size-4" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="bottom">Delete step</TooltipContent>
              </Tooltip>
            </div>
          ) : null}
        </div>
        <Textarea
            aria-label="Description"
            rows={2}
            className="-mx-2 min-h-0 resize-none border-transparent bg-transparent px-2 py-1 text-[13px] leading-snug shadow-none placeholder:text-[var(--wf-ink-3)] hover:border-[var(--wf-field-line)] focus-visible:border-[var(--wf-focus)] focus-visible:bg-[var(--wf-field)] focus-visible:ring-0 md:text-[13px] dark:bg-transparent"
            value={node.notes ?? ""}
            placeholder="Add a description: what this step does and why. Shown on its card."
            disabled={readOnly}
            onChange={(e) => onChange({ ...node, notes: e.target.value || undefined })}
          />
        <p className="text-xs leading-relaxed text-[var(--wf-ink-3)]">{info?.description}</p>
        {info?.guide ? <StepGuidePanel guide={info.guide} onApply={readOnly ? undefined : () => onChange({ ...node, config: structuredClone(info.guide!.example.config) })} /> : null}
        {ports.length > 1 ? (
          <div className="flex flex-wrap gap-1">
            {ports.map((p) => (
              <Badge key={p.id} variant="outline" className="wf-mono rounded border-[var(--wf-line)] px-1.5 text-[10px] font-normal text-[var(--wf-ink-2)]">
                {p.id}
              </Badge>
            ))}
          </div>
        ) : null}
        {sections.length > 0 ? (
          <Label className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-3 font-normal">
            <span className="text-[13px] font-medium">Section</span>
            <WfSelect
              aria-label="Section"
              disabled={readOnly}
              value={node.section !== undefined && sections.some((s) => s.id === node.section) ? node.section : NO_SECTION}
              onChange={(v) => {
                const { section: _drop, ...rest } = node
                onChange(v === NO_SECTION ? rest : { ...rest, section: v })
              }}
              options={[
                { value: NO_SECTION, label: <span className="text-[var(--wf-ink-3)]">No section</span> },
                ...sections.map((s) => ({
                  value: s.id,
                  label: (
                    <span className="flex min-w-0 items-center gap-2">
                      <span className="wf-section-dot" style={{ "--wf-sec": s.css } as React.CSSProperties} />
                      <span className="truncate">{s.title}</span>
                    </span>
                  ),
                })),
              ]}
            />
          </Label>
        ) : null}
        {issues.length > 0 ? (
          <ul className="grid gap-1 rounded-lg border border-[color-mix(in_oklch,var(--wf-bad)_35%,transparent)] bg-[color-mix(in_oklch,var(--wf-bad)_7%,transparent)] p-2.5 text-xs text-[var(--wf-bad)]">
            {issues.map((i) => (
              <li key={i}>{i}</li>
            ))}
          </ul>
        ) : null}
      </div>

      <fieldset disabled={readOnly} className="contents">
        {order
          .filter((g) => groups.has(g))
          .map((g) => (
            <Section key={g} title={g} count={groups.get(g)!.length} bare>
              <FieldList
                fields={groups.get(g)!}
                node={node}
                open={openField}
                onOpen={setOpenField}
                render={(f) => <Field key={f.key} field={f} node={node} nodes={nodes} onChange={(v) => setConfig(f.key, v)} onPatch={patchConfig} readOnly={readOnly} />}
              />
            </Section>
          ))}

        {node.type !== "note" ? (
          <Section title="Keep in state" count={node.assign?.length || undefined}>
            <Field
              field={assignField}
              node={assignNode}
              nodes={nodes}
              readOnly={readOnly}
              onChange={(v) => {
                const ops = Array.isArray(v) ? (v as StateOp[]) : []
                onChange({ ...node, assign: ops.length ? ops : undefined })
              }}
            />
            <p className="text-xs leading-snug text-[var(--wf-ink-3)]">
              Applied when the step completes, before its link is followed; not when it fails or waits. In a value, <span className="wf-mono">last</span> and <span className="wf-mono">output</span> are this
              step's output and <span className="wf-mono">port</span> is the exit it took.
            </p>
          </Section>
        ) : null}

        <Section title="Errors & retries">
          <div className="grid gap-2">
            <span className="text-[13px] font-medium">On error</span>
            <RadioGroup
              aria-label="On error"
              className="gap-2"
              value={onError}
              disabled={readOnly}
              onValueChange={(v) => onChange({ ...node, onError: v === "fail" ? undefined : (v as WorkflowNode["onError"]), ...(v === "fail" ? { errorInfo: undefined } : {}) })}
            >
              {ON_ERROR.map((o) => (
                <Label key={o.value} className="items-start gap-2.5 font-normal leading-normal">
                  <RadioGroupItem value={o.value} className="mt-0.5" />
                  <span className="grid gap-0.5">
                    <span className="text-[13px]">{o.label}</span>
                    <span className="text-xs text-[var(--wf-ink-3)]">{o.help}</span>
                  </span>
                </Label>
              ))}
            </RadioGroup>
            {onError === "ignore" && !ports.some((p) => !isErrorPort(p)) ? <p className="text-xs text-[var(--wf-bad)]">This step has no exit to go on by: publishing will refuse it.</p> : null}
          </div>
          {onError !== "fail" ? (
            <div className="grid gap-1.5">
              <span className="text-[13px] font-medium">Report with</span>
              <p className="text-xs leading-snug text-[var(--wf-ink-3)]">
                Handed to this signal's <span className="wf-mono">step.error</span> handler (Events) as <span className="wf-mono">event.info</span>: say what a person must do. Values can read the step's
                data and <span className="wf-mono">error</span>.
              </p>
              <SchemaValueEditor
                schema={FREE_OBJECT}
                value={node.errorInfo}
                env={env}
                readOnly={readOnly}
                selfId={node.id}
                placeholder={'{ "problem": "Update the record by hand" }'}
                minLines={3}
                onChange={(v) => onChange({ ...node, errorInfo: v === undefined || v === null || (typeof v === "object" && !Array.isArray(v) && Object.keys(v).length === 0) ? undefined : v })}
              />
            </div>
          ) : null}
          <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)] gap-3">
            <Label className="grid gap-1.5 font-normal leading-normal">
              <span className="text-[13px] font-medium">Retries</span>
              <Input
                className={cn(fieldClass, "tabular-nums")}
                inputMode="numeric"
                placeholder="0"
                value={node.retry?.max ?? ""}
                onChange={(e) => {
                  const max = Number(e.target.value)
                  onChange({ ...node, retry: e.target.value === "" || Number.isNaN(max) || max === 0 ? undefined : { max, delaySeconds: node.retry?.delaySeconds ?? 60 } })
                }}
              />
            </Label>
            <Label className="grid gap-1.5 font-normal leading-normal">
              <span className="text-[13px] font-medium">Every (seconds)</span>
              <Input
                className={cn(fieldClass, "tabular-nums")}
                inputMode="numeric"
                placeholder="60"
                disabled={!node.retry}
                value={node.retry?.delaySeconds ?? ""}
                onChange={(e) => node.retry && onChange({ ...node, retry: { ...node.retry, delaySeconds: Number(e.target.value) || 60 } })}
              />
            </Label>
          </div>
          <p className="text-xs text-[var(--wf-ink-3)]">Retries suit transient failures (a CRM timeout). Writes still happen once: each visit has its own idempotency key.</p>
        </Section>


      </fieldset>
    </div>
  )
}
