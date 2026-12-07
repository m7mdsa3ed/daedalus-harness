import { ArrowDownIcon, ArrowUpIcon, PlusIcon, Trash2Icon } from "lucide-react"
import { Button } from "./ui-compat"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import { useWorkflowEditor } from "./editor-context"
import { WfSelect } from "./wf-select"
import { fieldClass, quietButtonClass } from "./styles"
import { cn } from "@/lib/utils"

/*
 * Form editors for a step's schedule fields (FieldSpec.editor "cadence" and
 * "schedulePolicy"). When the field points at a setting (=settings.followUps),
 * the form edits that setting in the draft, so the step and the Settings panel
 * stay one source. A literal value is edited in place.
 */

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v)

/** "settings.followUps" from "=settings.followUps" (a plain path, nothing else), else null. */
function settingsKeyOf(value: unknown): string | null {
  const m = typeof value === "string" ? /^=\s*settings\.([A-Za-z_][\w]*)\s*$/.exec(value) : null
  return m ? m[1] : null
}

/** Read and write the value a field holds: the setting it points at, or the literal. */
function useBoundValue(value: unknown, onChange: (v: unknown) => void) {
  const editor = useWorkflowEditor()
  const key = settingsKeyOf(value)
  if (key) {
    const write = editor.setSettings
    return {
      source: `settings.${key}`,
      current: editor.settings[key],
      set: write ? (next: unknown) => write({ ...editor.settings, [key]: next }) : null,
    }
  }
  if (typeof value === "string" && value.startsWith("=")) return { source: "expression", current: undefined, set: null }
  return { source: null, current: value, set: onChange }
}

// ─── Cadence rows ────────────────────────────────────────────────────────────

type Unit = "minutes" | "hours" | "days"
const UNITS: Array<{ value: Unit; label: string }> = [
  { value: "minutes", label: "minutes" },
  { value: "hours", label: "hours" },
  { value: "days", label: "days" },
]

type Item = Record<string, unknown> & { when?: Record<string, unknown>; prompt?: string }

/** An offset rule as amount + unit (the largest whole unit), or null for other rules. */
function delayOf(item: Item): { amount: number; unit: Unit } | null {
  const w = item.when
  if (!isObj(w) || w.kind !== "offset") return null
  const minutes = Number(w.minutes ?? 0) + Number(w.hours ?? 0) * 60 + Number(w.days ?? 0) * 1440
  if (!Number.isFinite(minutes)) return null
  if (minutes > 0 && minutes % 1440 === 0) return { amount: minutes / 1440, unit: "days" }
  if (minutes > 0 && minutes % 60 === 0) return { amount: minutes / 60, unit: "hours" }
  return { amount: minutes, unit: "minutes" }
}

function withDelay(item: Item, amount: number, unit: Unit): Item {
  const keep = isObj(item.when) ? Object.fromEntries(Object.entries(item.when).filter(([k]) => !["kind", "minutes", "hours", "days"].includes(k))) : {}
  return { ...item, when: { ...keep, kind: "offset", [unit]: amount } }
}

function fmtDelay(item: Item): string {
  const d = delayOf(item)
  if (!d) return "custom rule"
  return `${d.amount} ${d.amount === 1 ? d.unit.replace(/s$/, "") : d.unit}`
}

