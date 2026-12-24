/* ── The form builder ──
   Edits a JSON Schema that describes a form (an Agent turn's or AI step's
   output, a manual trigger's input, the settings schema) as a form designer,
   not as nested rows of a schema:

   - **Fields**, left: one row per field in display order, with its type mark,
     title, name and a required star; drag (or the arrows) to reorder, add from a
     palette of field types.
   - **Inspector**, right: the selected field's settings in sections - Basics
     (title, name, type, required), Choices (for a choice), Rules (length,
     range, format, pattern, list size), Help (description, hint, examples,
     default). A group or list of groups opens its own fields one level in.
   - **Preview**: the form as somebody filling it sees it, from the same schema.

   The value is the schema itself; nothing is kept beside it. The keys it
   writes and what they mean are `server/src/signals/form-schema.ts`, which the
   JSON view shows as its reference. A schema using what this cannot draw
   ($ref, anyOf...) is left to the JSON view, untouched. */
import * as React from "react"
import {
  ArrowDownIcon,
  ArrowUpIcon,
  BracesIcon,
  CalendarIcon,
  CheckSquareIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  EyeIcon,
  GripVerticalIcon,
  HashIcon,
  ListIcon,
  ListTreeIcon,
  PlusIcon,
  SlidersHorizontalIcon,
  TextIcon,
  ToggleLeftIcon,
  Trash2Icon,
  type LucideIcon,
} from "lucide-react"

import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import { Textarea } from "@/components/ui/textarea"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import { cn } from "@/lib/utils"
import { Fold } from "@/components/ui/fold"
import type { JsonSchema } from "./meta"
import { fieldClass } from "./styles"
import { WfSelect } from "./wf-select"

type Kind = "text" | "longtext" | "choice" | "number" | "integer" | "boolean" | "date" | "list" | "group" | "groups"

/** The palette: what somebody means, mapped to the schema that says it. */
const KINDS: Array<{ kind: Kind; label: string; hint: string; icon: LucideIcon; make: () => JsonSchema }> = [
  { kind: "text", label: "Text", hint: "A short line", icon: TextIcon, make: () => ({ type: "string" }) },
  { kind: "longtext", label: "Long text", hint: "A paragraph", icon: TextIcon, make: () => ({ type: "string", maxLength: 2000 }) },
  { kind: "choice", label: "Choice", hint: "One of a list", icon: CheckSquareIcon, make: () => ({ type: "string", enum: ["option_a", "option_b"] }) },
  { kind: "number", label: "Number", hint: "Any number", icon: HashIcon, make: () => ({ type: "number" }) },
  { kind: "integer", label: "Whole number", hint: "Counts, scores", icon: HashIcon, make: () => ({ type: "integer" }) },
  { kind: "boolean", label: "Yes / no", hint: "A switch", icon: ToggleLeftIcon, make: () => ({ type: "boolean" }) },
  { kind: "date", label: "Date", hint: "A calendar day", icon: CalendarIcon, make: () => ({ type: "string", format: "date" }) },
  { kind: "list", label: "List", hint: "Several values", icon: ListIcon, make: () => ({ type: "array", items: { type: "string" } }) },
  { kind: "group", label: "Group", hint: "Fields inside a field", icon: BracesIcon, make: () => ({ type: "object", properties: {} }) },
  { kind: "groups", label: "List of groups", hint: "Rows of fields", icon: ListTreeIcon, make: () => ({ type: "array", items: { type: "object", properties: {} } }) },
]

function kindOf(s: JsonSchema): Kind {
  const t = typeof s.type === "string" ? s.type : "string"
  if (t === "string") return s.enum?.length ? "choice" : s.format === "date" || s.format === "date-time" ? "date" : (s.maxLength ?? 0) > 280 ? "longtext" : "text"
  if (t === "number" || t === "integer" || t === "boolean") return t
  if (t === "object") return "group"
  if (t === "array") return s.items?.type === "object" ? "groups" : "list"
  return "text"
}

const kindMeta = (k: Kind) => KINDS.find((x) => x.kind === k) ?? KINDS[0]

