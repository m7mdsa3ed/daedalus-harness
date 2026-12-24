import * as React from "react"
import {
  ArrowDownIcon,
  ArrowUpIcon,
  BanIcon,
  BracesIcon,
  CheckSquareIcon,
  CodeIcon,
  HashIcon,
  ListTreeIcon,
  ShapesIcon,
  SlidersHorizontalIcon,
  ToggleLeftIcon,
  TypeIcon,
  CalendarClockIcon,
  CalendarRangeIcon,
  ChevronRightIcon,
  CircleDotIcon,
  ClockIcon,
  CopyIcon,
  DatabaseIcon,
  FileIcon,
  GitBranchIcon,
  GlobeIcon,
  KeyRoundIcon,
  LightbulbIcon,
  Link2Icon,
  ListIcon,
  ListOrderedIcon,
  MessageSquareIcon,
  MousePointerClickIcon,
  PlugIcon,
  PlusIcon,
  RadioTowerIcon,
  RefreshCwIcon,
  RotateCcwIcon,
  SparklesIcon,
  TimerIcon,
  WebhookIcon,
  WorkflowIcon,
  XIcon,
  type LucideIcon,
} from "lucide-react"
import { Panel, PanelContent, PanelGroup, PanelItem, PanelLabel, PanelTrigger, panelFilter } from "@/components/ui/panel"
import { Button } from "./ui-compat"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "./ui-compat"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import { ToggleGroup, ToggleGroupItem } from "./ui-compat"
import { CodeEditor } from "./CodeEditor"
import { FormBuilder, formBuilderCovers } from "./form-builder"
import { useWorkflowsMeta } from "./meta"
import {
  completeExpression,
  completeTemplate,
  isObj,
  jsonCompleter,
  lintExpression,
  lintValue,
  referencePaths,
  schemaType,
  toText,
  useScopeEnv,
  type Completer,
  type CompletionEnv,
  type ExprScope,
  type JsonSchema,
} from "./completion"
import { Options, Picker } from "./options"
import { useMcpTool } from "./option-hooks"
import { ExpressionInput, JsonEditor, ModeToggle, Tip, Warnings } from "./value-editors"
import { fieldClass } from "./styles"
import { WfSelect } from "./wf-select"
import { cn } from "@/lib/utils"
import { Fold } from "@/components/ui/fold"

/**
 * JSON values edited as forms built from a JSON schema (with the builder hints
 * of ai-agent-server/src/workflows/schemas.ts), with a raw JSON view of the
 * same value. Values the schema does not describe get a free-form editor where
 * each value picks its kind (text, number, list, object, expression). Every
 * value that may be computed can link to another one: the link button lists
 * earlier steps' outputs, input, state and settings and inserts the reference.
 */

const inputClass = cn(fieldClass, "h-8 px-2.5 disabled:opacity-60")
/** Compact select trigger; SelectTrigger sizes by data-size, so the height override needs the same variant. */
const smallSelect = "h-8 px-2 text-xs data-[size=sm]:h-8 md:text-xs"
/** Overrides for Button variants (outline icon-sm, ghost xs, outline xs) in workflow colors. */
const iconButton =
  "size-8 rounded-md border-[var(--wf-line)] bg-transparent text-[var(--wf-ink-3)] shadow-none hover:border-[var(--wf-line-strong)] hover:bg-transparent hover:text-[var(--wf-ink)] disabled:opacity-40 dark:border-[var(--wf-line)] dark:bg-transparent dark:hover:bg-transparent"
const smallButton = "h-auto gap-1 rounded px-1.5 py-0.5 text-[11px] font-normal text-[var(--wf-ink-3)] hover:bg-[var(--wf-panel-2)] hover:text-[var(--wf-ink)] disabled:opacity-40 dark:hover:bg-[var(--wf-panel-2)]"
const addButton =
  "h-8 gap-1 border-dashed border-[var(--wf-line-strong)] bg-transparent px-2.5 text-xs font-normal text-[var(--wf-ink-2)] shadow-none hover:border-[var(--wf-accent)] hover:bg-transparent hover:text-[var(--wf-accent)] dark:border-[var(--wf-line-strong)] dark:bg-transparent dark:hover:bg-transparent"

export type FormCtx = { env: CompletionEnv; readOnly?: boolean; /** Step being edited, left out of step pickers. */ selfId?: string }

type EditorProps = {
  schema?: JsonSchema
  value: unknown
  onChange: (v: unknown) => void
  ctx: FormCtx
  /** No expressions: the engine reads this value as is. */
  fixed?: boolean
  /** The object this value sits in: x-dependsOn and toolArgs read their sibling keys. */
  siblings?: Record<string, unknown>
  /** Top-level lists only: the expression scope of each item (triggers see event, polls see item...). */
  itemScope?: (item: unknown) => ExprScope
  /** This value itself is never one expression (its parts may be). */
  noWholeExpr?: boolean
  /** Drawn without its own frame (top level, list items). */
  bare?: boolean
  placeholder?: string
}

const isFormula = (v: unknown): v is string => typeof v === "string" && v.startsWith("=")

// ─── Schema helpers ──────────────────────────────────────────────────────────

function constsOf(s: JsonSchema): Array<[string, unknown]> {
  return Object.entries(s.properties ?? {})
    .filter(([, p]) => p.const !== undefined)
    .map(([k, p]) => [k, p.const])
}

/** Which `oneOf` variant a value is, by its const keys (e.g. type: "event"). */
function variantOf(variants: JsonSchema[], value: unknown): number {
  if (!isObj(value)) return -1
  return variants.findIndex((v) => {
    const c = constsOf(v)
    return c.length > 0 && c.every(([k, x]) => value[k] === x)
  })
}

/** A starting value: consts, defaults, and every required key. */
function initialValue(s: JsonSchema | undefined): unknown {
  if (!s) return undefined
  if (s.const !== undefined) return s.const
  if (s.default !== undefined) return s.default
  if (s["x-kind"] === "schema") return { type: "object", properties: {} }
  if (s["x-kind"] === "toolArgs") return {}
  if (s.oneOf?.length) return initialValue(s.oneOf[0])
  if (s.enum?.length) return s.enum[0]
  switch (schemaType(s)) {
    case "object": {
      const out: Record<string, unknown> = {}
      for (const k of s.required ?? []) out[k] = initialValue(s.properties?.[k]) ?? ""
      for (const [k, x] of constsOf(s)) out[k] = x
      return out
    }
    case "array":
      return []
    case "boolean":
      return false
    case "number":
    case "integer":
      return 0
    default:
      return ""
  }
}

/** Values drawn as a framed group rather than one input. */
function isComposite(s: JsonSchema | undefined): boolean {
  if (!s) return false
  if (s["x-kind"] === "schema" || s["x-kind"] === "toolArgs" || s.oneOf?.length) return true
  const t = schemaType(s)
  return t === "object" || t === "array"
}

/** A default as a short label: strings bare, everything else as JSON. */
function defaultLabel(v: unknown): string {
  return typeof v === "string" ? v : JSON.stringify(v)
}

function typeLabel(s: JsonSchema): string {
  if (s["x-kind"] === "expression") return "expression"
  if (s["x-kind"] === "schema") return "schema"
  if (s["x-kind"] === "toolArgs") return "arguments"
  if (s["x-kind"] === "template" || s["x-kind"] === "textarea") return "text"
  if (s.oneOf) return "one of"
  if (s.enum) return "choice"
  const t = schemaType(s)
  return t === "array" ? "list" : t === "boolean" ? "yes/no" : t || "any"
}

/** A value the schema itself suggests: its first example, else its default, else a filled-in skeleton. */
function exampleOf(s: JsonSchema | undefined, depth = 0): unknown {
  if (!s || depth > 6) return undefined
  if (s.examples?.length) return s.examples[0]
  if (s.default !== undefined) return s.default
  if (s.const !== undefined) return s.const
  if (s.enum?.length) return s.enum[0]
  if (s.oneOf?.length) return exampleOf(s.oneOf[0], depth + 1)
  if (s["x-kind"] === "expression") return "nodes.step.field"
  if (s["x-kind"] === "template") return "Hello {{ input.name }}"
  switch (schemaType(s)) {
    case "object": {
      const out: Record<string, unknown> = {}
      for (const [k, p] of Object.entries(s.properties ?? {})) out[k] = exampleOf(p, depth + 1)
      return out
    }
    case "array": {
      const item = exampleOf(s.items, depth + 1)
      return item === undefined ? [] : [item]
    }
    case "boolean":
      return true
    case "number":
    case "integer":
      return s.default ?? 1
    default:
      return s.title ? `<${s.title.toLowerCase()}>` : "text"
  }
}

const short = (v: unknown) => {
  const t = typeof v === "string" ? v : JSON.stringify(v)
  return t.length > 40 ? `${t.slice(0, 37)}...` : t
}

