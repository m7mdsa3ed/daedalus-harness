import * as React from "react"
import { AgentPairEditor } from "./agent-pair"
import { DecisionTableEditor } from "./DecisionTable"
import { LightbulbIcon } from "lucide-react"
import { Button } from "./ui-compat"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Switch } from "@/components/ui/switch"
import { CodeEditor } from "./CodeEditor"
import {
  completeExpression,
  completeTemplate,
  inputKeysOf,
  isExpr,
  isObj,
  jsonCompleter,
  lintValue,
  toText,
  useCompletionEnv,
  validateJsonSchema,
  type CompletionEnv,
  type CompletionItem,
  type JsonSchema,
} from "./completion"
import { Options, Picker } from "./options"
import { useDependency, useMcpTool } from "./option-hooks"
import { RefPicker, SchemaValueEditor } from "./schema-form"
import { ExpressionInput, JsonEditor, ModeToggle, Tip, Warnings } from "./value-editors"
import { CadenceEditor, SchedulePolicyEditor } from "./schedule-editors"
import { useWorkflow } from "./hooks"
import type { FieldSpec, WorkflowNode } from "./workflows-api"
import { fieldClass } from "./styles"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "./ui-compat"
import { cn } from "@/lib/utils"

export { JsonEditor }

/** Short text of an example, one line. */
function exampleText(v: unknown): string {
  const s = typeof v === "string" ? v : JSON.stringify(v)
  return s.length > 64 ? s.slice(0, 63) + "…" : s
}

/** Why / example / where it comes from, inline under the label: one scannable line each. */
function FieldGuide({ field, onUse }: { field: FieldSpec; onUse?: (v: unknown) => void }) {
  const [more, setMore] = React.useState(false)
  // The example first, then the alternatives; one chip per distinct value.
  const chips = React.useMemo(() => {
    const all = [...(field.example !== undefined ? [field.example] : []), ...(field.examples ?? [])]
    const seen = new Set<string>()
    return all.filter((v) => {
      const k = JSON.stringify(v)
      if (seen.has(k)) return false
      seen.add(k)
      return true
    })
  }, [field.example, field.examples])
  if (!field.why && !field.how && !field.hint && chips.length === 0) return null
  const longHow = !!field.how && field.how.length > 70
  return (
    <div className="grid gap-1 text-[11.5px] leading-snug text-[var(--wf-ink-3)]">
      {field.why ? <p className="text-[var(--wf-ink-2)]">{field.why}</p> : null}
      {field.hint ? (
        <p className="flex items-start gap-1.5">
          <LightbulbIcon className="mt-px size-3 shrink-0" /> <span>{field.hint}</span>
        </p>
      ) : null}
      {chips.length > 0 ? (
        <div className="flex min-w-0 flex-wrap items-center gap-1">
          <span className="shrink-0 text-[10.5px]">e.g.</span>
          {chips.slice(0, 4).map((ex, i) =>
            onUse ? (
              <Tip key={i} label="Insert this example">
                <button
                  type="button"
                  onClick={() => onUse(ex)}
                  className="wf-mono max-w-full truncate rounded-md border border-[var(--wf-line)] bg-[var(--wf-panel-2)] px-1.5 py-0.5 text-[10.5px] text-[var(--wf-ink-2)] transition-colors hover:border-[var(--wf-accent)] hover:text-[var(--wf-ink)]"
                >
                  {exampleText(ex)}
                </button>
              </Tip>
            ) : (
              <code key={i} className="wf-mono max-w-full truncate rounded-md bg-[var(--wf-panel-2)] px-1.5 py-0.5 text-[10.5px] text-[var(--wf-ink-2)]">
                {exampleText(ex)}
              </code>
            ),
          )}
        </div>
      ) : null}
      {field.how ? (
        longHow && !more ? (
          <p className="flex min-w-0 gap-1">
            <span className="truncate">From: {field.how}</span>
            <Button type="button" variant="link" size="xs" className="h-auto shrink-0 p-0 text-[11.5px] font-normal text-[var(--wf-accent)]" aria-expanded={false} onClick={() => setMore(true)}>
              More
            </Button>
          </p>
        ) : (
          <p>From: {field.how}</p>
        )
      ) : null}
    </div>
  )
}

// ─── Data-backed editors ─────────────────────────────────────────────────────

type EditorProps = { node: WorkflowNode; nodes: WorkflowNode[]; value: unknown; onChange: (v: unknown) => void; env: CompletionEnv; readOnly?: boolean; placeholder?: string }