/** Keys this builder draws; anything else means the JSON view owns the schema. */
const KNOWN = new Set([
  "type", "title", "description", "properties", "required", "items", "enum", "default", "examples", "format", "pattern",
  "minLength", "maxLength", "minimum", "maximum", "minItems", "maxItems", "x-hint", "additionalProperties",
])

export function formBuilderCovers(s: unknown, depth = 0): boolean {
  if (s === undefined) return true
  if (!s || typeof s !== "object" || Array.isArray(s) || depth > 5) return false
  const o = s as JsonSchema & Record<string, unknown>
  if (Object.keys(o).some((k) => !KNOWN.has(k))) return false
  if (o.properties && !Object.values(o.properties).every((p) => formBuilderCovers(p, depth + 1))) return false
  if (o.items && !formBuilderCovers(o.items, depth + 1)) return false
  return true
}

const clean = (s: JsonSchema): JsonSchema => {
  const out: Record<string, unknown> = { ...s }
  for (const [k, v] of Object.entries(out)) {
    if (v === undefined || v === "" || (Array.isArray(v) && v.length === 0 && k !== "enum")) delete out[k]
  }
  return out as JsonSchema
}

const snake = (s: string) =>
  s
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 48)

const input = cn(fieldClass, "h-8 px-2.5 text-[13px] md:text-[13px]")

// ─── One group of fields: list + inspector + preview ─────────────────────────

