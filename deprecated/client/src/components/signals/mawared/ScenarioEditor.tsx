import * as React from "react"
import { format } from "date-fns"
import { BracesIcon, ChevronRightIcon, ListIcon, PlusIcon, Trash2Icon, XIcon } from "lucide-react"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import { Button, Collapsible, CollapsibleContent, CollapsibleTrigger, Tooltip, TooltipContent, TooltipTrigger } from "./ui-compat"
import { CodeEditor } from "./CodeEditor"
import { LOCAL_MINUTE, PanelSection, StartPicker } from "./panels"
import { nodePorts } from "./node-meta"
import { answerKind, eventTriggerNames, foreignKeys, replacePorts, scriptSummary, tidyScript, type AnswerKind, type ScenarioSetup, type StepScript, type StepScripts, type StepVisit } from "./scenario"
import { StepIcon } from "./StepIcon"
import { fieldClass, quietButtonClass, textButtonClass } from "./styles"
import { WfSelect } from "./wf-select"
import type { NodeTypeInfo, WorkflowDefinition, WorkflowNode } from "./workflows-api"
import { cn } from "@/lib/utils"
import { Fold } from "@/components/ui/fold"

/*
 * The two halves of a scenario the Simulate panel edits as forms: how the run
 * starts (RunSetup) and what each step is handed and gives back
 * (StepScriptsEditor). The values are JSON, so every box is a JsonField: the
 * parent only ever holds a value that parsed, and a box that does not parse
 * says so and keeps the last value that did.
 */

const eyebrow = "text-[11px] font-medium text-[var(--wf-ink-3)]"
const hintText = "text-[11px] leading-[1.45] text-[var(--wf-ink-3)]"

function toText(value: unknown): string {
  return value === undefined ? "" : JSON.stringify(value, null, 2)
}

/**
 * A JSON value edited as text. An empty box is \`undefined\`. The text is the
 * box's own after the first render: remount it (a new \`key\`) to load another
 * value, which is what loading a scenario does.
 */
export function JsonField({
  value,
  onChange,
  placeholder,
  minLines = 2,
  maxHeight = 220,
  "aria-label": ariaLabel,
}: {
  value: unknown
  onChange: (value: unknown) => void
  placeholder?: string
  minLines?: number
  maxHeight?: number
  "aria-label"?: string
}) {
  const [text, setText] = React.useState(() => toText(value))
  const [bad, setBad] = React.useState(false)
  return (
    <div className="grid min-w-0 gap-1">
      <CodeEditor
        value={text}
        invalid={bad}
        aria-label={ariaLabel}
        placeholder={placeholder}
        minLines={minLines}
        maxHeight={maxHeight}
        onChange={(next) => {
          setText(next)
          if (!next.trim()) {
            setBad(false)
            onChange(undefined)
            return
          }
          try {
            onChange(JSON.parse(next))
            setBad(false)
          } catch {
            setBad(true)
          }
        }}
      />
      {bad ? <span className="text-[11px] text-[var(--wf-bad)]">Not valid JSON yet: the last valid value is used.</span> : null}
    </div>
  )
}

function Field({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <div className="grid min-w-0 gap-1">
      <span className={eyebrow}>{label}</span>
      {children}
      {hint ? <span className={hintText}>{hint}</span> : null}
    </div>
  )
}

function Minutes({ value, onChange, label }: { value: number | undefined; onChange: (v: number | undefined) => void; label: string }) {
  return (
    <label className="flex items-center gap-1.5 text-[11px] text-[var(--wf-ink-3)]">
      {label}
      <Input
        type="number"
        min={0}
        value={value ?? ""}
        placeholder="1"
        onChange={(e) => onChange(e.target.value === "" ? undefined : Math.max(0, Number(e.target.value)))}
        className={cn(fieldClass, "h-7 w-16 px-2 text-xs tabular-nums md:text-xs")}
      />
      min
    </label>
  )
}

// ─── How the run starts ──────────────────────────────────────────────────────

