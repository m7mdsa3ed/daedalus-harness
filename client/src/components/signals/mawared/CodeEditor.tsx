import * as React from "react"
import { createPortal } from "react-dom"
import { WrapTextIcon } from "lucide-react"
import { highlightTokens } from "@/lib/highlight"
import { cn } from "@/lib/utils"

export type CodeLanguage = "json" | "expression" | "javascript" | "text"

/** Expressions (`=...`, `{{ }}`) borrow the JavaScript grammar: same tokens. */
function grammarOf(language: CodeLanguage, value: string): string | undefined {
  if (language === "json") return value.trimStart().startsWith("=") ? "javascript" : "json"
  if (language === "expression" || language === "javascript") return "javascript"
  return undefined
}

const TEMPLATE = /(\{\{[\s\S]*?\}\})/g

function Highlighted({ code, language }: { code: string; language: CodeLanguage }) {
  // Templates inside plain text get the accent; everything else via highlight.js.
  if (language === "text") {
    const parts = code.split(TEMPLATE)
    return (
      <>
        {parts.map((p, i) =>
          i % 2 === 1 ? (
            <span key={i} className="wf-tpl">
              {p}
            </span>
          ) : (
            p
          ),
        )}
      </>
    )
  }
  const tokens = highlightTokens(code, grammarOf(language, code))
  if (!tokens) return <>{code}</>
  return (
    <>
      {tokens.map((t, i) =>
        t.className ? (
          <span key={i} className={t.className}>
            {t.text}
          </span>
        ) : (
          t.text
        ),
      )}
    </>
  )
}

export type CompletionItem = { label: string; insert: string; detail?: string; kind: string; doc?: string }
export type CompletionResult = { from: number; to: number; items: CompletionItem[] }

/** Viewport position of the caret, measured with an off-screen mirror of the textarea. */
function caretRect(el: HTMLTextAreaElement, pos: number): { left: number; top: number; bottom: number } {
  const cs = window.getComputedStyle(el)
  const mirror = document.createElement("div")
  for (const p of ["fontFamily", "fontSize", "fontWeight", "lineHeight", "letterSpacing", "paddingTop", "paddingLeft", "paddingRight", "borderTopWidth", "borderLeftWidth", "tabSize", "whiteSpace"] as const) {
    mirror.style[p] = cs[p]
  }
  Object.assign(mirror.style, { position: "fixed", visibility: "hidden", top: "0", left: "0", width: `${el.clientWidth}px`, overflow: "hidden" })
  mirror.textContent = el.value.slice(0, pos)
  const mark = document.createElement("span")
  mark.textContent = "\u200b"
  mirror.appendChild(mark)
  document.body.appendChild(mirror)
  const m = mark.getBoundingClientRect()
  const lh = parseFloat(cs.lineHeight) || 19
  document.body.removeChild(mirror)
  const box = el.getBoundingClientRect()
  const left = box.left + m.left - el.scrollLeft
  const top = box.top + m.top - el.scrollTop
  return { left, top, bottom: top + lh }
}

const KIND_MARK: Record<string, string> = { root: "R", function: "ƒ", step: "S", object: "{}", list: "[]", required: "*", key: "K", enum: "E" }

export type CodeEditorProps = {
  value: string
  onChange?: (value: string) => void
  language?: CodeLanguage
  placeholder?: string
  /** One-line editor: no gutter, Enter is blocked. */
  singleLine?: boolean
  minLines?: number
  maxHeight?: number
  invalid?: boolean
  readOnly?: boolean
  /** Soft-wrap long lines instead of scrolling sideways. Hides the line numbers, which would no longer line up. */
  wrap?: boolean
  /** Show a corner button that toggles wrapping; `wrap` is then the initial state. */
  wrapToggle?: boolean
  className?: string
  id?: string
  "aria-label"?: string
  /** Autocomplete: suggestions for the text at the caret, or null for none. */
  complete?: (text: string, caret: number) => CompletionResult | null
}

/**
 * A light code editor: a transparent textarea over a highlighted <pre>, with
 * a line gutter, two-space Tab indent, and Enter keeping indentation. It
 * reuses the app's highlight.js grammars (lib/openui/highlight), so no editor
 * bundle is loaded and typing stays cheap: highlighting is deferred.
 */