function FieldsEditor({ schema, onChange, readOnly, crumbs, onBack }: { schema: JsonSchema; onChange: (s: JsonSchema) => void; readOnly?: boolean; crumbs: string[]; onBack?: () => void }) {
  const props = schema.properties ?? {}
  const required = schema.required ?? []
  const names = Object.keys(props)
  const [selected, setSelected] = React.useState<string | null>(names[0] ?? null)
  const [adding, setAdding] = React.useState(false)
  const [inside, setInside] = React.useState<string | null>(null)
  const [dragging, setDragging] = React.useState<string | null>(null)
  const current = selected && props[selected] ? selected : (names[0] ?? null)

  const write = (entries: Array<[string, JsonSchema]>, req = required) =>
    onChange(clean({ ...schema, type: "object", properties: Object.fromEntries(entries), required: req.filter((r) => entries.some(([k]) => k === r)) }))
  const entries = Object.entries(props) as Array<[string, JsonSchema]>

  const add = (k: Kind) => {
    const base = kindMeta(k).label
    let name = snake(base) || "field"
    for (let i = 2; name in props; i++) name = `${snake(base)}_${i}`
    write([...entries, [name, { ...kindMeta(k).make(), title: base }]])
    setSelected(name)
    setAdding(false)
  }
  const move = (name: string, to: number) => {
    const from = entries.findIndex(([k]) => k === name)
    if (from < 0 || to < 0 || to >= entries.length || from === to) return
    const next = [...entries]
    const [it] = next.splice(from, 1)
    next.splice(to, 0, it)
    write(next)
  }
  const update = (name: string, field: JsonSchema) => write(entries.map(([k, v]) => [k, k === name ? clean(field) : v]))
  const rename = (from: string, to: string) => {
    const n = snake(to)
    if (!n || n === from || n in props) return
    write(entries.map(([k, v]) => [k === from ? n : k, v]), required.map((r) => (r === from ? n : r)))
    setSelected(n)
  }
  const remove = (name: string) => {
    write(entries.filter(([k]) => k !== name))
    setSelected(null)
  }
  const setRequired = (name: string, on: boolean) => write(entries, on ? [...required, name] : required.filter((r) => r !== name))

  // A group (or list of groups) opens its own fields one level in.
  if (inside && props[inside]) {
    const f = props[inside]
    const groupOf = f.type === "array" ? (f.items ?? { type: "object", properties: {} }) : f
    return (
      <FieldsEditor
        schema={groupOf}
        readOnly={readOnly}
        crumbs={[...crumbs, f.title || inside]}
        onBack={() => setInside(null)}
        onChange={(g) => update(inside, f.type === "array" ? { ...f, items: g } : { ...g, title: f.title, description: f.description })}
      />
    )
  }

  const field = current ? props[current] : null
  const inspector = (where: "inline" | "side") =>
    field && current ? (
      <FieldInspector
        key={`${where}-${current}`}
        name={current}
        field={field}
        required={required.includes(current)}
        readOnly={readOnly}
        onChange={(f) => update(current, f)}
        onRename={(to) => rename(current, to)}
        onRequired={(on) => setRequired(current, on)}
        onRemove={() => remove(current)}
        onOpen={() => setInside(current)}
      />
    ) : null
  const rowAction = "grid size-6 place-items-center rounded-md text-[var(--wf-ink-3)] hover:bg-[var(--wf-panel-2)] hover:text-[var(--wf-ink)] focus-visible:outline-2 focus-visible:outline-[var(--wf-accent)] disabled:pointer-events-none disabled:opacity-30"
  return (
    <div className="grid gap-2">
      {crumbs.length > 0 ? (
        <nav aria-label="Group path" className="flex min-w-0 items-center gap-1 text-[11px] text-[var(--wf-ink-3)]">
          {onBack ? (
            <button type="button" onClick={onBack} className="inline-flex h-6 shrink-0 items-center gap-0.5 rounded-md border border-[var(--wf-line)] bg-[var(--wf-panel)] pr-2 pl-1 text-[var(--wf-ink-2)] hover:text-[var(--wf-ink)]">
              <ChevronLeftIcon className="size-3.5" /> Back
            </button>
          ) : null}
          <span className="min-w-0 truncate">
            {["Form", ...crumbs].map((c, i, all) => (
              <span key={i} className={i === all.length - 1 ? "font-medium text-[var(--wf-ink)]" : undefined}>
                {i ? " / " : ""}
                {c}
              </span>
            ))}
          </span>
        </nav>
      ) : null}
      <div className="grid min-w-0 items-start gap-2 @2xl:grid-cols-[minmax(0,15rem)_minmax(0,1fr)]">
        {/* Fields */}
        <div className="grid min-w-0 content-start gap-1.5">
          {entries.length === 0 ? (
            <div className="grid place-items-center gap-1 rounded-lg border border-dashed border-[var(--wf-line-strong)] px-3 py-6 text-center">
              <ListIcon className="size-4 text-[var(--wf-ink-3)]" />
              <p className="text-[12.5px] font-medium text-[var(--wf-ink)]">No fields yet</p>
              <p className="text-[11.5px] text-[var(--wf-ink-3)]">Add the first value this form collects.</p>
            </div>
          ) : (
            <ol className="grid overflow-hidden rounded-lg border border-[var(--wf-line)] bg-[var(--wf-panel)]">
              {entries.map(([name, f], i) => {
                const meta = kindMeta(kindOf(f))
                const on = name === current
                return (
                  <li
                    key={name}
                    draggable={!readOnly}
                    onDragStart={() => setDragging(name)}
                    onDragEnd={() => setDragging(null)}
                    onDragOver={(e) => {
                      if (!dragging || dragging === name) return
                      e.preventDefault()
                    }}
                    onDrop={() => {
                      if (dragging) move(dragging, i)
                      setDragging(null)
                    }}
                    className={cn("border-t border-[var(--wf-line)] first:border-t-0", dragging === name && "opacity-40")}
                  >
                    <div className={cn("group/row relative flex h-9 items-center gap-1.5 pr-1 pl-1.5 transition-colors", on ? "bg-[var(--wf-accent-soft)]/50" : "hover:bg-[var(--wf-panel-2)]/60")}>
                      {on ? <span aria-hidden className="absolute inset-y-1.5 left-0 w-0.5 rounded-full bg-[var(--wf-accent)]" /> : null}
                      {!readOnly ? <GripVerticalIcon aria-hidden className="size-3.5 shrink-0 cursor-grab text-[var(--wf-ink-3)] opacity-40 group-hover/row:opacity-100" /> : null}
                      <button
                        type="button"
                        aria-pressed={on}
                        onClick={() => setSelected(on ? null : name)}
                        className="flex h-full min-w-0 flex-1 items-center gap-2 rounded-md text-left focus-visible:outline-2 focus-visible:outline-[var(--wf-accent)]"
                      >
                        <meta.icon aria-hidden className={cn("size-3.5 shrink-0", on ? "text-[var(--wf-accent)]" : "text-[var(--wf-ink-3)]")} />
                        <span className="min-w-0 truncate text-[12.5px] font-medium text-[var(--wf-ink)]">{f.title || name}</span>
                        {required.includes(name) ? <span className="shrink-0 text-[var(--wf-accent)]" aria-label="required">*</span> : null}
                        <span className="wf-mono ml-auto min-w-0 shrink truncate pl-2 text-[10.5px] text-[var(--wf-ink-3)]">{name}</span>
                      </button>
                      {!readOnly ? (
                        <span className="flex shrink-0 opacity-0 group-focus-within/row:opacity-100 group-hover/row:opacity-100 [@media(hover:none)]:opacity-100">
                          <button type="button" aria-label={`Move ${name} up`} disabled={i === 0} onClick={() => move(name, i - 1)} className={rowAction}>
                            <ArrowUpIcon className="size-3" />
                          </button>
                          <button type="button" aria-label={`Move ${name} down`} disabled={i === entries.length - 1} onClick={() => move(name, i + 1)} className={rowAction}>
                            <ArrowDownIcon className="size-3" />
                          </button>
                        </span>
                      ) : null}
                    </div>
                    <Fold open={on}>{on ? <div className="border-t border-[var(--wf-line)] bg-[var(--wf-panel-2)]/30 p-1.5 @2xl:hidden">{inspector("inline")}</div> : null}</Fold>
                  </li>
                )
              })}
            </ol>
          )}
          {!readOnly ? (
            adding ? (
              <div
                role="group"
                aria-label="Field types"
                onKeyDown={(e) => e.key === "Escape" && setAdding(false)}
                className="grid grid-cols-2 gap-0.5 rounded-lg border border-[var(--wf-line)] bg-[var(--wf-panel)] p-1 @md:grid-cols-3 @2xl:grid-cols-2"
              >
                {KINDS.map((k, i) => (
                  <button
                    key={k.kind}
                    type="button"
                    autoFocus={i === 0}
                    onClick={() => add(k.kind)}
                    className="flex min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-left hover:bg-[var(--wf-panel-2)] focus-visible:bg-[var(--wf-panel-2)] focus-visible:outline-none"
                  >
                    <span className="grid size-6 shrink-0 place-items-center rounded-md bg-[var(--wf-panel-2)] text-[var(--wf-ink-2)]">
                      <k.icon className="size-3.5" />
                    </span>
                    <span className="min-w-0">
                      <span className="block truncate text-[12px] font-medium text-[var(--wf-ink)]">{k.label}</span>
                      <span className="block truncate text-[10.5px] text-[var(--wf-ink-3)]">{k.hint}</span>
                    </span>
                  </button>
                ))}
                <button type="button" onClick={() => setAdding(false)} className="col-span-full rounded-md py-1 text-[11px] text-[var(--wf-ink-3)] hover:text-[var(--wf-ink)]">
                  Cancel
                </button>
              </div>
            ) : (
              <button type="button" onClick={() => setAdding(true)} className="flex h-8 items-center justify-center gap-1 rounded-lg border border-dashed border-[var(--wf-line-strong)] text-[12px] text-[var(--wf-ink-2)] hover:border-[var(--wf-accent)] hover:text-[var(--wf-accent)] focus-visible:outline-2 focus-visible:outline-[var(--wf-accent)]">
                <PlusIcon className="size-3.5" /> Add field
              </button>
            )
          ) : null}
        </div>

        {/* Inspector (wide panels; narrow ones open it under the row) */}
        <div className="sticky top-2 hidden min-w-0 @2xl:block">
          {inspector("side") ?? <div className="grid place-items-center rounded-lg border border-dashed border-[var(--wf-line)] p-6 text-[11.5px] text-[var(--wf-ink-3)]">Select a field to edit it.</div>}
        </div>
      </div>
    </div>
  )
}

