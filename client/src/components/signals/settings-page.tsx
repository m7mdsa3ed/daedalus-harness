/* ── /signals/<id>/settings — a signal's settings, as a settings page ──
   A signal's settings are the values its expressions read as `settings.*`:
   subjects, thresholds, a calendar. They change far more often than the graph
   does, and they are edited by a person who has no business opening a canvas.

   ── Why this does not use the builder's form ──
   It used to. `settingsSchema` is a JSON Schema, and the vendored builder draws
   one through `SchemaValueEditor` — a recursive form built for *building* a
   schema, with a form/JSON toggle, an expression-mode switch, a field guide and
   fold-out inspections. On a page whose whole job is "add a subject", that is a
   machine for authoring schemas pointed at someone authoring a list. So this
   page reads the same schema and draws each field as the thing it is: a line
   list is rows, a sentence is a textarea, a count is a number, a choice is a
   select. The schema still decides — the page invents no fields and no titles
   — but nothing here looks like the builder, and nothing here can edit a graph.

   ── Where the unspecified fields go ──
   A schema with no `properties` is free-form; those keys are drawn as text rows
   so a signal without a schema is still editable rather than a JSON box. A key
   inside the schema that no field type covers is drawn as a one-line text
   field, not dropped: this page must never lose a value the server holds.

   ── Draft and live, kept honest ──
   Runs read their *version's* settings, not the draft's. So Save writes the
   draft and publish is its own act; when the two differ the page says so
   instead of showing a saved-looking form over a live run reading old values. */
import * as React from "react"
import { Link, useParams } from "react-router"
import { CloudUploadIcon, HashIcon, ListIcon, PlusIcon, Settings2Icon, SparklesIcon, Trash2Icon, TypeIcon } from "lucide-react"

import { ErrorNote } from "@/components/error-note"
import { Notice } from "@/components/notice"
import { Button } from "@/components/ui/busy-button"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import { Textarea } from "@/components/ui/textarea"
import { CARD, FormActions, PageHeader, Section, StatStrip, StatusBadge } from "@/components/settings/primitives"
import { blankLine, duplicateLines, linesFromStrings, stringsFromLines, type LineRow } from "@/lib/settings-lines"
import { useSignal, type SignalDefinition, type ValidationIssue } from "@/lib/queries/signals"
import { useFeature } from "@/lib/queries/surfaces"
import { captureError, inlineFromQuery, type InlineError } from "@/lib/errors"
import { api, type ServerSettings } from "@/lib/settings"
import { useServer } from "@/lib/server-context"
import { useInvalidate } from "@/lib/queries/helpers"
import { signalsKey } from "@/lib/queries/keys"
import { toast } from "@/lib/toast"
import { cn } from "@/lib/utils"
import { signalPath } from "./status"

type Values = Record<string, unknown>
type SaveAnswer = { signal: unknown; issues?: ValidationIssue[]; version?: { id: string; version: number }; warnings?: ValidationIssue[] }

async function postSettings(server: ServerSettings, id: string, body: Values): Promise<SaveAnswer> {
  return api<SaveAnswer>(server, `/api/signals/${encodeURIComponent(id)}/settings`, { method: "POST", body: JSON.stringify(body) })
}

/** The server's 422 body, as the issues a form can draw: `{details: ValidationIssue[]}`. */
function refusedIssues(err: unknown, context: string): InlineError | null {
  const base = captureError(err, context)
  const details = (err as { details?: unknown } | null)?.details
  if (!base) return null
  if (Array.isArray(details)) {
    const messages = (details as ValidationIssue[]).filter((d) => d && typeof d.message === "string").map((d) => d.message)
    if (messages.length > 0) return { ...base, title: context, detail: messages.join("\n"), text: [context, ...messages].join("\n") }
  }
  return base
}

/** One property of a settings schema, as the control it describes. */
type FieldKind = "lines" | "text" | "number" | "boolean" | "choice" | "object"

function kindOf(schema: Record<string, unknown> | undefined): FieldKind {
  if (!schema) return "text"
  const type = Array.isArray(schema.type) ? schema.type[0] : schema.type
  if (type === "array" && (schema.items as { type?: string } | undefined)?.type === "string") return "lines"
  if (type === "boolean") return "boolean"
  if (type === "number" || type === "integer") return "number"
  if (Array.isArray(schema.enum)) return "choice"
  if (type === "object") return "object"
  return "text"
}