/** The clock, the subject, what starts the run (an input or an event), and under "More" its starting state and what reaches it on the way. */
export function RunSetup({
  setup,
  onChange,
  definition,
  resetKey,
  children,
}: {
  setup: ScenarioSetup
  onChange: (next: ScenarioSetup) => void
  definition: WorkflowDefinition
  /** Changes when another scenario is loaded: the JSON boxes take the new values. */
  resetKey: number
  /** The input editor, drawn where the run starts with an input. */
  children: React.ReactNode
}) {
  const patch = (part: Partial<ScenarioSetup>) => onChange({ ...setup, ...part })
  const byEvent = setup.startEvent !== undefined
  const triggerEvents = eventTriggerNames(definition)
  const startLocal = setup.startAt && !Number.isNaN(Date.parse(setup.startAt)) ? format(new Date(setup.startAt), LOCAL_MINUTE) : null
  const more = Boolean(setup.state || setup.events?.length || setup.maxDays || setup.entry)
  const [moreOpen, setMoreOpen] = React.useState(more)
  React.useEffect(() => setMoreOpen((open) => open || more), [more, resetKey])

  return (
    <PanelSection title="Start" hint="When the simulated clock starts, who the run is for, and what starts it. Calling hours, cadences and timeouts are all read off this clock.">
      <Field label="Clock starts at" hint={startLocal ? `${setup.startAt} · shown in your time zone` : "Now, each time you press Run. Set a time to make a run with hours or a cadence repeatable."}>
        {startLocal ? (
          <div className="flex items-center gap-1.5">
            <StartPicker value={startLocal} onChange={(v) => patch({ startAt: new Date(v).toISOString() })} />
            <Button type="button" variant="ghost" size="xs" aria-label="Start now instead" className={quietButtonClass} onClick={() => patch({ startAt: undefined })}>
              <XIcon className="size-3.5" />
            </Button>
          </div>
        ) : (
          <Button type="button" variant="outline" size="xs" className="w-fit" onClick={() => patch({ startAt: new Date(new Date().setSeconds(0, 0)).toISOString() })}>
            Set a time
          </Button>
        )}
      </Field>

      <Field label="Subject" hint="What the run is for: subject.type and subject.id. An event sent during the run reaches it by this subject.">
        <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,2fr)] gap-1.5">
          <Input
            aria-label="Subject type"
            placeholder="test"
            value={setup.subject?.type ?? ""}
            onChange={(e) => patch({ subject: e.target.value || setup.subject?.id ? { type: e.target.value, id: setup.subject?.id ?? "" } : undefined })}
            className={cn(fieldClass, "h-8 px-2 text-xs md:text-xs")}
          />
          <Input
            aria-label="Subject id"
            placeholder="1"
            value={setup.subject?.id ?? ""}
            onChange={(e) => patch({ subject: e.target.value || setup.subject?.type ? { type: setup.subject?.type ?? "", id: e.target.value } : undefined })}
            className={cn(fieldClass, "h-8 px-2 text-xs md:text-xs")}
          />
        </div>
      </Field>

      <Field label="Started by">
        <WfSelect
          aria-label="Started by"
          value={byEvent ? "event" : "input"}
          onChange={(v) => patch({ startEvent: v === "event" ? { name: setup.startEvent?.name ?? triggerEvents[0] ?? "", payload: setup.startEvent?.payload ?? {} } : undefined })}
          options={[
            { value: "input", label: "An input (a manual start, or what a trigger would pass)" },
            { value: "event", label: "An event, through this draft's event triggers" },
          ]}
        />
      </Field>
      {byEvent ? (
        <>
          <Field label="Event name" hint={triggerEvents.length ? `This draft starts on: ${triggerEvents.join(", ")}` : "This draft has no event trigger, so no event will start a run."}>
            <Input
              aria-label="Event name"
              placeholder="lead.assigned"
              value={setup.startEvent?.name ?? ""}
              onChange={(e) => patch({ startEvent: { ...setup.startEvent, name: e.target.value } })}
              className={cn(fieldClass, "wf-mono h-8 px-2 text-xs md:text-xs")}
            />
          </Field>
          <Field label="Event payload (event.*)" hint="The trigger's own condition, subject and input are applied to it, as in production.">
            <JsonField key={`payload:${resetKey}`} aria-label="Event payload" value={setup.startEvent?.payload} onChange={(payload) => patch({ startEvent: { name: setup.startEvent?.name ?? "", ...setup.startEvent, payload } })} placeholder={'{\n  "id": 1\n}'} minLines={3} />
          </Field>
        </>
      ) : (
        <Field label="Input (input.*)">{children}</Field>
      )}

      <Collapsible className="group/more" open={moreOpen} onOpenChange={setMoreOpen}>
        <CollapsibleTrigger asChild>
          <Button type="button" variant="ghost" size="xs" className={cn(textButtonClass, "gap-1")}>
            <ChevronRightIcon className="size-3 transition-transform group-data-[open]/more:rotate-90 group-data-[state=open]/more:rotate-90" /> Starting state, events on the way, limits
          </Button>
        </CollapsibleTrigger>
        <CollapsibleContent className="mt-2 grid gap-3">
          <Field label="Starting state (state.*)" hint="What the run remembers before its first step: for a part of a larger flow tried on its own. Not used when an event starts the run.">
            <JsonField key={`state:${resetKey}`} aria-label="Starting state" value={setup.state} onChange={(state) => patch({ state: state && typeof state === "object" && !Array.isArray(state) ? (state as Record<string, unknown>) : undefined })} placeholder={'{\n  "tz": "Africa/Cairo"\n}'} minLines={3} />
          </Field>
          <Field label="Events on the way" hint='Raised at their time while the run is under way: [{ "at": "2026-12-01T13:00:00+02:00", "event": { "name": "...", "subject": { "type": "...", "id": "..." }, "payload": {} } }]'>
            <JsonField key={`events:${resetKey}`} aria-label="Events on the way" value={setup.events} onChange={(events) => patch({ events: Array.isArray(events) ? (events as ScenarioSetup["events"]) : undefined })} placeholder="[]" />
          </Field>
          <div className="grid grid-cols-2 gap-2">
            <Field label="Start at step">
              <WfSelect
                aria-label="Start at step"
                value={setup.entry ?? ""}
                onChange={(v) => patch({ entry: v || undefined })}
                placeholder="The draft's first step"
                options={[{ value: "", label: "The draft's first step" }, ...definition.nodes.filter((n) => n.type !== "note").map((n) => ({ value: n.id, label: n.name || n.id }))]}
              />
            </Field>
            <Field label="Stop after (days)">
              <Input
                type="number"
                min={1}
                max={120}
                placeholder="30"
                value={setup.maxDays ?? ""}
                onChange={(e) => patch({ maxDays: e.target.value === "" ? undefined : Math.min(120, Math.max(1, Number(e.target.value))) })}
                className={cn(fieldClass, "h-8 px-2 text-xs tabular-nums md:text-xs")}
              />
            </Field>
          </div>
        </CollapsibleContent>
      </Collapsible>
    </PanelSection>
  )
}