// ─── The selected field ──────────────────────────────────────────────────────

function Section({ title, children, fold, open }: { title: string; children: React.ReactNode; fold?: boolean; open?: boolean }) {
  const head = "text-[10.5px] font-semibold tracking-wider text-[var(--wf-ink-3)] uppercase"
  if (fold)
    return (
      <Collapsible defaultOpen={open} className="border-t border-[var(--wf-line)]">
        <CollapsibleTrigger className={cn(head, "group/sec flex w-full items-center gap-1 px-3 py-2.5 text-start select-none hover:text-[var(--wf-ink-2)]")}>
          <ChevronRightIcon aria-hidden className="size-3 transition-transform group-data-[panel-open]/sec:rotate-90" />
          {title}
        </CollapsibleTrigger>
        <CollapsibleContent className="grid gap-2.5 px-3 pb-3">{children}</CollapsibleContent>
      </Collapsible>
    )
  return (
    <section className="grid gap-2.5 border-t border-[var(--wf-line)] px-3 py-3">
      <h4 className={head}>{title}</h4>
      {children}
    </section>
  )
}

function Row({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <label className="grid gap-1">
      <span className="text-[11.5px] font-medium text-[var(--wf-ink-2)]">{label}</span>
      {children}
      {hint ? <span className="text-[10.5px] leading-snug text-[var(--wf-ink-3)]">{hint}</span> : null}
    </label>
  )
}