const asRecord = (v: unknown): Values => (v && typeof v === "object" && !Array.isArray(v) ? (v as Values) : {})

export function SignalSettingsPage() {
  const { signalId = "" } = useParams()
  const supported = useFeature("signals")
  const query = useSignal(signalId)
  if (!supported) return null
  if (query.isPending)
    return (
      <Section>
        <p className="text-sm text-muted-foreground">Reading the signal…</p>
      </Section>
    )
  const error = inlineFromQuery(query.error, "Couldn't read the signal")
  if (error || !query.data)
    return (
      <Section>
        <ErrorNote error={error ?? { title: "Signal not found", kind: "http", text: "No signal answers to this id." }} onRetry={() => void query.refetch()} />
      </Section>
    )
  return <SettingsBody key={signalId} detail={query.data} />
}

function SettingsBody({ detail }: { detail: NonNullable<ReturnType<typeof useSignal>["data"]> }) {
  const signal = detail.signal
  const server = useServer()
  const invalidate = useInvalidate()
  const schema = asRecord((signal.draft as SignalDefinition).settingsSchema)
  const properties = React.useMemo(() => asRecord(schema.properties) as Record<string, Record<string, unknown>>, [schema])
  const required = React.useMemo(
    () => new Set(Array.isArray(schema.required) ? (schema.required as string[]) : []),
    [schema.required],
  )
  const declared = Object.keys(properties)
  const free = declared.length === 0
  const [values, setValues] = React.useState<Values>(() => ({ ...(signal.settings ?? {}) }))
  const [error, setError] = React.useState<InlineError | null>(null)
  const [busy, setBusy] = React.useState<null | "save" | "publish">(null)

  const live = detail.liveSettings
  // The version new runs read: the active one, named by the version list.
  const activeVersion = detail.versions.find((v) => v.id === signal.activeVersionId)?.version ?? null
  const dirty = React.useMemo(() => JSON.stringify(values) !== JSON.stringify(signal.settings ?? {}), [values, signal.settings])
  const unpublished = live !== null && JSON.stringify(values) !== JSON.stringify(live)
  // Free-form keys the schema does not name, so they get rows too rather than
  // vanishing on the next save.
  const extra = React.useMemo(() => (free ? [] : Object.keys(values).filter((k) => !declared.includes(k))), [free, values, declared])

  const set = (key: string, next: unknown) => setValues((current) => ({ ...current, [key]: next }))
  const drop = (key: string) =>
    setValues((current) => {
      const next = { ...current }
      delete next[key]
      return next
    })

  const save = async (publish: boolean) => {
    setBusy(publish ? "publish" : "save")
    setError(null)
    try {
      const answer = await postSettings(server, signal.id, { settings: values, ...(publish ? { publish: true, note: "settings" } : {}) })
      await invalidate(signalsKey(server))
      const failed = (answer.issues ?? answer.warnings ?? []).filter((i) => i.level === "error")
      if (failed.length > 0) {
        setError({ title: failed.map((i) => i.message).join("; "), kind: "http", text: failed.map((i) => i.message).join("\n") })
        return
      }
      toast.success(publish ? `Published version ${answer.version?.version ?? ""}` : "Settings saved", {
        description: publish ? "New runs read them from now on." : "Publish to make them what new runs read.",
      })
    } catch (err) {
      setError(refusedIssues(err, publish ? "Couldn't publish the settings" : "Couldn't save the settings"))
    } finally {
      setBusy(null)
    }
  }

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault()
        void save(false)
      }}
    >
      <PageHeader
        meta={{
          title: `${signal.name} settings`,
          description: free
            ? "This signal declares no settings schema, so its values are free-form. Add them below as they are read: every expression sees them as settings.*."
            : "The values every expression reads as settings.*, drawn from the signal's settings schema. Change them here and publish; the graph stays as it is.",
          icon: Settings2Icon,
        }}
        facts={
          <span className="flex flex-wrap items-center gap-2">
            <StatusBadge tone={signal.status === "active" ? "ok" : signal.status === "paused" ? "warn" : "neutral"}>{signal.status}</StatusBadge>
            <span className="text-xs text-muted-foreground">{declared.length > 0 ? `${declared.length} setting${declared.length === 1 ? "" : "s"}` : "no schema"}</span>
            <Link to={signalPath(signal.id)} className="text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline">
              Open the builder
            </Link>
          </span>
        }
      />

      <StatStrip
        stats={[
          { label: "Published", value: live === null ? "Never" : activeVersion === null ? "Yes" : `v${activeVersion}`, hint: live === null ? "no run can start yet" : "what new runs read" },
          { label: "This draft", value: dirty ? "Edited" : "Saved", hint: dirty ? "unsaved changes" : "matches what the server holds", tone: dirty ? "warn" : undefined },
          { label: "In step", value: unpublished && live !== null ? "No" : "Yes", hint: unpublished && live !== null ? "publish to catch up" : "published settings match", tone: unpublished && live !== null ? "warn" : undefined },
        ]}
      />

      {error && (
        <div className="mb-6">
          <ErrorNote error={error} />
        </div>
      )}

      {declared.length > 0 && (
        <Section label="Settings" hint="Each field is drawn from its type in the signal's settings schema.">
          <div className={cn(CARD, "divide-y px-3 @panel-sm:px-5")}>
            {declared.map((key) => (
              <SettingField
                key={key}
                name={key}
                schema={properties[key]}
                required={required.has(key)}
                value={values[key]}
                onChange={(next) => set(key, next)}
              />
            ))}
          </div>
        </Section>
      )}

      {(free || extra.length > 0) && (
        <Section label={free ? "Values" : "Other values"} hint={free ? "Named values this signal reads. Add the ones its expressions use." : "Set outside the schema: kept so a save never drops them."}>
          <div className={cn(CARD, "divide-y px-3 @panel-sm:px-5")}>
            {(free ? Object.keys(values) : extra).map((key) => (
              <FreeValueRow key={key} name={key} value={values[key]} onChange={(next) => set(key, next)} onRemove={() => drop(key)} />
            ))}
            <AddValueRow taken={Object.keys(values)} onAdd={(name, value) => set(name, value)} />
          </div>
        </Section>
      )}

      {live !== null && unpublished && (
        <Section label="Published settings" hint="What runs started before the next publish read. Saving this page changes the draft only.">
          <div className={cn(CARD, "px-3 py-3 @panel-sm:px-5")}>
            <pre className="max-h-56 overflow-auto text-xs whitespace-pre-wrap text-muted-foreground">{JSON.stringify(live, null, 2)}</pre>
          </div>
        </Section>
      )}

      <FormActions
        busy={busy !== null}
        submitLabel={busy === "save" ? "Saving…" : "Save"}
        leading={
          <>
            <Button type="button" variant="outline" onClick={() => void save(true)} disabled={busy !== null || (!dirty && !unpublished)}>
              <CloudUploadIcon data-icon="inline-start" />
              {busy === "publish" ? "Publishing…" : "Save and publish"}
            </Button>
            {signal.status === "draft" && <span className="text-xs text-muted-foreground">This signal is a draft: publish it before any run reads these.</span>}
          </>
        }
      />
    </form>
  )
}