// ─── What each step is handed and gives back ─────────────────────────────────

const READS_PLACEHOLDER = '{\n  "state": { "attempts": 4 },\n  "last": { }\n}'

function VisitEditor({ index, visit, node, info, onChange, onRemove, resetKey }: { index: number; visit: StepVisit | null; node: WorkflowNode; info: NodeTypeInfo | undefined; onChange: (v: StepVisit | null) => void; onRemove: () => void; resetKey: number }) {
  const v = visit ?? {}
  const replaced = "port" in v || "output" in v
  const ports = replacePorts(nodePorts(node, info))
  return (
    <div className="grid gap-2 rounded-md border border-[var(--wf-line)] p-2">
      <div className="flex items-center gap-2">
        <span className="text-xs font-medium text-[var(--wf-ink)]">Visit {index + 1}</span>
        <Button type="button" variant="ghost" size="xs" aria-label={`Remove visit ${index + 1}`} className={cn(quietButtonClass, "ml-auto")} onClick={onRemove}>
          <Trash2Icon className="size-3.5" />
        </Button>
      </div>
      <Field label="Input: what it reads" hint="state is merged over the run's; last and event replace the previous step's output and the event. Leave empty to read what the run holds.">
        <JsonField key={`in:${resetKey}`} aria-label={`Visit ${index + 1} input`} value={v.input} onChange={(input) => onChange({ ...v, input: input && typeof input === "object" && !Array.isArray(input) ? (input as StepVisit["input"]) : undefined })} placeholder={READS_PLACEHOLDER} minLines={3} />
      </Field>
      <label className="flex items-start gap-2 text-xs text-[var(--wf-ink-2)]">
        <Switch
          checked={replaced}
          className="mt-0.5"
          onCheckedChange={(on) => {
            if (on) onChange({ ...v, port: v.port ?? ports[0].id, output: v.output ?? null })
            else {
              const { port: _port, output: _output, afterMinutes: _after, ...rest } = v
              onChange(rest)
            }
          }}
        />
        <span>
          <span className="font-medium text-[var(--wf-ink)]">Set its output instead of running it</span>
          <span className="block text-[var(--wf-ink-3)]">The step does not run on this visit: it leaves on the port you pick with the output you give.</span>
        </span>
      </label>
      {replaced ? (
        <div className="grid gap-2">
          <div className="grid grid-cols-[minmax(0,1fr)_auto] items-end gap-2">
            <Field label="Leaves on">
              <WfSelect aria-label={`Visit ${index + 1} port`} value={v.port ?? ports[0].id} onChange={(port) => onChange({ ...v, port })} options={ports.map((p) => ({ value: p.id, label: (p.label ?? p.id).replace(/_/g, " ") }))} />
            </Field>
            <Minutes label="takes" value={v.afterMinutes} onChange={(afterMinutes) => onChange({ ...v, afterMinutes })} />
          </div>
          <Field label="Output: what the next step sees as last">
            <JsonField key={`out:${resetKey}`} aria-label={`Visit ${index + 1} output`} value={v.output ?? undefined} onChange={(output) => onChange({ ...v, port: v.port ?? ports[0].id, output: output ?? null })} placeholder="{ }" />
          </Field>
        </div>
      ) : null}
    </div>
  )
}

