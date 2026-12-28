import * as React from "react"
import { ChevronRightIcon, SearchIcon } from "lucide-react"
import { Input } from "@/components/ui/input"
import { cn } from "@/lib/utils"
import { Fold } from "@/components/ui/fold"
import type { StateKey, StateUsage, StateUse } from "./structure"
import { fieldClass } from "./styles"

function Uses({ title, uses, empty, onPick }: { title: string; uses: StateUse[]; empty: string; onPick: (use: StateUse) => void }) {
  return (
    <div className="grid min-w-0 gap-0.5">
      <span className="wf-eyebrow text-[10px]">{title}</span>
      {uses.length === 0 ? <span className="text-[11px] italic text-[var(--wf-ink-3)]">{empty}</span> : null}
      {uses.map((u, i) => (
        <button
          key={`${u.cardId}:${u.name}:${i}`}
          type="button"
          disabled={!u.cardId}
          onClick={() => onPick(u)}
          className="flex min-w-0 items-baseline gap-1.5 rounded px-1 py-0.5 text-left text-[11.5px] text-[var(--wf-ink-2)] enabled:hover:bg-[var(--wf-panel-2)] enabled:hover:text-[var(--wf-ink)]"
        >
          <span className="min-w-0 truncate">{u.name}</span>
          {u.where ? <span className="min-w-0 shrink truncate text-[10px] text-[var(--wf-ink-3)]">{u.where}</span> : null}
        </button>
      ))}
    </div>
  )
}

/**
 * The run's state, key by key: which steps write each key (Set steps, a step's
 * Keep in state, cadence cursors) and which read it (state.<key> in an
 * expression). Picking a key lights its steps on the canvas and dims the rest.
 */
export function StatePanel({
  usage,
  activeKey,
  onKey,
  onPick,
}: {
  usage: StateUsage
  /** The key in the spotlight on the canvas. */
  activeKey: string | null
  onKey: (key: string | null) => void
  /** A step of a key was picked: select it and bring it into view. */
  onPick: (use: StateUse) => void
}) {
  const [query, setQuery] = React.useState("")
  const q = query.trim().toLowerCase()
  const keys = q ? usage.keys.filter((k) => k.key.toLowerCase().includes(q) || [...k.writes, ...k.reads].some((u) => u.name.toLowerCase().includes(q))) : usage.keys
  const shared = [...new Set(usage.shared.map((s) => s.signal).filter(Boolean))]
  return (
    <div className="flex h-full min-h-0 flex-col" data-panel="state">
      <div className="grid shrink-0 gap-2 border-b border-[var(--wf-line)] p-3">
        <div className="relative">
          <SearchIcon aria-hidden className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-[var(--wf-ink-3)]" />
          <Input aria-label="Filter state keys" placeholder="Filter: a key or a step" className={cn(fieldClass, "h-8 pl-8 text-[13px]")} value={query} onChange={(e) => setQuery(e.target.value)} />
        </div>
        <p className="text-[11px] leading-snug text-[var(--wf-ink-3)]">
          {usage.keys.length} key{usage.keys.length === 1 ? "" : "s"} this signal keeps in a run's state. Pick one to see its steps on the canvas.
          {shared.length > 0 ? ` It shares its state with ${shared.join(", ")}: those can write any key.` : ""}
        </p>
      </div>
      <ul className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
        {keys.length === 0 ? <li className="p-4 text-xs text-[var(--wf-ink-3)]">{usage.keys.length === 0 ? "No step writes or reads state yet." : "Nothing matches the filter."}</li> : null}
        {keys.map((k: StateKey) => {
          const on = activeKey === k.key
          return (
            <li key={k.key} className="border-b border-[var(--wf-line)]">
              <button type="button" aria-expanded={on} aria-pressed={on} data-state-key={k.key} onClick={() => onKey(on ? null : k.key)} className="wf-outline-row items-center" data-selected={on || undefined}>
                <ChevronRightIcon aria-hidden className={cn("size-3.5 shrink-0 text-[var(--wf-ink-3)] transition-transform", on && "rotate-90")} />
                <span className="wf-mono min-w-0 flex-1 truncate text-[12px] text-[var(--wf-ink)]">{k.key}</span>
                <span className={cn("shrink-0 text-[10.5px]", k.writes.length ? "text-[var(--wf-ink-2)]" : "text-[var(--wf-warn)]")} title={k.writes.length ? undefined : "No step of this signal writes it: it comes from the input, a signal it shares state with, or nowhere."}>
                  {k.writes.length ? `${k.writes.length} write${k.writes.length === 1 ? "" : "s"}` : "not written here"}
                </span>
                <span className="w-14 shrink-0 text-right text-[10.5px] text-[var(--wf-ink-3)]">{k.reads.length ? `${k.reads.length} read${k.reads.length === 1 ? "" : "s"}` : "not read"}</span>
              </button>
              <Fold open={on}>
                {on ? (
                  <div className="grid gap-2.5 bg-[var(--wf-panel-2)]/30 py-2.5 pr-3 pl-9">
                    <Uses title="Written by" uses={k.writes} empty="No step here writes it." onPick={onPick} />
                    <Uses title="Read by" uses={k.reads} empty="No step here reads it." onPick={onPick} />
                  </div>
                ) : null}
              </Fold>
            </li>
          )
        })}
      </ul>
    </div>
  )
}