/** One declared setting: a label, its schema's own words, and the control its
    type asks for. */
function SettingField({
  name,
  schema,
  required,
  value,
  onChange,
}: {
  name: string
  schema: Record<string, unknown>
  required: boolean
  value: unknown
  onChange: (next: unknown) => void
}) {
  const kind = kindOf(schema)
  const title = typeof schema.title === "string" && schema.title ? schema.title : name
  const description = typeof schema.description === "string" ? schema.description : undefined
  const hint = typeof schema["x-hint"] === "string" ? (schema["x-hint"] as string) : undefined
  const Icon = kind === "lines" ? ListIcon : kind === "number" ? HashIcon : kind === "boolean" ? SparklesIcon : TypeIcon

  return (
    <div className="flex min-w-0 flex-col gap-2 py-4 @panel-sm:flex-row @panel-sm:items-start @panel-sm:gap-6">
      {/* The label column stays narrow and quiet: the setting's own words are the
          thing to read, and a title as loud as the control competes with it. */}
      <div className="min-w-0 @panel-sm:w-52 @panel-sm:shrink-0">
        <div className="flex items-center gap-1.5">
          <Icon className="size-3.5 shrink-0 text-muted-foreground" />
          <label htmlFor={`setting-${name}`} className="truncate text-sm font-medium">
            {title}
          </label>
          {required && <span className="text-destructive" aria-label="required">*</span>}
        </div>
        <p className="mt-1 font-mono text-[11px] break-all text-muted-foreground">settings.{name}</p>
      </div>
      <div className="min-w-0 flex-1">
        {kind === "lines" && <LinesControl id={`setting-${name}`} value={value} onChange={onChange} placeholder={description} />}
        {kind === "boolean" && (
          <div className="flex items-center gap-2">
            <Switch id={`setting-${name}`} checked={value === true} onCheckedChange={(on) => onChange(on)} />
            <span className="text-sm text-muted-foreground">{value === true ? "On" : "Off"}</span>
          </div>
        )}
        {kind === "number" && (
          <Input
            id={`setting-${name}`}
            type="number"
            inputMode="numeric"
            value={value === undefined || value === null ? "" : String(value)}
            onChange={(event) => onChange(event.target.value === "" ? undefined : Number(event.target.value))}
            className="max-w-40 tabular-nums"
          />
        )}
        {kind === "choice" && (
          <select
            id={`setting-${name}`}
            value={value === undefined || value === null ? "" : String(value)}
            onChange={(event) => onChange(event.target.value)}
            className="h-9 w-full max-w-72 rounded-md border bg-transparent px-2.5 text-sm"
          >
            <option value="">Not set</option>
            {(schema.enum as unknown[]).map((option) => (
              <option key={String(option)} value={String(option)}>
                {String(option)}
              </option>
            ))}
          </select>
        )}
        {kind === "object" && (
          /* An object has no shape the schema did not give it, so a small JSON
             box is the honest control rather than a maze of inferred fields. */
          <ObjectControl id={`setting-${name}`} value={value} onChange={onChange} />
        )}
        {kind === "text" && (
          <TextControl id={`setting-${name}`} value={value} onChange={onChange} long={(description?.length ?? 0) > 70} />
        )}
        {(description || hint) && <p className="mt-1.5 max-w-[68ch] text-xs text-muted-foreground">{description}{hint ? ` ${hint}` : ""}</p>}
      </div>
    </div>
  )
}