export function CadenceEditor({ value, onChange, readOnly }: { value: unknown; onChange: (v: unknown) => void; readOnly?: boolean }) {
  const bound = useBoundValue(value, onChange)
  const items: Item[] = Array.isArray(bound.current) ? (bound.current as Item[]) : []
  const editable = !readOnly && !!bound.set
  const write = (next: Item[]) => bound.set?.(next)
  const move = (i: number, by: number) => {
    const next = [...items]
    const [it] = next.splice(i, 1)
    next.splice(i + by, 0, it)
    write(next)
  }
  if (bound.source === "expression") {
    return <p className="text-xs text-[var(--wf-ink-3)]">Computed by an expression; switch to a setting (e.g. <span className="wf-mono">=settings.followUps</span>) to edit the list here.</p>
  }
  return (
    <div className="grid gap-2">
      {bound.source ? <p className="text-[11px] text-[var(--wf-ink-3)]">Edits <span className="wf-mono">{bound.source}</span> (saved with the workflow's settings).</p> : null}
      {items.length === 0 ? <p className="text-xs text-[var(--wf-ink-3)]">No follow-ups: nothing is planned unless the agent or a person schedules one.</p> : null}
      <ol className="grid gap-2">
        {items.map((item, i) => {
          const d = delayOf(item)
          return (
            <li key={i} className="grid gap-2 rounded-md border border-[var(--wf-line)] bg-[var(--wf-panel-2)] p-2">
              <div className="flex items-center gap-2">
                <span className="wf-mono flex size-5 shrink-0 items-center justify-center rounded-full bg-[var(--wf-panel)] text-[10.5px] text-[var(--wf-ink-3)]">{i + 1}</span>
                <span className="text-xs text-[var(--wf-ink-3)]">{i === 0 ? "after the reply, wait" : "then, if still quiet, wait"}</span>
                {d ? (
                  <>
                    <Input
                      type="number"
                      min={1}
                      inputMode="numeric"
                      aria-label={`Follow-up ${i + 1} delay`}
                      disabled={!editable}
                      className={cn(fieldClass, "h-8 w-20 px-2 tabular-nums")}
                      value={d.amount}
                      onChange={(e) => {
                        const n = Math.max(1, Math.floor(Number(e.target.value) || 1))
                        write(items.map((x, j) => (j === i ? withDelay(x, n, d.unit) : x)))
                      }}
                    />
                    <WfSelect
                      aria-label={`Follow-up ${i + 1} unit`}
                      className="h-8 w-28"
                      disabled={!editable}
                      value={d.unit}
                      onChange={(u) => write(items.map((x, j) => (j === i ? withDelay(x, d.amount, u as Unit) : x)))}
                      options={UNITS}
                    />
                  </>
                ) : (
                  <span className="wf-mono text-xs text-[var(--wf-ink-3)]" title={JSON.stringify(item.when)}>
                    custom rule (edit in Settings)
                  </span>
                )}
                {editable ? (
                  <span className="ml-auto flex gap-0.5">
                    <Button type="button" variant="ghost" size="icon-sm" aria-label="Move up" className={cn(quietButtonClass, "size-7")} disabled={i === 0} onClick={() => move(i, -1)}>
                      <ArrowUpIcon className="size-3.5" />
                    </Button>
                    <Button type="button" variant="ghost" size="icon-sm" aria-label="Move down" className={cn(quietButtonClass, "size-7")} disabled={i === items.length - 1} onClick={() => move(i, 1)}>
                      <ArrowDownIcon className="size-3.5" />
                    </Button>
                    <Button type="button" variant="ghost" size="icon-sm" aria-label="Remove follow-up" className={cn(quietButtonClass, "size-7 hover:text-[var(--wf-bad)]")} onClick={() => write(items.filter((_, j) => j !== i))}>
                      <Trash2Icon className="size-3.5" />
                    </Button>
                  </span>
                ) : null}
              </div>
              <Textarea
                aria-label={`Follow-up ${i + 1} message instructions`}
                disabled={!editable}
                rows={2}
                className={cn(fieldClass, "min-h-0 text-xs")}
                placeholder="What the agent should write, e.g. a short friendly check-in"
                value={typeof item.prompt === "string" ? item.prompt : ""}
                onChange={(e) => write(items.map((x, j) => (j === i ? { ...x, prompt: e.target.value } : x)))}
              />
            </li>
          )
        })}
      </ol>
      {editable ? (
        <Button
          type="button"
          variant="outline"
          size="sm"
          className={cn(fieldClass, "justify-start gap-2")}
          onClick={() => write([...items, withDelay({ prompt: "The customer has not replied. Write one short, friendly follow-up. Do not repeat earlier messages." }, 1, "days")])}
        >
          <PlusIcon className="size-3.5" /> Add follow-up
        </Button>
      ) : null}
      {items.length > 1 ? (
        <p className="text-[11px] text-[var(--wf-ink-3)]">
          Timeline if the customer stays quiet: {items.map(fmtDelay).join(" → ")}. A customer message restarts it from 1.
        </p>
      ) : null}
    </div>
  )
}

// ─── Rules (schedule policy) ─────────────────────────────────────────────────

type Policy = Record<string, unknown> & {
  window?: { start?: string; end?: string; days?: number[] }
  tz?: string
  maxPerDay?: number
  minDelayMinutes?: number
  maxDelayMinutes?: number
  channelWindowHours?: number
  optOutActions?: string[]
}

const DAYS = [
  { n: 1, label: "Mon" },
  { n: 2, label: "Tue" },
  { n: 3, label: "Wed" },
  { n: 4, label: "Thu" },
  { n: 5, label: "Fri" },
  { n: 6, label: "Sat" },
  { n: 7, label: "Sun" },
]

/** A copy without keys set to undefined, so a cleared field leaves no trace in the setting. */
function prune(p: Policy): Policy {
  return Object.fromEntries(Object.entries(p).filter(([, v]) => v !== undefined)) as Policy
}

function NumberRow({ label, hint, value, onChange, disabled, unit }: { label: string; hint: string; value: number | undefined; onChange: (v: number | undefined) => void; disabled: boolean; unit: string }) {
  return (
    <Label className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-0.5 font-normal">
      <span className="text-[13px] font-medium">{label}</span>
      <span className="flex items-center gap-1.5">
        <Input
          type="number"
          min={0}
          inputMode="numeric"
          disabled={disabled}
          className={cn(fieldClass, "h-8 w-20 px-2 tabular-nums")}
          placeholder="off"
          value={value ?? ""}
          onChange={(e) => onChange(e.target.value === "" ? undefined : Math.max(0, Math.floor(Number(e.target.value) || 0)))}
        />
        <span className="w-12 text-xs text-[var(--wf-ink-3)]">{unit}</span>
      </span>
      <span className="col-span-2 text-[11px] text-[var(--wf-ink-3)]">{hint}</span>
    </Label>
  )
}

export function SchedulePolicyEditor({ value, onChange, readOnly }: { value: unknown; onChange: (v: unknown) => void; readOnly?: boolean }) {
  const bound = useBoundValue(value, onChange)
  const policy: Policy = isObj(bound.current) ? (bound.current as Policy) : {}
  const editable = !readOnly && !!bound.set
  const write = (next: Policy) => bound.set?.(prune(next))
  const window = policy.window
  const quiet = !!window
  if (bound.source === "expression") {
    return <p className="text-xs text-[var(--wf-ink-3)]">Computed by an expression; switch to a setting (e.g. <span className="wf-mono">=settings.schedulePolicy</span>) to edit the rules here.</p>
  }
  return (
    <div className="grid gap-3">
      {bound.source ? <p className="text-[11px] text-[var(--wf-ink-3)]">Edits <span className="wf-mono">{bound.source}</span>.</p> : null}
      <div className="grid gap-2 rounded-md border border-[var(--wf-line)] bg-[var(--wf-panel-2)] p-2">
        <label className="flex items-center gap-2 text-[13px] font-medium">
          <input
            type="checkbox"
            className="size-3.5 accent-[var(--wf-accent)]"
            disabled={!editable}
            checked={quiet}
            onChange={(e) => write({ ...policy, window: e.target.checked ? { start: "09:00", end: "21:00" } : undefined, tz: e.target.checked ? (policy.tz ?? "Africa/Cairo") : policy.tz })}
          />
          Only send between
        </label>
        {quiet ? (
          <>
            <div className="flex flex-wrap items-center gap-2">
              <Input type="time" aria-label="From" disabled={!editable} className={cn(fieldClass, "h-8 w-28 px-2 tabular-nums")} value={window?.start ?? ""} onChange={(e) => write({ ...policy, window: { ...window, start: e.target.value } })} />
              <span className="text-xs text-[var(--wf-ink-3)]">and</span>
              <Input type="time" aria-label="To" disabled={!editable} className={cn(fieldClass, "h-8 w-28 px-2 tabular-nums")} value={window?.end ?? ""} onChange={(e) => write({ ...policy, window: { ...window, end: e.target.value } })} />
              <Input
                aria-label="Timezone"
                disabled={!editable}
                className={cn(fieldClass, "h-8 min-w-36 flex-1 px-2")}
                placeholder="contact's timezone"
                value={policy.tz ?? ""}
                onChange={(e) => write({ ...policy, tz: e.target.value.trim() || undefined })}
              />
            </div>
            <div className="flex flex-wrap gap-1">
              {DAYS.map((d) => {
                const days = window?.days
                const on = !days || days.includes(d.n)
                return (
                  <button
                    key={d.n}
                    type="button"
                    disabled={!editable}
                    aria-pressed={on}
                    onClick={() => {
                      const current = days ?? DAYS.map((x) => x.n)
                      const next = on ? current.filter((n) => n !== d.n) : [...current, d.n].sort()
                      write({ ...policy, window: { ...window, days: next.length === 7 ? undefined : next } })
                    }}
                    className={cn(
                      "rounded-md border px-2 py-0.5 text-[11px] transition-colors",
                      on ? "border-[var(--wf-accent)] bg-[color-mix(in_oklch,var(--wf-accent)_12%,transparent)] text-[var(--wf-ink)]" : "border-[var(--wf-line)] text-[var(--wf-ink-3)]",
                    )}
                  >
                    {d.label}
                  </button>
                )
              })}
            </div>
            <p className="text-[11px] text-[var(--wf-ink-3)]">A follow-up due outside these hours moves to the next opening. Empty timezone: each contact's own (country, then phone).</p>
          </>
        ) : (
          <p className="text-[11px] text-[var(--wf-ink-3)]">Follow-ups go out at any hour.</p>
        )}
      </div>
      <NumberRow label="Most per day" unit="per day" hint="Per contact, in their local day. More are skipped." value={policy.maxPerDay} disabled={!editable} onChange={(v) => write({ ...policy, maxPerDay: v })} />
      <NumberRow label="Channel window" unit="hours" hint="WhatsApp Cloud API: only within this many hours of the customer's last message (24 by WhatsApp's rules)." value={policy.channelWindowHours} disabled={!editable} onChange={(v) => write({ ...policy, channelWindowHours: v })} />
      <NumberRow label="Furthest ahead" unit="days" hint="A follow-up due later than this is skipped." value={policy.maxDelayMinutes === undefined ? undefined : Math.round(policy.maxDelayMinutes / 1440)} disabled={!editable} onChange={(v) => write({ ...policy, maxDelayMinutes: v === undefined ? undefined : v * 1440 })} />
      <label className="flex items-center gap-2 text-[13px]">
        <input
          type="checkbox"
          className="size-3.5 accent-[var(--wf-accent)]"
          disabled={!editable}
          checked={(policy.optOutActions ?? []).includes("follow_up")}
          onChange={(e) => {
            const rest = (policy.optOutActions ?? []).filter((a) => a !== "follow_up")
            write({ ...policy, optOutActions: e.target.checked ? [...rest, "follow_up"] : rest.length ? rest : undefined })
          }}
        />
        Respect opt-out and blocked sessions
      </label>
    </div>
  )
}