const num = (v: string): number | undefined => (v.trim() === "" || Number.isNaN(Number(v)) ? undefined : Number(v))

function FieldInspector({
  name,
  field,
  required,
  readOnly,
  onChange,
  onRename,
  onRequired,
  onRemove,
  onOpen,
}: {
  name: string
  field: JsonSchema
  required: boolean
  readOnly?: boolean
  onChange: (f: JsonSchema) => void
  onRename: (to: string) => void
  onRequired: (on: boolean) => void
  onRemove: () => void
  onOpen: () => void
}) {
  const kind = kindOf(field)
  const [nameDraft, setNameDraft] = React.useState(name)
  const set = (patch: Partial<JsonSchema> & Record<string, unknown>) => onChange({ ...field, ...patch } as JsonSchema)
  const changeKind = (k: Kind) => {
    const fresh = kindMeta(k).make()
    onChange(clean({ ...fresh, title: field.title, description: field.description, "x-hint": field["x-hint"] } as JsonSchema))
  }
  const isText = kind === "text" || kind === "longtext" || kind === "choice" || kind === "date"
  const isNum = kind === "number" || kind === "integer"
  const isList = kind === "list" || kind === "groups"
  const Icon = kindMeta(kind).icon
  const childCount = Object.keys((kind === "groups" ? field.items?.properties : field.properties) ?? {}).length

  return (
    <div className="grid min-w-0 content-start overflow-hidden rounded-lg border border-[var(--wf-line)] bg-[var(--wf-panel)] shadow-sm">
      <div className="flex items-center gap-2 px-3 py-2.5">
        <span className="grid size-7 shrink-0 place-items-center rounded-md bg-[var(--wf-accent-soft)]/60 text-[var(--wf-accent)]">
          <Icon aria-hidden className="size-3.5" />
        </span>
        <span className="grid min-w-0 flex-1">
          <span className="truncate text-[13px] font-semibold text-[var(--wf-ink)]">{field.title || name}</span>
          <span className="wf-mono truncate text-[10.5px] text-[var(--wf-ink-3)]">{name}</span>
        </span>
        <label className="flex shrink-0 items-center gap-1.5 text-[11.5px] text-[var(--wf-ink-2)]">
          Required
          <Switch checked={required} disabled={readOnly} onCheckedChange={(v) => onRequired(v === true)} aria-label="Required" />
        </label>
        {!readOnly ? (
          <button type="button" aria-label={`Remove ${name}`} onClick={onRemove} className="grid size-6 place-items-center rounded-md text-[var(--wf-ink-3)] hover:bg-[color-mix(in_oklch,var(--wf-bad)_12%,transparent)] hover:text-[var(--wf-bad)]">
            <Trash2Icon className="size-3.5" />
          </button>
        ) : null}
      </div>

      <Section title="Basics">
        <div className="grid gap-2 @md:grid-cols-2">
          <Row label="Label" hint="Shown above the input.">
            <Input className={input} value={field.title ?? ""} disabled={readOnly} placeholder="Customer email" onChange={(e) => set({ title: e.target.value || undefined })} />
          </Row>
          <Row label="Name" hint="What later steps read. snake_case.">
            <Input
              className={cn(input, "wf-mono")}
              value={nameDraft}
              disabled={readOnly}
              onChange={(e) => setNameDraft(e.target.value)}
              onBlur={() => {
                onRename(nameDraft)
                setNameDraft(name)
              }}
              onKeyDown={(e) => e.key === "Enter" && (e.currentTarget as HTMLInputElement).blur()}
            />
          </Row>
        </div>
        <div className="grid gap-2 @md:grid-cols-2">
          <Row label="Type" hint="Changing it resets the rules.">
            <WfSelect className={input} value={kind} disabled={readOnly} onChange={(v) => changeKind(v as Kind)} options={KINDS.map((k) => ({ value: k.kind, label: k.label }))} />
          </Row>
        </div>
      </Section>

      {kind === "choice" ? (
        <Section title="Choices">
          <ChoicesEditor values={(field.enum ?? []).map(String)} readOnly={readOnly} onChange={(vals) => set({ enum: vals })} />
        </Section>
      ) : null}

      {kind === "group" || kind === "groups" ? (
        <Section title={kind === "group" ? "Fields in this group" : "Fields in each row"}>
          <button type="button" onClick={onOpen} className="flex h-9 items-center justify-between rounded-md border border-[var(--wf-line)] bg-[var(--wf-panel-2)]/40 px-2.5 text-left hover:border-[var(--wf-accent)] focus-visible:outline-2 focus-visible:outline-[var(--wf-accent)]">
            <span className="text-[12px] text-[var(--wf-ink)]">{childCount ? `${childCount} field${childCount === 1 ? "" : "s"}` : "No fields yet"}</span>
            <span className="inline-flex items-center gap-0.5 text-[11.5px] font-medium text-[var(--wf-accent)]">Edit fields <ChevronRightIcon className="size-3.5" /></span>
          </button>
        </Section>
      ) : null}

      {kind === "list" ? (
        <Section title="Each item">
          <Row label="Item type">
            <WfSelect
              className={input}
              value={typeof field.items?.type === "string" ? field.items.type : "string"}
              disabled={readOnly}
              onChange={(v) => set({ items: { type: v } })}
              options={[
                { value: "string", label: "Text" },
                { value: "number", label: "Number" },
                { value: "integer", label: "Whole number" },
                { value: "boolean", label: "Yes / no" },
              ]}
            />
          </Row>
        </Section>
      ) : null}

      {isText || isNum || isList ? (
        <Section title="Rules" fold open={[field.minLength, field.maxLength, field.format, field.pattern, field.minimum, field.maximum, field.minItems].some((v) => v !== undefined)}>
          <div className="grid gap-2 @md:grid-cols-2">
            {isText && kind !== "choice" && kind !== "date" ? (
              <>
                <Row label="Min length">
                  <Input className={input} inputMode="numeric" value={field.minLength ?? ""} disabled={readOnly} onChange={(e) => set({ minLength: num(e.target.value) })} />
                </Row>
                <Row label="Max length">
                  <Input className={input} inputMode="numeric" value={field.maxLength ?? ""} disabled={readOnly} onChange={(e) => set({ maxLength: num(e.target.value) })} />
                </Row>
                <Row label="Format" hint="Picks the input: email, link, time...">
                  <WfSelect
                    className={input}
                    value={field.format ?? "none"}
                    disabled={readOnly}
                    onChange={(v) => set({ format: v === "none" ? undefined : v })}
                    options={[
                      { value: "none", label: "Any text" },
                      { value: "email", label: "Email" },
                      { value: "uri", label: "Link" },
                      { value: "date-time", label: "Date and time" },
                      { value: "time", label: "Time" },
                      { value: "uuid", label: "UUID" },
                    ]}
                  />
                </Row>
                <Row label="Pattern" hint="A regular expression to match.">
                  <Input className={cn(input, "wf-mono")} value={field.pattern ?? ""} disabled={readOnly} placeholder="^[A-Z]{3}-\d+$" onChange={(e) => set({ pattern: e.target.value || undefined })} />
                </Row>
              </>
            ) : null}
            {isNum ? (
              <>
                <Row label="Minimum">
                  <Input className={input} inputMode="decimal" value={field.minimum ?? ""} disabled={readOnly} onChange={(e) => set({ minimum: num(e.target.value) })} />
                </Row>
                <Row label="Maximum">
                  <Input className={input} inputMode="decimal" value={field.maximum ?? ""} disabled={readOnly} onChange={(e) => set({ maximum: num(e.target.value) })} />
                </Row>
              </>
            ) : null}
            {isList ? (
              <Row label="At least" hint="Fewest items.">
                <Input className={input} inputMode="numeric" value={field.minItems ?? ""} disabled={readOnly} onChange={(e) => set({ minItems: num(e.target.value) })} />
              </Row>
            ) : null}
          </div>
        </Section>
      ) : null}

      <Section title="Help and defaults" fold open={!!(field.description || field["x-hint"] || field.default !== undefined || field.examples?.length)}>
        <Row label="Description" hint="Shown under the label. A model filling the form reads it as the instruction.">
          <Textarea className={cn(fieldClass, "min-h-0 resize-none text-[13px] md:text-[13px]")} rows={2} value={field.description ?? ""} disabled={readOnly} placeholder="What to enter and why" onChange={(e) => set({ description: e.target.value || undefined })} />
        </Row>
        <Row label="Hint" hint="A how-to line with a bulb.">
          <Input className={input} value={field["x-hint"] ?? ""} disabled={readOnly} placeholder="Use the address on the invoice" onChange={(e) => set({ "x-hint": e.target.value || undefined })} />
        </Row>
        {kind !== "group" && kind !== "groups" ? (
          <div className="grid gap-2 @md:grid-cols-2">
            <Row label="Default" hint="Used when left empty.">
              <Input
                className={input}
                value={field.default === undefined ? "" : String(field.default)}
                disabled={readOnly}
                onChange={(e) => {
                  const v = e.target.value
                  set({ default: v === "" ? undefined : isNum ? num(v) : kind === "boolean" ? v === "true" : v })
                }}
              />
            </Row>
            <Row label="Examples" hint="Comma separated; shown as chips.">
              <Input
                className={input}
                value={(field.examples ?? []).map(String).join(", ")}
                disabled={readOnly}
                onChange={(e) => {
                  const parts = e.target.value.split(",").map((x) => x.trim()).filter(Boolean)
                  set({ examples: parts.length ? parts.map((p) => (isNum ? (num(p) ?? p) : p)) : undefined })
                }}
              />
            </Row>
          </div>
        ) : null}
      </Section>
    </div>
  )
}