function TextControl({ id, value, onChange, long }: { id: string; value: unknown; onChange: (next: unknown) => void; long?: boolean }) {
  const text = typeof value === "string" ? value : value === undefined || value === null ? "" : JSON.stringify(value)
  if (long)
    return <Textarea id={id} value={text} onChange={(event) => onChange(event.target.value)} rows={3} className="max-w-[68ch] resize-y" />
  return <Input id={id} value={text} onChange={(event) => onChange(event.target.value)} className="max-w-[68ch]" />
}

function ObjectControl({ id, value, onChange }: { id: string; value: unknown; onChange: (next: unknown) => void }) {
  const text = JSON.stringify(value ?? {}, null, 2)
  const [draft, setDraft] = React.useState(text)
  const [bad, setBad] = React.useState(false)
  React.useEffect(() => setDraft(text), [text])
  return (
    <Textarea
      id={id}
      value={draft}
      rows={4}
      spellCheck={false}
      className={cn("max-w-[68ch] font-mono text-xs", bad && "border-destructive")}
      onChange={(event) => {
        setDraft(event.target.value)
        try {
          onChange(JSON.parse(event.target.value))
          setBad(false)
        } catch {
          // Left as typed: a half-written object is a moment, not a mistake yet.
          setBad(true)
        }
      }}
    />
  )
}

/** An `array` of strings: add, edit, remove. A duplicate is marked rather than
    silently collapsed, because a value that disappears is the list lying. */