/** A JSON Schema value is edited in the form designer (`form-builder.tsx`), not as a tree of keys. */
const JSON_SCHEMA_FIELD: JsonSchema = { "x-kind": "schema" }

/** A JSON field as a form from `schema` (free-form without one), with a JSON view and an optional note. */
function JsonField({ note, schema, sourceLabel, ...props }: EditorProps & { note?: string; schema?: JsonSchema | null; sourceLabel?: string; complete?: ReturnType<typeof jsonCompleter> }) {
  const { node, value, onChange, env, readOnly, placeholder, complete } = props
  return (
    <div className="grid gap-1">
      {note ? <p className="text-[11px] text-[var(--wf-ink-3)]">{note}</p> : null}
      <SchemaValueEditor
        schema={schema}
        value={value}
        onChange={onChange}
        env={env}
        readOnly={readOnly}
        placeholder={placeholder}
        sourceLabel={sourceLabel}
        siblings={node.config}
        selfId={node.id}
        jsonComplete={complete}
      />
    </div>
  )
}

/** tool.args: form from the MCP tool's input schema. */
function ToolArgsEditor(props: EditorProps) {
  const { node } = props
  const t = useMcpTool(node.config?.server, node.config?.tool)
  const schema = t.info?.inputSchema && isObj(t.info.inputSchema) ? (t.info.inputSchema as JsonSchema) : null
  const problem = t.serverProblem ?? t.toolProblem ?? (t.toolsError ? "Could not reach the MCP server to read the tool's schema." : undefined)
  return (
    <div className="grid gap-1.5">
      {t.info?.description ? <p className="line-clamp-3 text-[11.5px] leading-snug text-[var(--wf-ink-2)]">{t.info.description}</p> : null}
      {t.loading ? <p className="text-[11px] text-[var(--wf-ink-3)]">Loading the tool's schema…</p> : null}
      <JsonField {...props} schema={schema} sourceLabel={schema ? `From ${t.tool} input schema` : undefined} note={!schema && problem && !t.loading ? `${problem} Add the arguments by hand.` : undefined} />
    </div>
  )
}


/** subflow.input: keys the target workflow reads from input.* */
function SubflowInputEditor(props: EditorProps) {
  const { node } = props
  const target = useDependency(node.config?.signal)
  const q = useWorkflow(target.value || undefined)
  const keysKey = inputKeysOf(q.data?.workflow.draft).join(",")
  const schema = React.useMemo<JsonSchema | null>(
    () =>
      keysKey
        ? { type: "object", properties: Object.fromEntries(keysKey.split(",").map((k) => [k, { description: `read as input.${k} in ${target.value}` }])), additionalProperties: true }
        : null,
    [keysKey, target.value],
  )
  const note = schema
    ? undefined
    : !target.value
      ? `Target workflow not resolved (${target.reason}).`
      : q.isLoading
        ? undefined
        : q.isError
          ? `Could not load "${target.value}".`
          : `"${target.value}" reads no input.* keys.`
  return <JsonField {...props} schema={schema} note={note} sourceLabel={schema ? `${target.value} input reads` : undefined} />
}

/** emit.payload: keys read from nodes.<waitId>.* by wait.event steps for the same event. */
function emitPayloadSchema(node: WorkflowNode, nodes: WorkflowNode[]): JsonSchema | null {
  const ev = node.config?.event
  if (typeof ev !== "string" || !ev) return null
  const waits = nodes.filter((w) => w.type === "wait.event" && w.config?.event === ev)
  if (!waits.length) return null
  const strings: string[] = []
  const collect = (v: unknown) => {
    if (typeof v === "string") strings.push(v)
    else if (Array.isArray(v)) v.forEach(collect)
    else if (isObj(v)) Object.values(v).forEach(collect)
  }
  for (const n of nodes) collect(n.config)
  const keys = new Set<string>()
  for (const w of waits) {
    const needle = `nodes.${w.id}.`
    for (const s of strings) {
      let i = s.indexOf(needle)
      while (i >= 0) {
        const m = /^[A-Za-z_$][\w$]*/.exec(s.slice(i + needle.length))
        if (m) keys.add(m[0])
        i = s.indexOf(needle, i + 1)
      }
    }
  }
  if (!keys.size) return null
  return { type: "object", properties: Object.fromEntries([...keys].map((k) => [k, { description: `read by a wait for "${ev}"` }])), additionalProperties: true }
}

/** set.ops: completes state paths in "path", op names, and expressions in "value". */
function setOpsCompleter(env: CompletionEnv, schema: JsonSchema | undefined) {
  const values = (_path: string[], key: string | null): CompletionItem[] => {
    if (key === "path") return env.statePaths.map((p) => ({ label: p, insert: p, kind: "key", detail: "assigned by a Set state step" }))
    return []
  }
  return jsonCompleter(env, { schema, values })
}

/** The link-to-value button, sized for a field's label row. */
function RefLink({ env, onPick }: { env: CompletionEnv; onPick: (path: string) => void }) {
  return (
    <span className="[&_button]:size-5 [&_button]:border-0">
      <RefPicker env={env} onPick={onPick} />
    </span>
  )
}

// ─── Field ───────────────────────────────────────────────────────────────────

export function Field(props: { field: FieldSpec; node: WorkflowNode; nodes: WorkflowNode[]; onChange: (v: unknown) => void; onPatch?: (patch: Record<string, unknown>) => void; readOnly?: boolean }) {
  if (props.field.editor === "agentPair" && props.onPatch) return <AgentPairEditor node={props.node} onPatch={props.onPatch} readOnly={props.readOnly} />
  if (props.field.editor === "decisionTable" && props.onPatch) return <DecisionTableEditor node={props.node} nodes={props.nodes} onPatch={props.onPatch} readOnly={props.readOnly} />
  return <PlainField {...props} />
}

function PlainField({ field, node, nodes, onChange, readOnly }: { field: FieldSpec; node: WorkflowNode; nodes: WorkflowNode[]; onChange: (v: unknown) => void; readOnly?: boolean }) {
  const value = node.config?.[field.key]
  const choosable = !!field.source || field.kind === "select"
  const scalar = choosable || field.kind === "text" || field.kind === "number"
  const [exprMode, setExprMode] = React.useState(() => isExpr(value))
  const id = `f-${node.id}-${field.key}`
  const env = useCompletionEnv(node, nodes, field.key)
  const exprComplete = React.useCallback((t: string, c: number) => completeExpression(env, t, c), [env])
  const textComplete = React.useCallback((t: string, c: number) => completeTemplate(env, t, c), [env])

  const placeholder = field.example !== undefined ? toText(field.example) : field.placeholder
  const editorProps: EditorProps = { node, nodes, value, onChange, env, readOnly, placeholder }
  // Data-backed editors lint their own values.
  let selfLinted = false
  let warnings: string[] = []

  let control: React.ReactNode
  if (field.editor === "cadence" || field.editor === "schedulePolicy") {
    // A form over the setting the expression points at, with the expression itself one fold away.
    selfLinted = true
    const Form = field.editor === "cadence" ? CadenceEditor : SchedulePolicyEditor
    control = (
      <div className="grid gap-2">
        <Form value={value} onChange={onChange} readOnly={readOnly} />
        <Collapsible>
          <CollapsibleTrigger className="w-full text-start text-[11px] text-[var(--wf-ink-3)] hover:text-[var(--wf-ink-2)]">Source: <span className="wf-mono">{typeof value === "string" ? value : "inline value"}</span> · change</CollapsibleTrigger>
          <CollapsibleContent className="pt-1.5">
            <ExpressionInput id={id} value={value} onChange={onChange} complete={exprComplete} placeholder={field.placeholder ?? "settings.value"} readOnly={readOnly} />
          </CollapsibleContent>
        </Collapsible>
      </div>
    )
  } else if (field.kind === "boolean") {
    control = (
      <div className="flex h-9 items-center">
        <Switch id={id} checked={value === true} onCheckedChange={(v) => onChange(v || undefined)} disabled={readOnly} />
      </div>
    )
  } else if ((scalar && exprMode) || field.kind === "expression") {
    control = (
      <ExpressionInput
        id={id}
        value={value}
        onChange={onChange}
        complete={exprComplete}
        placeholder={typeof field.example === "string" ? String(field.example).replace(/^=/, "") : (field.placeholder ?? "state.value")}
        readOnly={readOnly}
      />
    )
  } else if (choosable) {
    control = (
      <Options source={field.source} options={field.options} dependency={field.dependsOn ? node.config?.[field.dependsOn] : undefined} nodes={nodes} selfId={node.id}>
        {({ options, loading, hint }) => (
          <Picker
            value={typeof value === "string" || typeof value === "number" ? String(value) : ""}
            options={options}
            loading={loading}
            hint={hint}
            placeholder={field.placeholder ?? (field.required ? "Required" : "Optional")}
            onChange={(v) => onChange((field.source === "chatProviders" || field.source === "classificationProviders") && v ? Number(v) : v)}
          />
        )}
      </Options>
    )
  } else if (field.kind === "number") {
    control = (
      <Input
        id={id}
        className={cn(fieldClass, "tabular-nums")}
        inputMode="decimal"
        value={value === undefined || value === null ? "" : String(value)}
        placeholder={field.example !== undefined ? String(field.example) : field.placeholder}
        disabled={readOnly}
        onChange={(e) => {
          const t = e.target.value
          if (t === "") onChange(undefined)
          else if (!Number.isNaN(Number(t))) onChange(Number(t))
        }}
      />
    )
  } else if (field.kind === "text") {
    control = (
      <CodeEditor
        id={id}
        singleLine
        language="text"
        value={typeof value === "string" ? value : toText(value)}
        onChange={(t) => onChange(t || undefined)}
        complete={textComplete}
        placeholder={typeof field.example === "string" ? field.example : field.placeholder}
        readOnly={readOnly}
      />
    )
  } else if (field.kind === "code") {
    // Source the step runs itself (script): JavaScript, so no {{ }} templates to complete or lint.
    selfLinted = true
    control = (
      <CodeEditor
        id={id}
        language="javascript"
        minLines={6}
        wrapToggle
        value={typeof value === "string" ? value : toText(value)}
        onChange={(t) => onChange(t || undefined)}
        placeholder={field.placeholder}
        readOnly={readOnly}
      />
    )
  } else if (field.kind === "textarea") {
    control = (
      <CodeEditor
        id={id}
        language="text"
        minLines={3}
        wrap
        value={typeof value === "string" ? value : toText(value)}
        onChange={(t) => onChange(t || undefined)}
        complete={textComplete}
        placeholder={typeof field.example === "string" ? field.example : field.placeholder}
        readOnly={readOnly}
      />
    )
  } else if (field.editor === "toolArgs") {
    selfLinted = true
    control = <ToolArgsEditor {...editorProps} />
  } else if (field.editor === "subflowInput") {
    selfLinted = true
    control = <SubflowInputEditor {...editorProps} />
  } else {
    // Generic JSON, with the extras a field's editor hint asks for.
    selfLinted = true
    const emitSchema = field.editor === "eventPayload" ? emitPayloadSchema(node, nodes) : null
    if (field.editor === "jsonSchema") warnings = validateJsonSchema(value)
    control = (
      <JsonField
        {...editorProps}
        schema={emitSchema ?? (field.editor === "jsonSchema" ? JSON_SCHEMA_FIELD : field.schema)}
        sourceLabel={emitSchema ? "Keys its waits read" : undefined}
        complete={field.editor === "stateOps" ? setOpsCompleter(env, field.schema) : undefined}
      />
    )
  }
  if (!selfLinted && field.kind !== "boolean") warnings = [...warnings, ...lintValue(env, value)]

  return (
    <div className="grid gap-1.5">
      <div className="grid gap-0.5">
        <div className="flex items-center gap-2">
          <Label htmlFor={id} className="block text-[13px] leading-normal">
            {field.label}
            {field.required ? <span className="text-[var(--wf-accent)]"> *</span> : null}
          </Label>
          {(scalar || field.kind === "expression" || field.kind === "text" || field.kind === "textarea") && !readOnly ? (
            <span className="ml-auto flex items-center gap-1">
              <RefLink
                env={env}
                onPick={(path) => {
                  if (field.kind === "text" || field.kind === "textarea") onChange(`${typeof value === "string" ? value : ""}{{ ${path} }}`)
                  else {
                    setExprMode(true)
                    onChange(`=${path}`)
                  }
                }}
              />
              {scalar ? (
              <ModeToggle
                expr={exprMode}
                onToggle={() => {
                  setExprMode((m) => !m)
                  onChange(undefined)
                }}
              />
              ) : null}
            </span>
          ) : null}
        </div>
        <FieldGuide field={field} onUse={readOnly ? undefined : onChange} />
      </div>
      {control}
      <Warnings items={warnings} />
      {field.help ? <p className="text-xs leading-snug text-[var(--wf-ink-3)]">{field.help}</p> : null}
    </div>
  )
}