function StepEditor({ node, info, script, answers, onChange, resetKey }: { node: WorkflowNode; info: NodeTypeInfo | undefined; script: StepScript; answers: AnswerKind | null; onChange: (s: StepScript) => void; resetKey: number }) {
  const results = script.results ?? []
  const visits = script.visits ?? []
  // Removing an entry shifts the ones after it, so the boxes below it take their new values.
  const [edits, setEdits] = React.useState(0)
  const key = `${resetKey}:${edits}`
  const setResults = (next: unknown[]) => onChange({ ...script, results: next })
  const setVisits = (next: Array<StepVisit | null>) => onChange({ ...script, visits: next })
  return (
    <div className="grid gap-3 pt-1 pb-2 pl-6">
      {answers ? (
        <div className="grid gap-1.5">
          <span className={eyebrow}>Output: {answers.label.toLowerCase()}</span>
          <span className={hintText}>{answers.hint}</span>
          {results.map((r, i) => (
            <div key={`${key}:${i}`} className="grid grid-cols-[1.25rem_minmax(0,1fr)_auto] items-start gap-1.5">
              <span className="wf-mono pt-1.5 text-right text-[11px] text-[var(--wf-ink-3)] tabular-nums">{i + 1}</span>
              <JsonField aria-label={`${answers.label} ${i + 1}`} value={r} onChange={(value) => setResults(results.map((x, j) => (j === i ? (value ?? null) : x)))} />
              <Button
                type="button"
                variant="ghost"
                size="xs"
                aria-label={`Remove ${answers.label.toLowerCase()} ${i + 1}`}
                className={quietButtonClass}
                onClick={() => {
                  setResults(results.filter((_, j) => j !== i))
                  setEdits((n) => n + 1)
                }}
              >
                <Trash2Icon className="size-3.5" />
              </Button>
            </div>
          ))}
          <div className="flex flex-wrap items-center gap-3">
            <Button type="button" variant="outline" size="xs" className="w-fit" onClick={() => setResults([...results, answers.example])}>
              <PlusIcon className="size-3" /> {results.length === 0 ? `Set the ${answers.label.toLowerCase()}` : answers.waits ? "Then another" : "Then a different one"}
            </Button>
            {answers.waits || answers.label === "Job result" ? <Minutes label="arrives after" value={script.afterMinutes} onChange={(afterMinutes) => onChange({ ...script, afterMinutes })} /> : null}
          </div>
          {!answers.waits ? (
            <Input
              aria-label="Fail the step with this error"
              placeholder="Or fail the step with this error"
              value={script.error ?? ""}
              onChange={(e) => onChange({ ...script, error: e.target.value || undefined })}
              className={cn(fieldClass, "h-8 px-2 text-xs md:text-xs")}
            />
          ) : null}
        </div>
      ) : null}

      <div className="grid gap-1.5">
        <span className={eyebrow}>{answers ? "Input, or a set output, per visit" : "Input and output, per visit"}</span>
        {visits.length === 0 ? <span className={hintText}>Each time the run reaches this step is a visit. Script one to set what it reads{answers ? "" : ", or the port and output it leaves with"}.</span> : null}
        {visits.map((v, i) => (
          <VisitEditor
            key={`${key}:${i}`}
            index={i}
            visit={v}
            node={node}
            info={info}
            resetKey={resetKey}
            onChange={(next) => setVisits(visits.map((x, j) => (j === i ? next : x)))}
            onRemove={() => {
              setVisits(visits.filter((_, j) => j !== i))
              setEdits((n) => n + 1)
            }}
          />
        ))}
        <Button type="button" variant="outline" size="xs" className="w-fit" onClick={() => setVisits([...visits, {}])}>
          <PlusIcon className="size-3" /> Script visit {visits.length + 1}
        </Button>
      </div>
    </div>
  )
}