function LinesControl({ id, value, onChange, placeholder }: { id: string; value: unknown; onChange: (next: unknown) => void; placeholder?: string }) {
  const [rows, setRows] = React.useState<LineRow[]>(() => linesFromStrings(value))
  // Re-seed when the server's value changes under us (a save, a refetch).
  const seen = React.useRef(JSON.stringify(value))
  React.useEffect(() => {
    const next = JSON.stringify(value)
    if (next === seen.current) return
    seen.current = next
    setRows(linesFromStrings(value))
  }, [value])

  const publish = (next: LineRow[]) => {
    setRows(next)
    const out = stringsFromLines(next)
    seen.current = JSON.stringify(out)
    onChange(out)
  }
  const dup = React.useMemo(() => duplicateLines(rows), [rows])

  return (
    <div className="grid gap-1.5" id={id}>
      {rows.length === 0 && <p className="text-sm text-muted-foreground">{placeholder ?? "Nothing yet."}</p>}
      {rows.map((row, index) => {
        const conflict = row.text.trim() !== "" && dup.has(row.text.trim())
        return (
          <div key={row.id} className="flex items-start gap-1.5">
            <span className="mt-2 w-5 shrink-0 text-right font-mono text-[11px] tabular-nums text-muted-foreground">{index + 1}</span>
            <Input
              value={row.text}
              aria-label={`Item ${index + 1}`}
              aria-invalid={conflict || undefined}
              className="min-w-0 flex-1"
              onChange={(event) => publish(rows.map((r) => (r.id === row.id ? { ...r, text: event.target.value } : r)))}
            />
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="shrink-0 pointer-coarse:size-11"
              aria-label={`Remove item ${index + 1}`}
              onClick={() => publish(rows.filter((r) => r.id !== row.id))}
            >
              <Trash2Icon className="size-4" />
            </Button>
          </div>
        )
      })}
      {rows.some((row) => dup.has(row.text.trim())) && <p className="pl-7 text-xs text-destructive">Two items are the same — both are kept.</p>}
      <div className="pl-7">
        <Button type="button" variant="outline" size="sm" className="pointer-coarse:h-11" onClick={() => setRows([...rows, blankLine()])}>
          <PlusIcon data-icon="inline-start" />
          Add
        </Button>
      </div>
    </div>
  )
}

/** A key the schema does not name: one row, removable. */
function FreeValueRow({ name, value, onChange, onRemove }: { name: string; value: unknown; onChange: (next: unknown) => void; onRemove: () => void }) {
  return (
    <div className="flex items-start gap-2 py-3">
      <div className="min-w-0 @panel-sm:w-52 @panel-sm:shrink-0">
        <p className="truncate font-mono text-sm">{name}</p>
        <p className="mt-0.5 font-mono text-[11px] text-muted-foreground">settings.{name}</p>
      </div>
      <Input
        value={typeof value === "string" ? value : value === undefined || value === null ? "" : JSON.stringify(value)}
        onChange={(event) => onChange(event.target.value)}
        aria-label={name}
        className="min-w-0 flex-1"
      />
      <Button type="button" variant="ghost" size="icon" className="shrink-0 pointer-coarse:size-11" aria-label={`Remove ${name}`} onClick={onRemove}>
        <Trash2Icon className="size-4" />
      </Button>
    </div>
  )
}

function AddValueRow({ taken, onAdd }: { taken: string[]; onAdd: (name: string, value: string) => void }) {
  const [name, setName] = React.useState("")
  const [value, setValue] = React.useState("")
  const clash = name.trim() !== "" && taken.includes(name.trim())
  const ok = name.trim() !== "" && !clash
  const add = () => {
    if (!ok) return
    onAdd(name.trim(), value)
    setName("")
    setValue("")
  }
  return (
    <div className="flex flex-wrap items-start gap-2 py-3">
      <Input
        value={name}
        onChange={(event) => setName(event.target.value)}
        placeholder="name"
        aria-label="New setting name"
        aria-invalid={clash || undefined}
        className="min-w-0 basis-40 font-mono"
        spellCheck={false}
      />
      <Input
        value={value}
        onChange={(event) => setValue(event.target.value)}
        placeholder="value"
        aria-label="New setting value"
        className="min-w-0 flex-1 basis-56"
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault()
            add()
          }
        }}
      />
      <Button type="button" variant="outline" size="sm" className="pointer-coarse:h-11" disabled={!ok} onClick={add}>
        <PlusIcon data-icon="inline-start" />
        Add
      </Button>
      {clash && <p className="basis-full text-xs text-destructive">A setting called {name.trim()} already exists.</p>}
    </div>
  )
}