function ChoicesEditor({ values, readOnly, onChange }: { values: string[]; readOnly?: boolean; onChange: (v: string[]) => void }) {
  const [draft, setDraft] = React.useState("")
  const add = () => {
    const v = draft.trim()
    if (!v || values.includes(v)) return
    onChange([...values, v])
    setDraft("")
  }
  return (
    <div className="grid gap-1.5">
      <div className="flex flex-wrap gap-1">
        {values.map((v) => (
          <span key={v} className="wf-mono inline-flex items-center gap-1 rounded-md border border-[var(--wf-line)] bg-[var(--wf-panel-2)] py-0.5 pr-0.5 pl-2 text-[11.5px] text-[var(--wf-ink)]">
            {v}
            {!readOnly ? (
              <button type="button" aria-label={`Remove ${v}`} onClick={() => onChange(values.filter((x) => x !== v))} className="grid size-4 place-items-center rounded text-[var(--wf-ink-3)] hover:text-[var(--wf-bad)]">
                <span aria-hidden>x</span>
              </button>
            ) : null}
          </span>
        ))}
        {values.length === 0 ? <span className="text-[11px] text-[var(--wf-ink-3)]">No choices yet.</span> : null}
      </div>
      {!readOnly ? (
        <div className="flex gap-1">
          <Input className={cn(input, "wf-mono")} value={draft} placeholder="Add a choice, Enter" onChange={(e) => setDraft(e.target.value)} onKeyDown={(e) => e.key === "Enter" && (e.preventDefault(), add())} />
        </div>
      ) : null}
      <p className="text-[10.5px] text-[var(--wf-ink-3)]">The exact value later steps match on, so a Switch can branch on it.</p>
    </div>
  )
}