export function CodeEditor({
  value,
  onChange,
  language = "json",
  placeholder,
  singleLine,
  minLines = 3,
  maxHeight = 420,
  invalid,
  readOnly,
  wrap: wrapProp,
  wrapToggle,
  className,
  id,
  complete,
  ...aria
}: CodeEditorProps) {
  const ref = React.useRef<HTMLTextAreaElement>(null)
  const [wrapState, setWrapState] = React.useState(!!wrapProp)
  const wrap = wrapToggle ? wrapState : wrapProp
  const listId = React.useId()
  const [popup, setPopup] = React.useState<(CompletionResult & { active: number; left: number; top: number; above: boolean }) | null>(null)
  const timer = React.useRef<number | undefined>(undefined)
  const close = React.useCallback(() => {
    window.clearTimeout(timer.current)
    setPopup(null)
  }, [])

  // Debounced: ask for suggestions after the user pauses typing or moves the caret.
  const schedule = (force = false) => {
    window.clearTimeout(timer.current)
    if (!complete || readOnly) return
    timer.current = window.setTimeout(() => {
      const el = ref.current
      if (!el || document.activeElement !== el || el.selectionStart !== el.selectionEnd) return close()
      const caret = el.selectionStart
      const res = complete(el.value, caret)
      if (!res || !res.items.length) return close()
      const r = caretRect(el, res.from)
      const above = r.bottom + 260 > window.innerHeight && r.top > 260
      setPopup((prev) => ({ ...res, active: prev && prev.items[prev.active]?.label === res.items[0]?.label ? prev.active : 0, left: Math.min(r.left, window.innerWidth - 340), top: above ? r.top - 4 : r.bottom + 4, above }))
    }, force ? 0 : 120)
  }
  React.useEffect(() => () => window.clearTimeout(timer.current), [])
  React.useEffect(() => {
    if (!popup) return
    const onScroll = (e: Event) => {
      if (!(e.target instanceof Node && document.getElementById(listId)?.contains(e.target))) close()
    }
    window.addEventListener("scroll", onScroll, true)
    window.addEventListener("resize", close)
    return () => {
      window.removeEventListener("scroll", onScroll, true)
      window.removeEventListener("resize", close)
    }
  }, [popup, close, listId])

  const accept = (item: CompletionItem) => {
    if (!popup) return
    const next = value.slice(0, popup.from) + item.insert + value.slice(popup.to)
    const caret = popup.from + item.insert.length
    close()
    edit(next, caret)
    // Keep going into children / arguments.
    if (item.insert.endsWith(".") || item.insert.endsWith("(") || item.kind === "root" || item.kind === "step" || item.kind === "object") {
      requestAnimationFrame(() => schedule())
    }
  }
  // Highlight lags the keystroke under load instead of blocking it.
  const deferred = React.useDeferredValue(value)
  const lines = Math.max(singleLine ? 1 : minLines, value.split("\n").length)

  const edit = (next: string, caret: number) => {
    onChange?.(next)
    requestAnimationFrame(() => {
      const el = ref.current
      if (el) el.selectionStart = el.selectionEnd = caret
    })
  }

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (readOnly) return
    const el = e.currentTarget
    const { selectionStart: s, selectionEnd: end } = el
    if (popup) {
      const n = popup.items.length
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault()
        setPopup({ ...popup, active: (popup.active + (e.key === "ArrowDown" ? 1 : n - 1)) % n })
        return
      }
      if ((e.key === "Enter" || e.key === "Tab") && !e.shiftKey) {
        e.preventDefault()
        accept(popup.items[popup.active])
        return
      }
      if (e.key === "Escape") {
        e.preventDefault()
        e.stopPropagation()
        close()
        return
      }
    }
    if (e.key === " " && e.ctrlKey && complete) {
      e.preventDefault()
      schedule(true)
      return
    }
    if (e.key === "Enter" && singleLine) {
      e.preventDefault()
      return
    }
    if (e.key === "Tab" && !e.metaKey && !e.ctrlKey) {
      e.preventDefault()
      if (e.shiftKey) {
        const lineStart = value.lastIndexOf("\n", s - 1) + 1
        if (value.startsWith("  ", lineStart)) edit(value.slice(0, lineStart) + value.slice(lineStart + 2), Math.max(lineStart, s - 2))
        return
      }
      edit(value.slice(0, s) + "  " + value.slice(end), s + 2)
      return
    }
    if (e.key === "Enter" && !singleLine) {
      const lineStart = value.lastIndexOf("\n", s - 1) + 1
      const indent = /^\s*/.exec(value.slice(lineStart, s))?.[0] ?? ""
      const before = value[s - 1]
      const after = value[s]
      const opens = before === "{" || before === "["
      e.preventDefault()
      if (opens && (after === "}" || after === "]")) {
        const inner = `\n${indent}  `
        edit(value.slice(0, s) + inner + `\n${indent}` + value.slice(end), s + inner.length)
      } else {
        const extra = opens ? "  " : ""
        edit(value.slice(0, s) + `\n${indent}${extra}` + value.slice(end), s + 1 + indent.length + extra.length)
      }
    }
  }

  const editor = (
    <div
      className={cn("wf-code", className)}
      data-invalid={invalid || undefined}
      data-single={singleLine || undefined}
      data-readonly={readOnly || undefined}
      data-wrap={(wrap && !singleLine) || undefined}
      style={{ maxHeight: singleLine ? undefined : maxHeight }}
      onClick={() => ref.current?.focus()}
    >
      <div className="wf-code-gutter" aria-hidden>
        {Array.from({ length: lines }, (_, i) => (
          <div key={i}>{i + 1}</div>
        ))}
      </div>
      <div className="wf-code-body">
        <pre aria-hidden>
          <Highlighted code={deferred || " "} language={language} />
          {/* Keeps the last empty line measurable. */}
          {"\n"}
        </pre>
        <textarea
          ref={ref}
          id={id}
          {...aria}
          value={value}
          rows={lines}
          readOnly={readOnly}
          spellCheck={false}
          autoCapitalize="off"
          autoComplete="off"
          autoCorrect="off"
          placeholder={placeholder}
          role={complete ? "combobox" : undefined}
          aria-autocomplete={complete ? "list" : undefined}
          aria-expanded={complete ? !!popup : undefined}
          aria-controls={popup ? listId : undefined}
          aria-activedescendant={popup ? `${listId}-${popup.active}` : undefined}
          onChange={(e) => {
            onChange?.(singleLine ? e.target.value.replace(/\n/g, " ") : e.target.value)
            schedule()
          }}
          onKeyDown={onKeyDown}
          onBlur={close}
          onClick={() => popup && close()}
        />
      </div>
      {popup
        ? createPortal(
            <ul
              id={listId}
              role="listbox"
              className="wf-scope fixed z-[100] max-h-64 w-[330px] overflow-y-auto rounded-md border border-[var(--wf-line)] bg-[var(--wf-panel)] py-1 text-xs text-[var(--wf-ink)] shadow-lg"
              style={{ left: popup.left, top: popup.top, transform: popup.above ? "translateY(-100%)" : undefined }}
              onMouseDown={(e) => e.preventDefault()}
            >
              {popup.items.map((item, i) => (
                <li
                  key={`${item.kind}:${item.label}`}
                  id={`${listId}-${i}`}
                  role="option"
                  aria-selected={i === popup.active}
                  className={cn("grid cursor-pointer grid-cols-[1.25rem_auto_1fr] items-baseline gap-x-2 px-2 py-1", i === popup.active && "bg-[var(--wf-accent-soft)]")}
                  onMouseEnter={() => setPopup({ ...popup, active: i })}
                  onClick={() => accept(item)}
                  ref={i === popup.active ? (el) => el?.scrollIntoView({ block: "nearest" }) : undefined}
                >
                  <span className="wf-mono text-center text-[10px] text-[var(--wf-accent)]">{KIND_MARK[item.kind] ?? "·"}</span>
                  <span className="wf-mono truncate">{item.label}</span>
                  <span className="truncate text-right text-[11px] text-[var(--wf-ink-3)]">{item.detail}</span>
                  {i === popup.active && item.doc ? <span className="col-span-3 col-start-2 text-[11px] leading-snug text-[var(--wf-ink-2)]">{item.doc}</span> : null}
                </li>
              ))}
            </ul>,
            document.body,
          )
        : null}
    </div>
  )
  if (!wrapToggle || singleLine) return editor
  return (
    <div className="wf-code-wrap">
      {editor}
      <button
        type="button"
        className="wf-code-wrap-toggle"
        aria-pressed={wrapState}
        aria-label={wrapState ? "Don't wrap lines" : "Wrap lines"}
        title={wrapState ? "Don't wrap lines" : "Wrap lines"}
        onClick={() => setWrapState((w) => !w)}
      >
        <WrapTextIcon className="size-3.5" />
      </button>
    </div>
  )
}

/** Read-only highlighted block for outputs and examples. */
export function CodeBlock({ value, language = "json", wrap, className }: { value: unknown; language?: CodeLanguage; wrap?: boolean; className?: string }) {
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2)
  return <CodeEditor value={text} language={language} readOnly wrap={wrap} minLines={1} className={className} />
}