/** The guidance under a field: description, the how-to hint, and its examples as chips that fill it. */
function FieldGuide({ schema, onPick, readOnly }: { schema: JsonSchema; onPick?: (v: unknown) => void; readOnly?: boolean }) {
  const examples = schema.examples ?? []
  if (!schema.description && !schema["x-hint"] && examples.length === 0) return null
  return (
    <div className="grid gap-1">
      {schema.description ? <p className="text-[11.5px] leading-snug text-[var(--wf-ink-3)] [overflow-wrap:anywhere]">{schema.description}</p> : null}
      {schema["x-hint"] ? (
        <p className="flex items-start gap-1.5 text-[11px] leading-snug text-[var(--wf-ink-3)]">
          <LightbulbIcon className="mt-px size-3 shrink-0" /> {schema["x-hint"]}
        </p>
      ) : null}
      {examples.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1">
          <span className="text-[10.5px] text-[var(--wf-ink-3)]">e.g.</span>
          {examples.slice(0, 4).map((ex, i) => (
            <button
              key={i}
              type="button"
              disabled={readOnly || !onPick}
              title={readOnly ? undefined : "Use this example"}
              onClick={() => onPick?.(ex)}
              className="wf-mono max-w-full truncate rounded-md border border-[var(--wf-line)] bg-[var(--wf-panel-2)] px-1.5 py-0.5 text-[10.5px] text-[var(--wf-ink-2)] transition-colors enabled:hover:border-[var(--wf-accent)] enabled:hover:text-[var(--wf-ink)]"
            >
              {short(ex)}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  )
}

/** The JSON view's reference: every top-level field with its type and meaning, and a whole example to start from. */
function JsonGuide({ schema, onUse, readOnly }: { schema: JsonSchema; onUse: (v: unknown) => void; readOnly?: boolean }) {
  const props = Object.entries(schema.properties ?? {})
  const required = new Set(schema.required ?? [])
  const example = React.useMemo(() => exampleOf(schema), [schema])
  const text = React.useMemo(() => JSON.stringify(example, null, 2), [example])
  return (
    <Collapsible className="rounded-lg border border-[var(--wf-line)] bg-[var(--wf-panel-2)]/50">
      <CollapsibleTrigger asChild>
        <button type="button" className="group flex w-full items-center gap-1.5 px-2.5 py-1.5 text-[11px] font-medium text-[var(--wf-ink-2)] hover:text-[var(--wf-ink)]">
          <ChevronRightIcon className="size-3 transition-transform group-data-[panel-open]:rotate-90 group-data-[state=open]:rotate-90" />
          Fields and example
          {props.length ? <span className="ml-auto font-normal text-[var(--wf-ink-3)]">{props.length} fields</span> : null}
        </button>
      </CollapsibleTrigger>
      <CollapsibleContent>
        <div className="grid gap-2 border-t border-[var(--wf-line)] p-2.5">
          {schema.description ? <p className="text-[11.5px] leading-snug text-[var(--wf-ink-2)]">{schema.description}</p> : null}
          {props.length > 0 ? (
            <dl className="grid gap-1.5">
              {props.map(([name, p]) => (
                <div key={name} className="grid gap-0.5">
                  <dt className="flex items-baseline gap-1.5">
                    <span className="wf-mono text-[11px] font-medium text-[var(--wf-code-key)]">{name}</span>
                    {p.title ? <span className="text-[11px] text-[var(--wf-ink-2)]">{p.title}</span> : null}
                    {required.has(name) ? <span className="text-[10px] text-[var(--wf-accent)]">required</span> : null}
                    <span className="wf-mono text-[10px] text-[var(--wf-ink-3)]">{typeLabel(p)}</span>
                    {p.default !== undefined ? <span className="wf-mono text-[10px] text-[var(--wf-ink-3)]">= {defaultLabel(p.default)}</span> : null}
                  </dt>
                  {p.description || p["x-hint"] ? <dd className="text-[11px] leading-snug text-[var(--wf-ink-3)]">{p.description ?? p["x-hint"]}</dd> : null}
                </div>
              ))}
            </dl>
          ) : null}
          {example !== undefined ? (
            <div className="grid gap-1">
              <div className="flex items-center gap-1">
                <span className="text-[10.5px] font-medium text-[var(--wf-ink-3)]">Example</span>
                <button type="button" className="ml-auto inline-flex items-center gap-1 rounded px-1 py-0.5 text-[10.5px] text-[var(--wf-ink-3)] hover:bg-[var(--wf-panel-2)] hover:text-[var(--wf-ink)]" onClick={() => void navigator.clipboard?.writeText(text)}>
                  <CopyIcon className="size-3" /> Copy
                </button>
                {!readOnly ? (
                  <button type="button" className="inline-flex items-center gap-1 rounded px-1 py-0.5 text-[10.5px] text-[var(--wf-accent)] hover:bg-[var(--wf-accent-soft)]" onClick={() => onUse(example)}>
                    Use example
                  </button>
                ) : null}
              </div>
              <pre className="wf-mono max-h-48 overflow-auto rounded-md bg-[var(--wf-field-code)] p-2 text-[10.5px] leading-relaxed text-[var(--wf-ink-2)]">{text}</pre>
            </div>
          ) : null}
        </div>
      </CollapsibleContent>
    </Collapsible>
  )
}

function itemTitle(item: unknown, schema: JsonSchema | undefined, index: number): string {
  const variant = schema?.oneOf ? schema.oneOf[variantOf(schema.oneOf, item)] : schema
  const kind = variant?.title ?? schema?.title ?? "Item"
  if (isObj(item)) {
    for (const k of ["name", "id", "port", "path", "key"]) {
      const v = item[k]
      if (typeof v === "string" && v) return `${kind} · ${v}`
    }
  }
  if (typeof item === "string" || typeof item === "number") return String(item)
  return `${kind} ${index + 1}`
}

/** A new list entry; an empty `id` gets a unique one (event1, poll2...). */
function newItem(schema: JsonSchema | undefined, existing: unknown[]): unknown {
  const v = initialValue(schema)
  if (isObj(v) && v.id === "") {
    const base = typeof v.type === "string" ? v.type : "item"
    const ids = new Set(existing.map((e) => (isObj(e) ? e.id : null)))
    let n = 1
    while (ids.has(`${base}${n}`)) n++
    v.id = `${base}${n}`
  }
  return v
}

// ─── Linking values ──────────────────────────────────────────────────────────

/** Lists every value an expression here can read; picking one inserts its path. */
export function RefPicker({ env, onPick, label = "Link to a value: an earlier step's output, input, state or settings" }: { env: CompletionEnv; onPick: (path: string) => void; label?: string }) {
  const [open, setOpen] = React.useState(false)
  const [query, setQuery] = React.useState("")
  const refs = React.useMemo(() => (open ? referencePaths(env) : []), [open, env])
  const shown = panelFilter(
    refs.map((r) => ({ ...r, value: r.path, name: r.path, hint: r.detail })),
    query,
  )
  const groups = [...new Set(shown.map((r) => r.group))]
  return (
    <Panel
      open={open}
      onOpenChange={(next: boolean) => {
        setOpen(next)
        if (!next) setQuery("")
      }}
    >
      <Tip label={label}>
        <PanelTrigger
          render={
            <Button type="button" variant="outline" size="icon-sm" className={iconButton} aria-label="Link to another value">
              <Link2Icon className="size-3.5" />
            </Button>
          }
        />
      </Tip>
      <PanelContent align="end" className={cn("wf-scope max-h-96 w-80 overflow-y-auto")} search={{ value: query, onChange: setQuery, label: "values" }}>
        {shown.length === 0 ? <p className="px-2.5 py-2 text-xs text-[var(--wf-ink-3)]">{refs.length ? "No matches." : "Nothing to link to yet. Add steps before this one, or settings."}</p> : null}
        {groups.map((g) => (
          <PanelGroup key={g}>
            <PanelLabel>{g}</PanelLabel>
            {shown
              .filter((r) => r.group === g)
              .map((r) => (
                <PanelItem key={r.path} onClick={() => onPick(r.path)}>
                  <div className="min-w-0">
                    <div className="wf-mono truncate text-xs">{r.path}</div>
                    {r.detail ? <div className="truncate text-[11px] text-[var(--wf-ink-3)]">{r.detail}</div> : null}
                  </div>
                </PanelItem>
              ))}
          </PanelGroup>
        ))}
      </PanelContent>
    </Panel>
  )
}

function useExprComplete(env: CompletionEnv): Completer {
  return React.useCallback((t: string, c: number) => completeExpression(env, t, c), [env])
}

/**
 * One input that may instead be an expression: the link button sets a
 * reference, the toggle switches to typing an expression. Template text
 * inserts the reference as {{ }} instead.
 */
function Leaf({ value, onChange, ctx, fixed, template, children }: { value: unknown; onChange: (v: unknown) => void; ctx: FormCtx; fixed?: boolean; template?: boolean; children: React.ReactNode }) {
  const [wantExpr, setWantExpr] = React.useState(false)
  const expr = !fixed && !template && (isFormula(value) || wantExpr)
  const complete = useExprComplete(ctx.env)
  const tools = !fixed && !ctx.readOnly
  const pick = (path: string) => {
    if (template) onChange(`${typeof value === "string" ? value : ""}{{ ${path} }}`)
    else {
      setWantExpr(true)
      onChange(`=${path}`)
    }
  }
  return (
    <div className="grid gap-1">
      <div className="flex min-w-0 items-start gap-1">
        <div className="min-w-0 flex-1">{expr ? <ExpressionInput value={value} onChange={onChange} complete={complete} readOnly={ctx.readOnly} placeholder="nodes.step.field" /> : children}</div>
        {tools ? <RefPicker env={ctx.env} onPick={pick} /> : null}
        {tools && !template ? (
          <ModeToggle
            compact
            expr={expr}
            onToggle={() => {
              setWantExpr(!expr)
              onChange(undefined)
            }}
          />
        ) : null}
      </div>
      {!fixed ? <Warnings items={lintValue(ctx.env, value)} /> : null}
    </div>
  )
}

/** A value whose whole is either the form or one expression (e.g. input: =event). */
function Composite({ value, onChange, ctx, fixed, toolbar, children }: { value: unknown; onChange: (v: unknown) => void; ctx: FormCtx; fixed?: boolean; toolbar?: React.ReactNode; children: React.ReactNode }) {
  const [wantExpr, setWantExpr] = React.useState(false)
  const expr = !fixed && (isFormula(value) || wantExpr)
  const complete = useExprComplete(ctx.env)
  const tools = !fixed && !ctx.readOnly
  if (!toolbar && !tools) return <>{children}</>
  return (
    <div className="grid gap-1.5">
      <div className="flex min-w-0 items-center gap-1">
        <div className="min-w-0 flex-1">{expr ? <span className="text-[11px] text-[var(--wf-ink-3)]">Computed by an expression</span> : toolbar}</div>
        {tools ? (
          <>
            <RefPicker
              env={ctx.env}
              onPick={(path) => {
                setWantExpr(true)
                onChange(`=${path}`)
              }}
            />
            <ModeToggle
              compact
              expr={expr}
              onToggle={() => {
                setWantExpr(!expr)
                onChange(undefined)
              }}
            />
          </>
        ) : null}
      </div>
      {expr ? (
        <>
          <ExpressionInput value={value} onChange={onChange} complete={complete} readOnly={ctx.readOnly} placeholder="settings.something" />
          <Warnings items={lintValue(ctx.env, value)} />
        </>
      ) : (
        children
      )}
    </div>
  )
}

// ─── Leaves ──────────────────────────────────────────────────────────────────

function TextInput({ value, onChange, ctx, multiline, placeholder }: { value: unknown; onChange: (v: unknown) => void; ctx: FormCtx; multiline?: boolean; placeholder?: string }) {
  const complete = React.useCallback((t: string, c: number) => completeTemplate(ctx.env, t, c), [ctx.env])
  return (
    <CodeEditor
      singleLine={!multiline}
      minLines={multiline ? 2 : undefined}
      wrap={multiline}
      language="text"
      value={typeof value === "string" ? value : toText(value)}
      onChange={(t) => onChange(t === "" ? undefined : t)}
      readOnly={ctx.readOnly}
      complete={complete}
      placeholder={placeholder}
    />
  )
}

function NumberInput({ value, onChange, ctx, placeholder }: { value: unknown; onChange: (v: unknown) => void; ctx: FormCtx; placeholder?: string }) {
  // Local text so "1." and "-" survive typing.
  const [text, setText] = React.useState(value === undefined || value === null ? "" : String(value))
  const [synced, setSynced] = React.useState(value)
  if (synced !== value) {
    setSynced(value)
    setText(value === undefined || value === null ? "" : String(value))
  }
  return (
    <Input
      className={cn(inputClass, "tabular-nums")}
      inputMode="decimal"
      value={text}
      placeholder={placeholder}
      disabled={ctx.readOnly}
      onChange={(e) => {
        const t = e.target.value
        setText(t)
        if (t === "") {
          setSynced(undefined)
          onChange(undefined)
        } else if (!Number.isNaN(Number(t)) && !t.endsWith(".")) {
          setSynced(Number(t))
          onChange(Number(t))
        }
      }}
    />
  )
}

/** Select items cannot have an empty value; this is never the JSON of a value. */
const UNSET = "(unset)"

// ─── Choice cards ────────────────────────────────────────────────────────────

/** A glyph for a choice, read from its words; anything unrecognised gets none rather than a wrong one. */
const CHOICE_ICONS: Array<[RegExp, LucideIcon]> = [
  [/webhook|http|post|url|request/i, WebhookIcon],
  [/schedul|cron|cadence|interval|every|time|delay|wait/i, ClockIcon],
  [/manual|hand|button|click|start/i, MousePointerClickIcon],
  [/event|signal|emit|listen/i, RadioTowerIcon],
  [/hmac|sign|secret|key|token|auth|bearer|password/i, KeyRoundIcon],
  [/thread|chat|message|session|agent|prompt/i, MessageSquareIcon],
  [/git|commit|branch|repo|pull/i, GitBranchIcon],
  [/file|path|dir|folder/i, FileIcon],
  [/state|store|database|db|sql/i, DatabaseIcon],
  [/none|off|disable|never|skip/i, BanIcon],
  [/new|create|fresh|add/i, SparklesIcon],
  [/run|flow|step|workflow/i, WorkflowIcon],
]
/** Icons a schema can name with `x-icon`; an unknown name falls back to the word match. */
const ICONS: Record<string, LucideIcon> = {
  "ban": BanIcon,
  "calendar-clock": CalendarClockIcon,
  "calendar-range": CalendarRangeIcon,
  "clock": ClockIcon,
  "database": DatabaseIcon,
  "file": FileIcon,
  "git-branch": GitBranchIcon,
  "globe": GlobeIcon,
  "key-round": KeyRoundIcon,
  "list-ordered": ListOrderedIcon,
  "message-square": MessageSquareIcon,
  "mouse-pointer-click": MousePointerClickIcon,
  "plug": PlugIcon,
  "radio-tower": RadioTowerIcon,
  "refresh-cw": RefreshCwIcon,
  "rotate-ccw": RotateCcwIcon,
  "sparkles": SparklesIcon,
  "timer": TimerIcon,
  "webhook": WebhookIcon,
  "workflow": WorkflowIcon,
}

function choiceIcon(...words: Array<string | undefined>): LucideIcon | null {
  const text = words.filter(Boolean).join(" ")
  return CHOICE_ICONS.find(([re]) => re.test(text))?.[1] ?? null
}

type Choice = { value: string; label: string; description?: string; badge?: string; icon?: string }

/** Options as radio cards: each a glyph, a label and one line of meaning, keyboard-navigable as one radio group. */
function ChoiceCards({ label, choices, value, onChange, disabled }: { label: string; choices: Choice[]; value: string; onChange: (v: string) => void; disabled?: boolean }) {
  const refs = React.useRef<Array<HTMLButtonElement | null>>([])
  const at = Math.max(0, choices.findIndex((c) => c.value === value))
  const step = (from: number, d: number) => {
    const i = (from + d + choices.length) % choices.length
    onChange(choices[i].value)
    refs.current[i]?.focus()
  }
  const wide = choices.some((c) => c.description)
  return (
    <div role="radiogroup" aria-label={label} className={cn("grid min-w-0 gap-1.5", wide ? "grid-cols-[minmax(0,1fr)] @lg:grid-cols-2" : "grid-cols-2 @md:grid-cols-3")}>
      {choices.map((c, i) => {
        const on = c.value === value
        const Icon = (c.icon && ICONS[c.icon]) || choiceIcon(c.label, c.value) || CircleDotIcon
        return (
          <button
            key={c.value}
            ref={(el) => {
              refs.current[i] = el
            }}
            type="button"
            role="radio"
            aria-checked={on}
            tabIndex={i === at ? 0 : -1}
            disabled={disabled}
            onClick={() => onChange(c.value)}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown" || e.key === "ArrowRight") (e.preventDefault(), step(i, 1))
              if (e.key === "ArrowUp" || e.key === "ArrowLeft") (e.preventDefault(), step(i, -1))
            }}
            className={cn(
              "group/choice relative flex min-w-0 items-start gap-2.5 rounded-lg border px-2.5 py-2 text-left transition-[border-color,background-color,box-shadow] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--wf-accent)] disabled:cursor-not-allowed disabled:opacity-60",
              on
                ? "border-[var(--wf-accent)] bg-[color-mix(in_oklch,var(--wf-accent)_9%,var(--wf-panel))] shadow-[0_0_0_1px_var(--wf-accent)]"
                : "border-[var(--wf-line)] bg-[var(--wf-panel)] enabled:hover:border-[var(--wf-line-strong)] enabled:hover:bg-[var(--wf-panel-2)]/50"
            )}
          >
            {Icon ? (
              <span className={cn("grid size-7 shrink-0 place-items-center rounded-md transition-colors", on ? "bg-[var(--wf-accent)] text-[var(--wf-bg,#000)]" : "bg-[var(--wf-panel-2)] text-[var(--wf-ink-2)]")}>
                <Icon aria-hidden className="size-3.5" />
              </span>
            ) : null}
            <span className="grid min-w-0 flex-1 gap-0.5">
              <span className="flex min-w-0 items-center gap-1.5">
                <span className="truncate text-[12.5px] font-medium text-[var(--wf-ink)]">{c.label}</span>
                {c.badge ? <span className="shrink-0 rounded bg-[var(--wf-panel-2)] px-1 text-[9.5px] leading-4 font-medium tracking-wide text-[var(--wf-ink-3)] uppercase">{c.badge}</span> : null}
              </span>
              {c.description ? <span className="line-clamp-2 text-[11px] leading-snug text-[var(--wf-ink-3)]">{c.description}</span> : null}
            </span>
            <span aria-hidden className={cn("mt-0.5 grid size-3.5 shrink-0 place-items-center rounded-full border transition-colors", on ? "border-[var(--wf-accent)] bg-[var(--wf-accent)]" : "border-[var(--wf-line-strong)]")}>
              {on ? <span className="size-1.5 rounded-full bg-[var(--wf-panel)]" /> : null}
            </span>
          </button>
        )
      })}
    </div>
  )
}

/** Up to this many options are drawn as cards; more go to a dropdown. */
const CARD_LIMIT = 6

function EnumSelect({ schema, value, onChange, ctx }: { schema: JsonSchema; value: unknown; onChange: (v: unknown) => void; ctx: FormCtx }) {
  const options = schema.enum ?? []
  const known = value === undefined || options.some((o) => JSON.stringify(o) === JSON.stringify(value))
  const unsetLabel = schema.default !== undefined ? `(default: ${defaultLabel(schema.default)})` : "(not set)"
  if (known && options.length > 1 && options.length <= CARD_LIMIT) {
    const current = value === undefined ? schema.default : value
    return (
      <ChoiceCards
        label={schema.title ?? "Choice"}
        value={current === undefined ? "" : JSON.stringify(current)}
        disabled={ctx.readOnly}
        onChange={(v) => {
          const next = JSON.parse(v)
          onChange(JSON.stringify(next) === JSON.stringify(schema.default) ? undefined : next)
        }}
        choices={options.map((o, i) => ({ value: JSON.stringify(o), label: String(o), description: schema["x-enumDescriptions"]?.[i], badge: JSON.stringify(o) === JSON.stringify(schema.default) ? "default" : undefined }))}
      />
    )
  }
  return (
    <WfSelect
      className="px-2.5"
      value={value === undefined ? "" : JSON.stringify(value)}
      placeholder={unsetLabel}
      disabled={ctx.readOnly}
      onChange={(v) => onChange(v === UNSET ? undefined : JSON.parse(v))}
      options={[
        { value: UNSET, label: unsetLabel },
        ...(!known ? [{ value: JSON.stringify(value), label: String(value) }] : []),
        ...options.map((o) => ({ value: JSON.stringify(o), label: String(o) })),
      ]}
    />
  )
}

function SourcePicker({ schema, value, onChange, ctx, siblings }: { schema: JsonSchema; value: unknown; onChange: (v: unknown) => void; ctx: FormCtx; siblings?: Record<string, unknown> }) {
  const source = schema["x-source"]
  const text = typeof value === "string" || typeof value === "number" ? String(value) : ""
  const statePaths = source === "statePaths" ? ctx.env.statePaths.map((p) => ({ value: p, label: p, description: "assigned by a Set state step" })) : undefined
  return (
    <Options source={source === "statePaths" ? undefined : source} options={statePaths} dependency={schema["x-dependsOn"] ? siblings?.[schema["x-dependsOn"]] : undefined} nodes={ctx.env.nodes} selfId={ctx.selfId}>
      {({ options, loading, hint }) => <Picker compact value={text} options={options} loading={loading} hint={hint} placeholder="Choose…" onChange={onChange} />}
    </Options>
  )
}

/** An expression the engine always evaluates, stored without "=". */
function BareExpression({ value, onChange, ctx, placeholder }: { value: unknown; onChange: (v: unknown) => void; ctx: FormCtx; placeholder?: string }) {
  const complete = useExprComplete(ctx.env)
  const text = typeof value === "string" ? value.replace(/^=/, "") : ""
  return (
    <div className="grid gap-1">
      <div className="flex min-w-0 items-start gap-1">
        <div className="min-w-0 flex-1">
          <ExpressionInput bare value={value} onChange={onChange} complete={complete} readOnly={ctx.readOnly} placeholder={placeholder ?? "event.line != null"} />
        </div>
        {!ctx.readOnly ? <RefPicker env={ctx.env} onPick={(p) => onChange(text.trim() ? `${text} ${p}` : p)} /> : null}
      </div>
      <Warnings items={text ? lintExpression(ctx.env, text) : []} />
    </div>
  )
}

// ─── Any value ───────────────────────────────────────────────────────────────

type AnyKind = "text" | "number" | "boolean" | "list" | "object" | "expr" | "null"
const ANY_KINDS: Array<[AnyKind, string]> = [
  ["text", "Text"],
  ["number", "Number"],
  ["boolean", "Yes / no"],
  ["list", "List"],
  ["object", "Object"],
  ["expr", "Expression"],
  ["null", "null"],
]

function kindOfValue(v: unknown, fixed?: boolean): AnyKind | null {
  if (v === undefined) return null
  if (v === null) return "null"
  if (isFormula(v)) return fixed ? "text" : "expr"
  if (typeof v === "number") return "number"
  if (typeof v === "boolean") return "boolean"
  if (Array.isArray(v)) return "list"
  if (isObj(v)) return "object"
  return "text"
}

const ANY_LIST: JsonSchema = { type: "array", items: {} }
const ANY_OBJECT: JsonSchema = { type: "object", additionalProperties: true }

/** A value with no schema: pick its kind, then edit it like any other. */
function AnyEditor({ value, onChange, ctx, fixed, bare }: EditorProps) {
  const [picked, setPicked] = React.useState<AnyKind | null>(null)
  const kind = kindOfValue(value, fixed) ?? picked
  const complete = useExprComplete(ctx.env)
  const setKind = (k: AnyKind) => {
    setPicked(k)
    onChange(k === "text" ? "" : k === "number" ? 0 : k === "boolean" ? false : k === "list" ? [] : k === "object" ? {} : k === "null" ? null : undefined)
  }
  const tools = !fixed && !ctx.readOnly
  let inline: React.ReactNode = null
  if (kind === "text") inline = <TextInput value={value} onChange={(v) => onChange(v ?? "")} ctx={ctx} />
  else if (kind === "number") inline = <NumberInput value={value} onChange={onChange} ctx={ctx} />
  else if (kind === "boolean")
    inline = (
      <div className="flex h-8 items-center">
        <Switch checked={value === true} onCheckedChange={onChange} disabled={ctx.readOnly} />
      </div>
    )
  else if (kind === "expr") inline = <ExpressionInput value={value} onChange={onChange} complete={complete} readOnly={ctx.readOnly} placeholder="nodes.step.field" />
  return (
    <div className="grid gap-1.5">
      <div className="flex min-w-0 items-start gap-1">
        <WfSelect
          aria-label="Kind of value"
          className={cn(smallSelect, "w-28 shrink-0")}
          value={kind ?? ""}
          placeholder="Choose…"
          disabled={ctx.readOnly}
          onChange={(v) => setKind(v as AnyKind)}
          options={ANY_KINDS.filter(([k]) => k !== "expr" || !fixed).map(([k, label]) => ({ value: k, label }))}
        />
        <div className="min-w-0 flex-1">{inline}</div>
        {tools ? <RefPicker env={ctx.env} onPick={(p) => onChange(kind === "text" && typeof value === "string" && value ? `${value}{{ ${p} }}` : `=${p}`)} /> : null}
      </div>
      {kind === "list" ? <ArrayEditor schema={ANY_LIST} value={value} onChange={onChange} ctx={ctx} fixed={fixed} /> : null}
      {kind === "object" ? <ObjectEditor schema={ANY_OBJECT} value={value} onChange={onChange} ctx={ctx} fixed={fixed} bare={bare} /> : null}
      {kind === "expr" || kind === "text" ? <Warnings items={fixed ? [] : lintValue(ctx.env, value)} /> : null}
    </div>
  )
}

// ─── Objects ─────────────────────────────────────────────────────────────────

/** A key edited in place; commits on blur so renaming does not reorder while typing. */
function KeyInput({ name, onRename, ctx, taken }: { name: string; onRename: (to: string) => void; ctx: FormCtx; taken: (k: string) => boolean }) {
  const [text, setText] = React.useState(name)
  const [synced, setSynced] = React.useState(name)
  if (synced !== name) {
    setSynced(name)
    setText(name)
  }
  const bad = text !== name && (!text || taken(text))
  const commit = () => {
    if (!bad && text !== name) onRename(text)
    else setText(name)
  }
  return (
    <Input
      aria-label="Key"
      className={cn(inputClass, "wf-mono text-xs md:text-xs", bad && "border-[var(--wf-bad)]")}
      value={text}
      disabled={ctx.readOnly}
      onChange={(e) => setText(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          e.preventDefault()
          commit()
        }
      }}
    />
  )
}

/** One free-form key. Objects and lists among many keys start folded, so big values (settings) stay scannable. */
function ExtraKey({ name, value, many, children }: { name: string; value: unknown; many: boolean; children: React.ReactNode }) {
  const nested = isObj(value) || Array.isArray(value)
  const [open, setOpen] = React.useState(!(many && nested))
  if (open || !nested) return <div className="grid gap-1.5 border-l-2 border-[var(--wf-line)] pl-2.5">{children}</div>
  const size = Array.isArray(value) ? `${value.length} item${value.length === 1 ? "" : "s"}` : `${Object.keys(value as object).length} fields`
  return (
    <Button type="button" variant="ghost" size="xs" className="h-8 min-w-0 justify-start gap-1.5 rounded-none border-l-2 border-[var(--wf-line)] py-0 pr-0 pl-2.5 text-left font-normal hover:bg-transparent hover:text-[var(--wf-accent)] dark:hover:bg-transparent" aria-expanded={false} onClick={() => setOpen(true)}>
      <ChevronRightIcon className="size-3.5 shrink-0 text-[var(--wf-ink-3)]" />
      <span className="wf-mono font-medium">{name}</span>
      <span className="truncate text-[var(--wf-ink-3)]">{size}</span>
    </Button>
  )
}

/** Keys the schema does not name: free-form rows, each value with its own editor. */
function ExtraKeys({ obj, keys, onChange, valueSchema, ctx, fixed, canAdd, unknown }: { obj: Record<string, unknown>; keys: string[]; onChange: (o: Record<string, unknown>) => void; valueSchema?: JsonSchema; ctx: FormCtx; fixed?: boolean; canAdd: boolean; unknown: boolean }) {
  const rename = (from: string, to: string) => onChange(Object.fromEntries(Object.entries(obj).map(([k, v]) => [k === from ? to : k, v])))
  const add = () => {
    let n = 1
    while (`field${n}` in obj) n++
    onChange({ ...obj, [`field${n}`]: initialValue(valueSchema) ?? "" })
  }
  return (
    <div className="grid gap-3">
      {keys.map((k) => (
        <ExtraKey key={k} name={k} value={obj[k]} many={keys.length > 3}>
          <div className="flex min-w-0 items-center gap-1">
            <KeyInput name={k} ctx={ctx} taken={(x) => x in obj} onRename={(to) => rename(k, to)} />
            {unknown ? <span className="shrink-0 text-[10px] text-[var(--wf-warn,var(--wf-ink-3))]">not in schema</span> : null}
            {!ctx.readOnly ? (
              <Tip label={`Remove ${k}`}>
                <Button
                  type="button"
                  variant="outline" size="icon-sm" className={cn(iconButton, "hover:text-[var(--wf-bad)]")}
                  aria-label={`Remove ${k}`}
                  onClick={() => {
                    const next = { ...obj }
                    delete next[k]
                    onChange(next)
                  }}
                >
                  <XIcon className="size-3.5" />
                </Button>
              </Tip>
            ) : null}
          </div>
          <ValueEditor schema={valueSchema} value={obj[k]} onChange={(v) => onChange({ ...obj, [k]: v === undefined ? "" : v })} ctx={ctx} fixed={fixed} siblings={obj} />
        </ExtraKey>
      ))}
      {canAdd && !ctx.readOnly ? (
        <div>
          <Button type="button" variant="outline" size="xs" className={addButton} onClick={add}>
            <PlusIcon className="size-3.5" /> Add field
          </Button>
        </div>
      ) : null}
    </div>
  )
}

/** The type glyph a field wears in the list, as in the form designer. */
function typeIcon(s: JsonSchema): LucideIcon {
  if (s["x-icon"] && ICONS[s["x-icon"]]) return ICONS[s["x-icon"]]
  switch (typeLabel(s)) {
    case "expression":
      return CodeIcon
    case "schema":
      return ListTreeIcon
    case "arguments":
    case "object":
      return BracesIcon
    case "one of":
      return ShapesIcon
    case "choice":
      return CheckSquareIcon
    case "list":
      return ListIcon
    case "yes/no":
      return ToggleLeftIcon
    case "number":
    case "integer":
      return HashIcon
    default:
      return TypeIcon
  }
}

/** One line saying what a field holds now, for the closed row. */
function valueSummary(schema: JsonSchema, value: unknown): { text: string; muted: boolean } {
  if (value === undefined || value === "") return schema.default !== undefined ? { text: `default ${defaultLabel(schema.default)}`, muted: true } : { text: "not set", muted: true }
  if (isFormula(value)) return { text: String(value), muted: false }
  if (Array.isArray(value)) return { text: `${value.length} item${value.length === 1 ? "" : "s"}`, muted: false }
  if (isObj(value)) {
    const v = schema.oneOf?.[variantOf(schema.oneOf, value)]
    const n = Object.keys(value).length
    return { text: v?.title ?? `${n} field${n === 1 ? "" : "s"}`, muted: false }
  }
  if (typeof value === "boolean") return { text: value ? "yes" : "no", muted: false }
  return { text: short(value), muted: false }
}

type RowProps = { name: string; schema: JsonSchema; required: boolean; value: unknown; onChange: (v: unknown) => void; ctx: FormCtx; fixed?: boolean; siblings: Record<string, unknown> }

/** The selected field's editor: its header, guidance and control, as the designer's inspector. */
function PropertyInspector({ name, schema, required, value, onChange, ctx, fixed, siblings }: RowProps) {
  const composite = isComposite(schema)
  const unset = value === undefined
  const Icon = typeIcon(schema)
  const canReset = schema.default !== undefined && !unset && !composite && !ctx.readOnly && !fixed && JSON.stringify(value) !== JSON.stringify(schema.default)
  return (
    <div className="grid min-w-0 grid-cols-[minmax(0,1fr)] content-start overflow-hidden rounded-lg border border-[var(--wf-line)] bg-[var(--wf-panel)] shadow-sm">
      <div className="flex min-w-0 items-center gap-2 px-2.5 py-2 @md:px-3 @md:py-2.5">
        <span className="grid size-7 shrink-0 place-items-center rounded-md bg-[var(--wf-accent-soft)]/60 text-[var(--wf-accent)]">
          <Icon aria-hidden className="size-3.5" />
        </span>
        <span className="grid min-w-0 flex-1">
          <span className="truncate text-[13px] font-semibold text-[var(--wf-ink)]">
            {schema.title ?? name}
            {required ? <span className="text-[var(--wf-accent)]" aria-label="required"> *</span> : null}
          </span>
          <span className="wf-mono truncate text-[10.5px] text-[var(--wf-ink-3)]">
            {name} - {typeLabel(schema)}
          </span>
        </span>
        {canReset ? (
          <Button type="button" variant="ghost" size="xs" className={smallButton} onClick={() => onChange(undefined)}>
            Reset
          </Button>
        ) : null}
        {composite && !required && !unset && !ctx.readOnly ? (
          <Button type="button" variant="ghost" size="xs" className={smallButton} aria-label={`Remove ${schema.title ?? name}`} onClick={() => onChange(undefined)}>
            <XIcon className="size-3" /> Remove
          </Button>
        ) : null}
      </div>
      <div className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-2 border-t border-[var(--wf-line)] px-2.5 py-2.5 @md:px-3 @md:py-3">
        <FieldGuide schema={schema} readOnly={ctx.readOnly || fixed} onPick={composite ? undefined : onChange} />
        {composite && !required && unset ? (
          ctx.readOnly ? (
            <span className="text-xs text-[var(--wf-ink-3)]">Not set.</span>
          ) : (
            <button
              type="button"
              onClick={() => onChange(initialValue(schema))}
              className="flex h-9 items-center justify-center gap-1 rounded-lg border border-dashed border-[var(--wf-line-strong)] text-[12px] text-[var(--wf-ink-2)] hover:border-[var(--wf-accent)] hover:text-[var(--wf-accent)] focus-visible:outline-2 focus-visible:outline-[var(--wf-accent)]"
            >
              <PlusIcon className="size-3.5" /> Add {schema.title ?? name}
            </button>
          )
        ) : (
          <ValueEditor schema={schema} value={value} onChange={onChange} ctx={ctx} fixed={fixed} siblings={siblings} bare={composite} />
        )}
      </div>
    </div>
  )
}

const ADVANCED = "Advanced"

/** What a named section is for, when the schema does not say. */
const SECTION_HINTS: Record<string, string> = {
  [ADVANCED]: "Optional settings with sensible defaults.",
}

/** A titled group: small-caps title, an optional count and one line of what it holds. */
function GroupHeading({ title, count, description, icon: Icon }: { title: string; count?: number; description?: string; icon?: LucideIcon }) {
  return (
    <div className="grid min-w-0 gap-0.5 px-1">
      <span className="flex min-w-0 items-center gap-1.5 text-[10.5px] font-semibold tracking-wider text-[var(--wf-ink-2)] uppercase">
        {Icon ? <Icon aria-hidden className="size-3 shrink-0 text-[var(--wf-ink-3)]" /> : null}
        <span className="truncate">{title}</span>
        {count !== undefined ? <span className="rounded bg-[var(--wf-panel-2)] px-1 font-medium tracking-normal text-[var(--wf-ink-3)] normal-case">{count}</span> : null}
      </span>
      {description ? <span className="text-[11px] leading-snug text-[var(--wf-ink-3)] [overflow-wrap:anywhere]">{description}</span> : null}
    </div>
  )
}

/** Keys grouped by `x-section` in first-seen order: unsectioned first, Advanced last; const tags are dropped. */
function sectionsOf(props: Record<string, JsonSchema>): Array<[string, string[]]> {
  const groups = new Map<string, string[]>()
  for (const [k, s] of Object.entries(props)) {
    if (s.const !== undefined) continue
    const section = s["x-section"] ?? ""
    groups.set(section, [...(groups.get(section) ?? []), k])
  }
  const named = [...groups.keys()].filter((g) => g && g !== ADVANCED)
  return ["", ...named, ADVANCED].filter((g) => groups.has(g)).map((g) => [g, groups.get(g)!])
}

/**
 * An object as the form designer draws one: a list of its fields (type glyph,
 * label, required star, what it holds now) and the selected field's inspector -
 * beside the list on a wide panel, opened under its row on a narrow one.
 */
function ObjectEditor({ schema, value, onChange, ctx, fixed, bare, heading }: EditorProps & { schema: JsonSchema; heading?: { title: string; description?: string; icon?: LucideIcon } }) {
  const obj = isObj(value) ? value : {}
  const props = schema.properties ?? {}
  const required = new Set(schema.required ?? [])
  const extra = Object.keys(obj).filter((k) => !(k in props))
  const additional = schema.additionalProperties
  const free = Object.keys(props).length === 0 || additional === true || isObj(additional)
  const missing = [...required].filter((k) => obj[k] === undefined || obj[k] === "")
  const sections = sectionsOf(props)
  const first = missing[0] ?? sections[0]?.[1][0] ?? null
  const [selected, setSelected] = React.useState<string | null>(first)
  const current = selected && props[selected] ? selected : null
  const set = (k: string, v: unknown) => {
    const next = { ...obj }
    if (v === undefined) delete next[k]
    else next[k] = v
    onChange(next)
  }
  const rowProps = (k: string): RowProps => ({ name: k, schema: props[k], required: required.has(k), value: obj[k], onChange: (v) => set(k, v), ctx, fixed, siblings: obj })

  const list = (keys: string[]) => (
    <ol className="grid grid-cols-[minmax(0,1fr)] overflow-hidden rounded-lg border border-[var(--wf-line)] bg-[var(--wf-panel)]">
      {keys.map((k) => {
        const s = props[k]
        const on = k === current
        const Icon = typeIcon(s)
        const sum = valueSummary(s, obj[k])
        const lacking = required.has(k) && (obj[k] === undefined || obj[k] === "")
        return (
          <li key={k} className="min-w-0 border-t border-[var(--wf-line)] first:border-t-0">
            <button
              type="button"
              aria-expanded={on}
              onClick={() => setSelected(on ? null : k)}
              className={cn(
                "relative flex min-h-9 w-full min-w-0 items-center gap-2 px-2.5 py-1.5 text-left transition-colors focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--wf-accent)]",
                on ? "bg-[var(--wf-accent-soft)]/50" : "hover:bg-[var(--wf-panel-2)]/60"
              )}
            >
              {on ? <span aria-hidden className="absolute inset-y-1.5 left-0 w-0.5 rounded-full bg-[var(--wf-accent)]" /> : null}
              <Icon aria-hidden className={cn("size-3.5 shrink-0", on ? "text-[var(--wf-accent)]" : "text-[var(--wf-ink-3)]")} />
              <span className="grid min-w-0 flex-1">
                <span className="flex min-w-0 items-center gap-1">
                  <span className="min-w-0 truncate text-[12.5px] font-medium text-[var(--wf-ink)]">{s.title ?? k}</span>
                  {required.has(k) ? <span className="shrink-0 text-[var(--wf-accent)]" aria-label="required">*</span> : null}
                </span>
                {s.description ? <span className="line-clamp-1 text-[11px] leading-snug text-[var(--wf-ink-3)]">{s.description}</span> : null}
              </span>
              <span className={cn("max-w-[45%] min-w-0 shrink-0 truncate pl-2 text-right text-[11px]", lacking ? "text-[var(--wf-bad)]" : sum.muted ? "text-[var(--wf-ink-3)]" : "wf-mono text-[var(--wf-ink-2)]")}>
                {lacking ? "required" : sum.text}
              </span>
              <ChevronRightIcon aria-hidden className={cn("size-3.5 shrink-0 text-[var(--wf-ink-3)] transition-transform @2xl:hidden", on && "rotate-90")} />
            </button>
            <Fold open={on}>
              {on ? (
                <div className="min-w-0 border-t border-[var(--wf-line)] bg-[var(--wf-panel-2)]/30 p-1 @md:p-1.5 @2xl:hidden">
                  <PropertyInspector key={k} {...rowProps(k)} />
                </div>
              ) : null}
            </Fold>
          </li>
        )
      })}
    </ol>
  )

  return (
    <div className={cn("@container grid min-w-0 grid-cols-[minmax(0,1fr)] gap-2", !bare && "rounded-xl border border-[var(--wf-line)] bg-[var(--wf-panel-2)]/30 p-1 @md:p-2")}>
      <div className="grid min-w-0 grid-cols-[minmax(0,1fr)] items-start gap-2 @2xl:grid-cols-[minmax(0,15rem)_minmax(0,1fr)]">
        <div className="grid min-w-0 grid-cols-[minmax(0,1fr)] content-start gap-2">
          {sections.map(([section, keys]) => {
            if (!section)
              return (
                <div key="" className="grid min-w-0 gap-1.5">
                  {heading ? <GroupHeading title={heading.title} count={keys.length} description={heading.description} icon={heading.icon} /> : null}
                  {list(keys)}
                </div>
              )
            // Advanced starts folded unless something in it is set or required, so a value is never hidden.
            const startOpen = section !== ADVANCED || keys.some((k) => obj[k] !== undefined || required.has(k))
            return (
              <Collapsible key={section} defaultOpen={startOpen} className="grid min-w-0">
                <CollapsibleTrigger asChild>
                  <button type="button" className="group grid min-w-0 grid-cols-[auto_minmax(0,1fr)] items-start gap-0.5 rounded-md pt-1 text-left hover:bg-[var(--wf-panel-2)]/40 focus-visible:outline-2 focus-visible:outline-[var(--wf-accent)]">
                    <ChevronRightIcon className="mt-0.5 ml-1 size-3 text-[var(--wf-ink-3)] transition-transform group-data-[panel-open]:rotate-90 group-data-[state=open]:rotate-90" />
                    <GroupHeading title={section} count={keys.length} description={SECTION_HINTS[section]} />
                  </button>
                </CollapsibleTrigger>
                <CollapsibleContent className="grid min-w-0 pt-1.5">{list(keys)}</CollapsibleContent>
              </Collapsible>
            )
          })}
          {extra.length || free ? (
            <ExtraKeys obj={obj} keys={extra} onChange={onChange} valueSchema={isObj(additional) ? (additional as JsonSchema) : undefined} ctx={ctx} fixed={fixed} canAdd={free} unknown={!free} />
          ) : null}
          {Object.keys(props).length === 0 && extra.length === 0 && ctx.readOnly ? <p className="px-1 text-xs text-[var(--wf-ink-3)]">Empty.</p> : null}
          <Warnings items={missing.length ? [`Missing required: ${missing.map((k) => props[k]?.title ?? k).join(", ")}`] : []} />
        </div>
        {sections.length ? (
          <div className="sticky top-2 hidden min-w-0 @2xl:block">
            {current ? (
              <PropertyInspector key={current} {...rowProps(current)} />
            ) : (
              <div className="grid place-items-center rounded-lg border border-dashed border-[var(--wf-line)] p-6 text-[11.5px] text-[var(--wf-ink-3)]">Select a field to edit it.</div>
            )}
          </div>
        ) : null}
      </div>
    </div>
  )
}

// ─── Lists ───────────────────────────────────────────────────────────────────

function Scoped({ scope, children }: { scope: ExprScope; children: (env: CompletionEnv) => React.ReactNode }) {
  return <>{children(useScopeEnv(scope))}</>
}

function ItemCard({ title, index, count, onMove, onRemove, readOnly, defaultOpen, children }: { title: string; index: number; count: number; onMove: (d: -1 | 1) => void; onRemove: () => void; readOnly?: boolean; defaultOpen: boolean; children: React.ReactNode }) {
  const [open, setOpen] = React.useState(defaultOpen)
  return (
    <Collapsible open={open} onOpenChange={setOpen} className="min-w-0 rounded-md border border-[var(--wf-line)]">
      <div className="flex h-8 min-w-0 items-center gap-1 px-2.5">
        <CollapsibleTrigger asChild>
          <Button type="button" variant="ghost" size="xs" className="h-auto min-w-0 flex-1 justify-start gap-1.5 px-0 text-left text-xs font-normal hover:bg-transparent dark:hover:bg-transparent">
            <ChevronRightIcon className={cn("size-3.5 shrink-0 text-[var(--wf-ink-3)] transition-transform", open && "rotate-90")} />
            <span className="truncate">{title}</span>
          </Button>
        </CollapsibleTrigger>
        {!readOnly ? (
          <>
            <Button type="button" variant="ghost" size="xs" className={smallButton} aria-label="Move up" disabled={index === 0} onClick={() => onMove(-1)}>
              <ArrowUpIcon className="size-3" />
            </Button>
            <Button type="button" variant="ghost" size="xs" className={smallButton} aria-label="Move down" disabled={index === count - 1} onClick={() => onMove(1)}>
              <ArrowDownIcon className="size-3" />
            </Button>
            <Button type="button" variant="ghost" size="xs" className={cn(smallButton, "hover:text-[var(--wf-bad)]")} aria-label={`Remove ${title}`} onClick={onRemove}>
              <XIcon className="size-3" />
            </Button>
          </>
        ) : null}
      </div>
      <CollapsibleContent className="grid gap-3 border-t border-[var(--wf-line)] p-2.5">{children}</CollapsibleContent>
    </Collapsible>
  )
}

function ArrayEditor({ schema, value, onChange, ctx, fixed, itemScope }: EditorProps & { schema: JsonSchema }) {
  const list = React.useMemo(() => (Array.isArray(value) ? value : []), [value])
  const itemSchema = schema.items
  // Items added in this session start unfolded.
  const [fresh, setFresh] = React.useState(0)
  const setAt = (i: number, v: unknown) => onChange(list.map((x, j) => (j === i ? v : x)))
  const remove = (i: number) => onChange(list.filter((_, j) => j !== i))
  const move = (i: number, d: -1 | 1) => {
    const next = [...list]
    ;[next[i], next[i + d]] = [next[i + d], next[i]]
    onChange(next)
  }
  const add = (s: JsonSchema | undefined) => {
    setFresh((n) => n + 1)
    onChange([...list, newItem(s, list)])
  }
  const scalar = !!itemSchema && !isComposite(itemSchema) && schemaType(itemSchema) !== ""
  const anyItems = !itemSchema || Object.keys(itemSchema).length === 0
  const flat = (item: unknown) => scalar || (anyItems && !isObj(item) && !Array.isArray(item))
  const render = (item: unknown, i: number) => {
    const editor = (env: CompletionEnv) => <ValueEditor schema={itemSchema} value={item} onChange={(v) => setAt(i, v)} ctx={{ ...ctx, env }} fixed={fixed} bare />
    return itemScope ? <Scoped scope={itemScope(item)}>{editor}</Scoped> : editor(ctx.env)
  }
  return (
    <div className="grid min-w-0 gap-1.5">
      {list.length === 0 ? <p className="text-xs text-[var(--wf-ink-3)]">None yet.</p> : null}
      {list.map((item, i) =>
        flat(item) ? (
          <div key={i} className="flex min-w-0 items-start gap-1">
            <div className="min-w-0 flex-1">{render(item, i)}</div>
            {!ctx.readOnly ? (
              <Button type="button" variant="outline" size="icon-sm" className={cn(iconButton, "hover:text-[var(--wf-bad)]")} aria-label="Remove" onClick={() => remove(i)}>
                <XIcon className="size-3.5" />
              </Button>
            ) : null}
          </div>
        ) : (
          <ItemCard
            key={i}
            title={itemTitle(item, itemSchema, i)}
            index={i}
            count={list.length}
            onMove={(d) => move(i, d)}
            onRemove={() => remove(i)}
            readOnly={ctx.readOnly}
            defaultOpen={list.length <= 2 || (fresh > 0 && i === list.length - 1)}
          >
            {render(item, i)}
          </ItemCard>
        ),
      )}
      {!ctx.readOnly ? (
        <div className="flex flex-wrap gap-1">
          {itemSchema?.oneOf?.length ? (
            itemSchema.oneOf.map((v, i) => (
              <Button key={i} type="button" variant="outline" size="xs" className={addButton} onClick={() => add(v)}>
                <PlusIcon className="size-3.5" /> {v.title ?? `Option ${i + 1}`}
              </Button>
            ))
          ) : (
            <Button type="button" variant="outline" size="xs" className={addButton} onClick={() => add(itemSchema)}>
              <PlusIcon className="size-3.5" /> Add {(itemSchema?.title ?? "item").toLowerCase()}
            </Button>
          )}
        </div>
      ) : null}
    </div>
  )
}

// ─── Variants ────────────────────────────────────────────────────────────────

function OneOfEditor({ schema, value, onChange, ctx, fixed, siblings, bare, noWholeExpr }: EditorProps & { schema: JsonSchema }) {
  const variants = schema.oneOf ?? []
  const idx = variantOf(variants, value)
  const current = idx >= 0 ? variants[idx] : undefined
  const choose = (i: number) => {
    const v = variants[i]
    const init = initialValue(v)
    if (isObj(init) && isObj(value)) {
      // Keep what the new variant also has (id, subject, input...).
      const keep = Object.fromEntries(Object.entries(value).filter(([k]) => v.properties?.[k] !== undefined && v.properties[k].const === undefined))
      onChange({ ...init, ...keep })
    } else onChange(init)
  }
  const cards = variants.length > 1 && variants.length <= 8
  const toolbar = cards ? null : (
    <WfSelect
      aria-label="Kind"
      className={cn(smallSelect, "w-auto max-w-full")}
      value={idx < 0 ? "" : String(idx)}
      placeholder="Choose a kind…"
      disabled={ctx.readOnly}
      onChange={(v) => choose(Number(v))}
      options={variants.map((v, i) => ({ value: String(i), label: v.title ?? `Option ${i + 1}` }))}
    />
  )
  return (
    <Composite value={value} onChange={onChange} ctx={ctx} fixed={fixed || noWholeExpr} toolbar={toolbar}>
      <div className="grid gap-3">
        {cards ? <GroupHeading title={schema.title ?? "Kind"} description={`Pick one of ${variants.length}; the fields below follow it.`} icon={ShapesIcon} /> : null}
        {cards ? (
          <ChoiceCards
            label={schema.title ?? "Kind"}
            value={idx < 0 ? "" : String(idx)}
            disabled={ctx.readOnly}
            onChange={(v) => choose(Number(v))}
            choices={variants.map((v, i) => ({ value: String(i), label: v.title ?? `Option ${i + 1}`, description: v.description, icon: v["x-icon"] }))}
          />
        ) : current?.description ? (
          <p className="text-[11px] leading-snug text-[var(--wf-ink-3)]">{current.description}</p>
        ) : null}
        {current ? (
          schemaType(current) === "object" ? (
            <ObjectEditor
              schema={current}
              value={value}
              onChange={onChange}
              ctx={ctx}
              fixed={fixed}
              bare={bare}
              heading={{ title: `${current.title ?? "Selected"} settings`, description: cards ? "Select a field to edit it." : current.description, icon: (current["x-icon"] && ICONS[current["x-icon"]]) || SlidersHorizontalIcon }}
            />
          ) : (
            <ValueEditor schema={current} value={value} onChange={onChange} ctx={ctx} fixed={fixed} siblings={siblings} />
          )
        ) : value !== undefined ? (
          <p className="text-[11px] text-[var(--wf-ink-3)]">This value matches none of the kinds; pick one or edit it in JSON view.</p>
        ) : null}
      </div>
    </Composite>
  )
}

// ─── JSON schemas (tool parameters, structured output) ───────────────────────

function SchemaBuilder({ value, onChange, ctx, fixed }: EditorProps) {
  return (
    <Composite value={value} onChange={onChange} ctx={ctx} fixed={fixed}>
      {formBuilderCovers(value) ? (
        <FormBuilder value={value} onChange={onChange} readOnly={ctx.readOnly} />
      ) : (
        <p className="rounded-lg border border-dashed border-[var(--wf-line)] p-3 text-[11.5px] text-[var(--wf-ink-3)]">
          This schema uses keys the form builder does not draw ($ref, anyOf, ...). Edit it in the JSON view; its reference lists every key the builder understands.
        </p>
      )}
    </Composite>
  )
}

// ─── MCP tool arguments ──────────────────────────────────────────────────────

function ToolArgs({ value, onChange, ctx, fixed, siblings, bare }: EditorProps) {
  const t = useMcpTool(siblings?.server, siblings?.tool)
  const schema = t.info?.inputSchema && isObj(t.info.inputSchema) ? (t.info.inputSchema as JsonSchema) : null
  const problem = t.serverProblem ?? t.toolProblem ?? (t.toolsError ? "Could not reach the MCP server to read the tool's schema." : undefined)
  return (
    <div className="grid min-w-0 gap-1.5">
      {t.info?.description ? <p className="line-clamp-3 text-[11.5px] leading-snug text-[var(--wf-ink-2)]">{t.info.description}</p> : null}
      {t.loading ? <p className="text-[11px] text-[var(--wf-ink-3)]">Loading the tool's schema…</p> : null}
      {!schema && problem && !t.loading ? <p className="text-[11px] text-[var(--wf-ink-3)]">{problem} Add the arguments by hand.</p> : null}
      <Composite value={value} onChange={onChange} ctx={ctx} fixed={fixed} toolbar={schema ? <span className="text-[11px] text-[var(--wf-ink-3)]">From {t.tool}'s input schema</span> : null}>
        <ObjectEditor schema={schema ?? ANY_OBJECT} value={value} onChange={onChange} ctx={ctx} fixed={fixed} bare={bare} />
      </Composite>
    </div>
  )
}

// ─── Dispatch ────────────────────────────────────────────────────────────────

export function ValueEditor(props: EditorProps) {
  const s = props.schema ?? {}
  const fixed = !!(props.fixed || s["x-fixed"])
  const p = { ...props, fixed, noWholeExpr: !!(props.noWholeExpr || s["x-literal"]) }
  const { value, onChange, ctx, siblings } = p
  if (s.const !== undefined) return null
  switch (s["x-kind"]) {
    case "expression":
      return <BareExpression value={value} onChange={onChange} ctx={ctx} />
    case "template":
    case "textarea":
      return (
        <Leaf value={value} onChange={onChange} ctx={ctx} fixed={fixed} template>
          <TextInput value={value} onChange={onChange} ctx={ctx} multiline={s["x-kind"] === "textarea"} />
        </Leaf>
      )
    case "schema":
      return <SchemaBuilder {...p} />
    case "toolArgs":
      return <ToolArgs {...p} />
  }
  if (s.oneOf?.length) return <OneOfEditor {...p} schema={s} />
  if (s["x-source"]) {
    return (
      <Leaf value={value} onChange={onChange} ctx={ctx} fixed={fixed}>
        <SourcePicker schema={s} value={value} onChange={onChange} ctx={ctx} siblings={siblings} />
      </Leaf>
    )
  }
  if (s.enum) {
    return (
      <Leaf value={value} onChange={onChange} ctx={ctx} fixed={fixed}>
        <EnumSelect schema={s} value={value} onChange={onChange} ctx={ctx} />
      </Leaf>
    )
  }
  switch (schemaType(s)) {
    case "boolean":
      return (
        <Leaf value={value} onChange={onChange} ctx={ctx} fixed={fixed}>
          <div className="flex h-8 items-center">
            <Switch checked={value === undefined ? s.default === true : value === true} onCheckedChange={(v) => onChange(v)} disabled={ctx.readOnly} />
          </div>
        </Leaf>
      )
    case "number":
    case "integer":
      return (
        <Leaf value={value} onChange={onChange} ctx={ctx} fixed={fixed}>
          <NumberInput value={value} onChange={onChange} ctx={ctx} placeholder={s.default !== undefined ? String(s.default) : undefined} />
        </Leaf>
      )
    case "string":
      return (
        <Leaf value={value} onChange={onChange} ctx={ctx} fixed={fixed}>
          <TextInput value={value} onChange={onChange} ctx={ctx} placeholder={s.default !== undefined ? String(s.default) : p.placeholder} />
        </Leaf>
      )
    case "object":
      return (
        <Composite value={value} onChange={onChange} ctx={ctx} fixed={fixed || p.noWholeExpr}>
          <ObjectEditor {...p} schema={s} />
        </Composite>
      )
    case "array":
      return (
        <Composite value={value} onChange={onChange} ctx={ctx} fixed={fixed || p.noWholeExpr}>
          <ArrayEditor {...p} schema={s} />
        </Composite>
      )
    default:
      return <AnyEditor {...p} />
  }
}

/**
 * A JSON value with a Form view (built from `schema`, or free-form without
 * one) and a JSON view of the same value. Both edit `value` directly.
 */
export function SchemaValueEditor({
  schema,
  value,
  onChange,
  env,
  readOnly,
  placeholder,
  sourceLabel,
  siblings,
  selfId,
  fixed,
  itemScope,
  noWholeExpr,
  jsonComplete,
  minLines,
}: {
  schema?: JsonSchema | null
  value: unknown
  onChange: (v: unknown) => void
  env: CompletionEnv
  readOnly?: boolean
  placeholder?: string
  /** What the form is built from, e.g. "run-query input schema". */
  sourceLabel?: string
  siblings?: Record<string, unknown>
  selfId?: string
  fixed?: boolean
  itemScope?: (item: unknown) => ExprScope
  noWholeExpr?: boolean
  /** Completer for the JSON view (default: keys and enums of the schema). */
  jsonComplete?: Completer
  minLines?: number
}) {
  const [view, setView] = React.useState<"form" | "json">("form")
  const ctx = React.useMemo<FormCtx>(() => ({ env, readOnly, selfId }), [env, readOnly, selfId])
  // A schema field's JSON view documents the keys the form builder writes.
  const formRef = useWorkflowsMeta().data?.schemas?.formSchema
  const reference = schema?.["x-kind"] === "schema" && formRef ? formRef : schema
  const defaultComplete = React.useMemo(() => jsonCompleter(env, { schema: schema ?? undefined }), [env, schema])
  return (
    <div className="wf-form @container grid min-w-0 gap-2">
      <div className="flex min-h-7 items-center gap-2 text-[11px]">
        {sourceLabel ? <span className="wf-eyebrow min-w-0 text-[11px] [overflow-wrap:anywhere]">{sourceLabel}</span> : null}
        <ToggleGroup
          type="single"
          variant="outline"
          aria-label="View"
          value={view}
          onValueChange={(v) => v && setView(v as "form" | "json")}
          className="ml-auto gap-0.5 rounded-lg border border-[var(--wf-line)] bg-[var(--wf-panel-2)] p-0.5 shadow-none"
        >
          {(["form", "json"] as const).map((v) => (
            <ToggleGroupItem
              key={v}
              value={v}
              className="h-6 min-w-0 gap-1 rounded-md border-0 px-2 text-[11px] font-medium text-[var(--wf-ink-3)] shadow-none hover:bg-transparent hover:text-[var(--wf-ink)] data-[pressed]:bg-[var(--wf-panel)] data-[pressed]:text-[var(--wf-ink)] data-[pressed]:shadow-sm"
            >
              {v === "form" ? <ListIcon className="size-3" /> : <BracesIcon className="size-3" />}
              {v === "form" ? "Form" : "JSON"}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
      </div>
      {view === "form" && schema && !sourceLabel && (schema.description || schema["x-hint"]) ? <FieldGuide schema={{ description: schema.description, "x-hint": schema["x-hint"] }} /> : null}
      {view === "form" ? (
        <ValueEditor schema={schema ?? undefined} value={value} onChange={onChange} ctx={ctx} fixed={fixed} siblings={siblings} itemScope={itemScope} noWholeExpr={noWholeExpr} bare placeholder={placeholder} />
      ) : (
        <>
          {reference ? <JsonGuide schema={reference} readOnly={readOnly} onUse={onChange} /> : null}
          <JsonEditor value={value} onChange={onChange} placeholder={placeholder ?? (reference ? JSON.stringify(exampleOf(reference)) : undefined)} readOnly={readOnly} complete={jsonComplete ?? defaultComplete} minLines={minLines} />
          <Warnings items={fixed ? [] : lintValue(env, value)} />
        </>
      )}
    </div>
  )
}