// ─── Preview ─────────────────────────────────────────────────────────────────

function PreviewField({ name, f, required }: { name: string; f: JsonSchema; required: boolean }) {
  const kind = kindOf(f)
  const label = (
    <span className="flex items-center gap-1 text-[12px] font-medium text-[var(--wf-ink)]">
      {f.title || name}
      {required ? <span className="text-[var(--wf-accent)]">*</span> : null}
    </span>
  )
  const ex = f.examples?.[0] !== undefined ? String(f.examples[0]) : undefined
  let control: React.ReactNode
  if (kind === "boolean") control = <Switch checked={f.default === true} disabled />
  else if (kind === "choice")
    control = (
      <div className="flex flex-wrap gap-1">
        {(f.enum ?? []).map((v) => (
          <span key={String(v)} className={cn("rounded-md border px-2 py-0.5 text-[11.5px]", f.default === v ? "border-[var(--wf-accent)] text-[var(--wf-accent)]" : "border-[var(--wf-line)] text-[var(--wf-ink-2)]")}>
            {String(v)}
          </span>
        ))}
      </div>
    )
  else if (kind === "longtext") control = <Textarea className={cn(fieldClass, "min-h-0 resize-none text-[12.5px]")} rows={2} disabled placeholder={ex} />
  else if (kind === "group" || kind === "groups")
    control = (
      <div className="grid gap-2 rounded-md border border-[var(--wf-line)] p-2">
        <PreviewFields schema={(kind === "groups" ? f.items : f) ?? {}} />
      </div>
    )
  else if (kind === "list") control = <Input className={input} disabled placeholder={ex ? `${ex}, ...` : "One per line"} />
  else control = <Input className={input} disabled placeholder={ex ?? (f.format === "date" ? "YYYY-MM-DD" : undefined)} />
  return (
    <div className="grid gap-1">
      {label}
      {f.description ? <span className="text-[11px] text-[var(--wf-ink-3)]">{f.description}</span> : null}
      {control}
    </div>
  )
}