/**
 * Every step of the draft with its script: collapsed to a line saying what is
 * set, open to the editors. Steps of the signals this one runs are scripted by
 * \`slug/step\` and edited as JSON under the list, as is the whole map on demand.
 */
export function StepScriptsEditor({
  definition,
  nodeInfo,
  scripts,
  onChange,
  resetKey,
  onSelectNode,
  formless,
}: {
  definition: WorkflowDefinition
  nodeInfo: Map<string, NodeTypeInfo>
  scripts: StepScripts
  onChange: (next: StepScripts) => void
  resetKey: number
  onSelectNode: (id: string) => void
  /** A server that only reads results and errors: the map is edited as JSON, as it always was. */
  formless?: boolean
}) {
  const [asJson, setAsJson] = React.useState(false)
  const [open, setOpen] = React.useState<string | null>(null)
  const [jsonKey, setJsonKey] = React.useState(0)
  const steps = definition.nodes.filter((n) => n.type !== "note")
  const others = foreignKeys(scripts, definition)
  const set = (id: string, script: StepScript) => onChange({ ...scripts, [id]: script })
  const raw = asJson || formless
  const scripted = steps.filter((n) => tidyScript(scripts[n.id])).length + others.length

  return (
    <PanelSection
      title={`Steps${scripted ? ` · ${scripted} scripted` : ""}`}
      hint={
        formless
          ? "By step id: { results: [...] } returns those in order (the last repeats); { error } fails the step."
          : "The input and output of each step in this run. A step you leave alone runs as it is and answers every outside call with dummy data."
      }
      action={
        formless ? undefined : (
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                aria-label={asJson ? "Edit as a list of steps" : "Edit as JSON"}
                className={quietButtonClass}
                onClick={() => {
                  setAsJson((v) => !v)
                  setJsonKey((n) => n + 1)
                }}
              >
                {asJson ? <ListIcon className="size-3.5" /> : <BracesIcon className="size-3.5" />}
              </Button>
            </TooltipTrigger>
            <TooltipContent>{asJson ? "Edit as a list of steps" : "Edit as JSON"}</TooltipContent>
          </Tooltip>
        )
      }
    >
      {raw ? (
        <JsonField
          key={`all:${resetKey}:${jsonKey}`}
          aria-label="Step scripts"
          value={Object.keys(scripts).length ? scripts : undefined}
          onChange={(value) => onChange(value && typeof value === "object" && !Array.isArray(value) ? (value as StepScripts) : {})}
          placeholder={'{\n  "<stepId>": { "results": [{ "ok": true }] }\n}'}
          minLines={5}
          maxHeight={420}
        />
      ) : (
        <>
          <ul className="grid gap-0.5">
            {steps.map((node) => {
              const info = nodeInfo.get(node.type)
              const answers = answerKind(node, info)
              const summary = scriptSummary(scripts[node.id], answers)
              const isOpen = open === node.id
              return (
                <li key={node.id} className="min-w-0">
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    aria-expanded={isOpen}
                    onClick={() => {
                      setOpen(isOpen ? null : node.id)
                      if (!isOpen) onSelectNode(node.id)
                    }}
                    className={cn("h-auto w-full min-w-0 justify-start gap-1.5 rounded px-1.5 py-1 text-left font-normal", isOpen ? "bg-[var(--wf-panel-2)] hover:bg-[var(--wf-panel-2)]" : quietButtonClass.replace("text-[var(--wf-ink-3)] ", ""))}
                  >
                    <ChevronRightIcon className={cn("size-3 shrink-0 text-[var(--wf-ink-3)] transition-transform", isOpen && "rotate-90")} />
                    <StepIcon info={info} className="size-3.5 shrink-0 text-[var(--wf-ink-3)]" />
                    <span className="grid min-w-0 flex-1">
                      <span className="truncate text-[var(--wf-ink)]">{node.name || info?.label || node.id}</span>
                      {summary.length ? <span className="truncate text-[11px] text-[var(--wf-accent)]">{summary.join(" · ")}</span> : null}
                    </span>
                    <span className="shrink-0 text-[11px] text-[var(--wf-ink-3)]">{answers ? answers.label.toLowerCase() : (info?.label ?? node.type)}</span>
                  </Button>
                  <Fold open={isOpen}>
                    {isOpen ? <StepEditor node={node} info={info} script={scripts[node.id] ?? {}} answers={answers} resetKey={resetKey} onChange={(s) => set(node.id, s)} /> : null}
                  </Fold>
                </li>
              )
            })}
          </ul>
          <div className="grid gap-1.5">
            <span className={eyebrow}>Steps of the signals this one runs</span>
            <span className={hintText}>
              Keyed <span className="wf-mono">slug/step</span>, in the same shape: {'{ "results": [...] }'} or {'{ "visits": [...] }'}.
            </span>
            <JsonField
              key={`others:${resetKey}`}
              aria-label="Steps of the signals this one runs"
              value={others.length ? Object.fromEntries(others.map((k) => [k, scripts[k]])) : undefined}
              onChange={(value) => {
                const own = Object.fromEntries(Object.entries(scripts).filter(([k]) => !others.includes(k)))
                onChange({ ...own, ...(value && typeof value === "object" && !Array.isArray(value) ? (value as StepScripts) : {}) })
              }}
              placeholder={'{\n  "other-signal/step": { "results": [{ "ok": true }] }\n}'}
              minLines={3}
              maxHeight={320}
            />
          </div>
        </>
      )}
    </PanelSection>
  )
}
