import * as React from "react"
import { SigmaIcon, TriangleAlertIcon, TypeIcon } from "lucide-react"
import { Button } from "./ui-compat"
import { Toggle } from "@/components/ui/toggle"
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui-compat"
import { CodeEditor, type CompletionResult } from "./CodeEditor"
import { toText } from "./completion"
import { textButtonClass } from "./styles"
import { cn } from "@/lib/utils"


type Complete = (text: string, caret: number) => CompletionResult | null

/** A small label with the app tooltip. */
export function Tip({ label, children }: { label: React.ReactNode; children: React.ReactElement }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent className="max-w-72">{label}</TooltipContent>
    </Tooltip>
  )
}

/** Toggle between a fixed value and an expression. `compact` is the icon-only form used inside nested forms. */
export function ModeToggle({ expr, onToggle, compact }: { expr: boolean; onToggle: () => void; compact?: boolean }) {
  return (
    <Tip label={expr ? "Use a fixed value" : "Use an expression (computed from state, settings, earlier steps)"}>
      <Toggle
        size="sm"
        pressed={expr}
        onPressedChange={() => onToggle()}
        aria-label={expr ? "Use a fixed value" : "Use an expression"}
        className={cn(
          "min-w-0 gap-1 rounded text-[10px] text-[var(--wf-ink-3)] hover:bg-transparent hover:text-[var(--wf-ink-2)] data-[state=on]:bg-[var(--wf-accent-soft)] data-[state=on]:text-[var(--wf-accent)]",
          compact ? "size-8 shrink-0 rounded-md border border-[var(--wf-line)] px-0" : "h-5 px-1.5",
        )}
      >
        {expr ? <SigmaIcon className="size-3" /> : <TypeIcon className="size-3" />}
        {compact ? null : expr ? "expr" : "fixed"}
      </Toggle>
    </Tip>
  )
}

/** One warning per line under a field. */
export function Warnings({ items }: { items: string[] }) {
  if (!items.length) return null
  return (
    <ul className="grid gap-0.5">
      {items.map((w) => (
        <li key={w} className="flex items-start gap-1.5 text-[11px] leading-snug text-[var(--wf-bad)]">
          <TriangleAlertIcon className="mt-px size-3 shrink-0" />
          <span>{w}</span>
        </li>
      ))}
    </ul>
  )
}

/** JSON value edited as text: keeps invalid text local, commits parsed values. */
export function JsonEditor({
  value,
  onChange,
  placeholder,
  minLines = 4,
  readOnly,
  complete,
}: {
  value: unknown
  onChange: (v: unknown) => void
  placeholder?: string
  minLines?: number
  readOnly?: boolean
  complete?: Complete
}) {
  const serialized = toText(value)
  const [text, setText] = React.useState(serialized)
  const [error, setError] = React.useState<string | null>(null)
  const [synced, setSynced] = React.useState(serialized)
  // Adopt outside changes (e.g. "Insert example", the form view) without fighting the user's typing.
  if (serialized !== synced) {
    setSynced(serialized)
    setText(serialized)
    setError(null)
  }
  const commit = (t: string) => {
    setText(t)
    const trimmed = t.trim()
    if (trimmed === "") {
      setError(null)
      setSynced("")
      onChange(undefined)
      return
    }
    if (trimmed.startsWith("=")) {
      setError(null)
      setSynced(trimmed)
      onChange(trimmed)
      return
    }
    try {
      const parsed: unknown = JSON.parse(t)
      setError(null)
      setSynced(JSON.stringify(parsed, null, 2))
      onChange(parsed)
    } catch (err) {
      setError(err instanceof Error ? err.message.replace(/^JSON\.parse: /, "") : "Invalid JSON")
    }
  }
  return (
    <div className="grid gap-1">
      <CodeEditor value={text} onChange={commit} language="json" placeholder={placeholder} minLines={minLines} invalid={!!error} readOnly={readOnly} complete={complete} />
      <div className="flex min-h-4 items-center justify-between text-[11px]">
        {error ? <span className="text-[var(--wf-bad)]">{error}</span> : <span className="text-[var(--wf-ink-3)]">JSON, or an expression starting with =</span>}
        {!readOnly && !error && text.trim() && !text.trim().startsWith("=") ? (
          <Button type="button" variant="ghost" size="xs" className={cn(textButtonClass, "text-[11px]")} onClick={() => commit(JSON.stringify(JSON.parse(text), null, 2))}>
            Format
          </Button>
        ) : null}
      </div>
    </div>
  )
}

/**
 * Single-line expression input; the stored value carries the leading `=`,
 * unless `bare` (values the engine always evaluates, like a trigger's when).
 */
/**
 * Lays out a one-line object or array literal one key per line so a long
 * expression reads like JSON. Only brackets outside strings and `{{ }}` are
 * touched, and text that already holds a newline is left as written.
 */
export function prettyExpression(src: string): string {
  if (src.includes("\n") || src.length < 60 || !/^[[{]/.test(src.trim())) return src
  let out = ""
  let depth = 0
  let quote: string | null = null
  for (let i = 0; i < src.length; i++) {
    const c = src[i]
    if (quote) {
      out += c
      if (c === "\\") out += src[++i] ?? ""
      else if (c === quote) quote = null
      continue
    }
    if (c === '"' || c === "'" || c === "`") {
      quote = c
      out += c
    } else if (c === "{" || c === "[") {
      depth++
      out += c + "\n" + "  ".repeat(depth)
      while (src[i + 1] === " ") i++
    } else if (c === "}" || c === "]") {
      depth = Math.max(0, depth - 1)
      out = out.replace(/\s+$/, "") + "\n" + "  ".repeat(depth) + c
    } else if (c === "," && depth > 0) {
      out += ",\n" + "  ".repeat(depth)
      while (src[i + 1] === " ") i++
    } else out += c
  }
  return out
}

export function ExpressionInput({ id, value, onChange, placeholder, readOnly, complete, bare }: { id?: string; value: unknown; onChange: (v: string | undefined) => void; placeholder?: string; readOnly?: boolean; complete?: Complete; bare?: boolean }) {
  const text = typeof value === "string" ? value.replace(/^=/, "") : toText(value)
  // Pretty-printed when a value arrives from outside; what the reader types is kept as typed.
  const [draft, setDraft] = React.useState(() => prettyExpression(text))
  const sent = React.useRef(text)
  if (text !== sent.current) {
    sent.current = text
    setDraft(prettyExpression(text))
  }
  return (
    <CodeEditor
      id={id}
      minLines={1}
      wrap
      maxHeight={260}
      language="expression"
      value={draft}
      onChange={(t) => {
        setDraft(t)
        sent.current = t
        onChange(t ? (bare ? t : `=${t}`) : undefined)
      }}
      placeholder={placeholder}
      readOnly={readOnly}
      complete={complete}
    />
  )
}