function PreviewFields({ schema }: { schema: JsonSchema }) {
  const entries = Object.entries(schema.properties ?? {})
  if (!entries.length) return <p className="text-[11px] text-[var(--wf-ink-3)]">No fields.</p>
  return (
    <>
      {entries.map(([k, f]) => (
        <PreviewField key={k} name={k} f={f} required={(schema.required ?? []).includes(k)} />
      ))}
    </>
  )
}

// ─── Entry ───────────────────────────────────────────────────────────────────

export function FormBuilder({ value, onChange, readOnly }: { value: unknown; onChange: (v: unknown) => void; readOnly?: boolean }) {
  const root: JsonSchema = value && typeof value === "object" && !Array.isArray(value) ? (value as JsonSchema) : { type: "object", properties: {} }
  const [preview, setPreview] = React.useState(false)
  const count = Object.keys(root.properties ?? {}).length
  return (
    <div className="@container grid gap-2 rounded-xl border border-[var(--wf-line)] bg-[var(--wf-panel-2)]/30 p-2">
      <div className="flex items-center gap-2 px-1">
        <span className="text-[11.5px] font-medium text-[var(--wf-ink-2)]">
          {count} field{count === 1 ? "" : "s"}
        </span>
        <div className="ml-auto flex gap-0.5 rounded-lg border border-[var(--wf-line)] bg-[var(--wf-panel)] p-0.5">
          <button type="button" onClick={() => setPreview(false)} className={cn("flex h-6 items-center gap-1 rounded-md px-2 text-[11px]", !preview ? "bg-[var(--wf-panel-2)] text-[var(--wf-ink)]" : "text-[var(--wf-ink-3)]")}>
            <SlidersHorizontalIcon className="size-3" /> Build
          </button>
          <button type="button" onClick={() => setPreview(true)} className={cn("flex h-6 items-center gap-1 rounded-md px-2 text-[11px]", preview ? "bg-[var(--wf-panel-2)] text-[var(--wf-ink)]" : "text-[var(--wf-ink-3)]")}>
            <EyeIcon className="size-3" /> Preview
          </button>
        </div>
      </div>
      {preview ? (
        <div className="grid gap-3 rounded-lg border border-[var(--wf-line)] bg-[var(--wf-panel)] p-3">
          <PreviewFields schema={root} />
        </div>
      ) : (
        <FieldsEditor schema={root} onChange={onChange} readOnly={readOnly} crumbs={[]} />
      )}
    </div>
  )
}
