/* The builder's Assistant, on harness threads. Same props as mawared's
   AssistantPanel; underneath, a real thread of the signal's project embedded
   in a dock panel with the app's own composer (agent, profile, model, effort
   picked as on any new thread), whose `signals` MCP server (copilot mode) reads the live draft
   and files `propose_changes` as proposals. Each proposal is a card: Apply
   hands its ops to `onApply`, which puts them on the builder's undo history;
   nothing is saved until the person saves. The conversation is remembered per
   signal on this device. */
import * as React from "react"
import { CheckCheckIcon, CheckIcon, ChevronDownIcon, CircleAlertIcon, HistoryIcon, LinkIcon, PencilIcon, PlusIcon, RotateCcwIcon, SettingsIcon, SparklesIcon, Trash2Icon, UnlinkIcon, XIcon } from "lucide-react"

import { ErrorBoundary } from "@/components/error-boundary"
import { ThreadView } from "@/components/thread-view/thread-view"
import { useActionsContext } from "./actions-context"
import { api } from "@/lib/settings"
import { useApiQuery } from "@/lib/queries/helpers"
import { signalsKey } from "@/lib/queries/keys"
import { ThreadServerProvider, useServer } from "@/lib/server-context"
import { useSessionMeta } from "@/lib/store"
import { useThreadConnection } from "@/lib/thread/use-thread-connection"
import { toast } from "@/lib/toast"
import { cn } from "@/lib/utils"
import { ThreadLinksProvider } from "@/lib/workspace/thread-links"
import { useThreadLinksFor } from "@/lib/workspace/use-thread-links"
import { Button } from "./ui-compat"
import { quietButtonClass } from "./styles"
import type { EditOp, ValidationIssue, WorkflowDefinition } from "./workflows-api"

export type ApplyResult = { changes: string[]; touched: string[] }

export type AssistantPanelProps = {
  workflowId: string
  workflowName: string
  /** The signal's project: where the copilot thread runs. */
  projectId: string
  definition: WorkflowDefinition
  settings: Record<string, unknown>
  onApply: (ops: EditOp[]) => Promise<ApplyResult>
  onFocusNodes: (ids: string[]) => void
  initialPrompt?: string | null
  onInitialPromptUsed?: () => void
}

type Proposal = { id: string; summary: string; ops: EditOp[]; changes: string[]; touched: string[]; issues: ValidationIssue[]; status: "pending" | "applied" | "dismissed"; at: number }

const sessionKey = (serverId: string, signalId: string) => `daedalus.signal-copilot.${serverId}.${signalId}`

function CopilotThread({ sessionId }: { sessionId: string }) {
  const actions = useActionsContext()
  useThreadConnection(sessionId)
  const links = useThreadLinksFor(sessionId)
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <ErrorBoundary name="the assistant" resetKeys={[sessionId]}>
        <ThreadLinksProvider value={links}>
          <ThreadServerProvider sessionId={sessionId}>
            <ThreadView key={sessionId} sessionId={sessionId} actions={actions} pinComposer />
          </ThreadServerProvider>
        </ThreadLinksProvider>
      </ErrorBoundary>
    </div>
  )
}

/** What a change line does, read from the verb the server writes first ("Update ...", "Add ...", "Set triggers: ..."). */
function changeKind(line: string): { icon: React.ComponentType<{ className?: string }>; tone: string } {
  const verb = line.trim().split(/\s+/)[0]?.toLowerCase() ?? ""
  if (verb === "add") return { icon: PlusIcon, tone: "text-[var(--wf-good,var(--wf-accent))]" }
  if (verb === "remove" || verb === "delete") return { icon: Trash2Icon, tone: "text-[var(--wf-bad)]" }
  if (verb === "connect") return { icon: LinkIcon, tone: "text-[var(--wf-accent)]" }
  if (verb === "disconnect") return { icon: UnlinkIcon, tone: "text-[var(--wf-ink-3)]" }
  if (verb === "set") return { icon: SettingsIcon, tone: "text-[var(--wf-ink-2)]" }
  return { icon: PencilIcon, tone: "text-[var(--wf-ink-2)]" }
}

function ProposalCard({ p, index, onApply, onDismiss, onFocus }: { p: Proposal; index: number; onApply: () => void; onDismiss: () => void; onFocus: () => void }) {
  const errors = p.issues.filter((i) => i.level === "error")
  const warnings = p.issues.filter((i) => i.level !== "error")
  return (
    <div className="overflow-hidden rounded-lg border border-[var(--wf-line)] bg-[var(--wf-panel)] text-[12.5px] shadow-sm">
      <div className="flex items-start gap-2 px-3 pt-2.5">
        <span className="mt-px inline-flex size-5 shrink-0 items-center justify-center rounded-full bg-[var(--wf-accent)] text-[10px] font-semibold text-[var(--wf-accent-ink)]">{index}</span>
        <button type="button" className="min-w-0 flex-1 text-left font-medium leading-snug text-[var(--wf-ink)] hover:underline" onClick={onFocus} title="Show these steps on the canvas">
          {p.summary || "Proposed changes"}
        </button>
      </div>
      <ul className="mt-2 space-y-1 px-3">
        {p.changes.map((c, i) => {
          const { icon: Icon, tone } = changeKind(c)
          return (
            <li key={i} className="flex items-start gap-2 text-[var(--wf-ink-2)]">
              <Icon className={cn("mt-0.5 size-3.5 shrink-0", tone)} />
              <span className="min-w-0 [overflow-wrap:anywhere]">{c}</span>
            </li>
          )
        })}
      </ul>
      {errors.length + warnings.length > 0 && (
        <ul className="mt-2 space-y-1 px-3">
          {[...errors, ...warnings].map((e, i) => (
            <li key={i} className={cn("flex items-start gap-2", e.level === "error" ? "text-[var(--wf-bad)]" : "text-[var(--wf-ink-3)]")}>
              <CircleAlertIcon className="mt-0.5 size-3.5 shrink-0" />
              <span className="min-w-0 [overflow-wrap:anywhere]">{e.message}</span>
            </li>
          ))}
        </ul>
      )}
      <div className="mt-2.5 flex items-center gap-1.5 border-t border-[var(--wf-line)] bg-[var(--wf-panel-2)] px-2 py-1.5">
        <Button size="sm" onClick={onApply}>
          <CheckIcon className="size-3.5" />
          Apply
        </Button>
        <Button size="sm" variant="ghost" className={quietButtonClass} onClick={onDismiss}>
          <XIcon className="size-3.5" />
          Discard
        </Button>
        <span className="ml-auto pr-1 text-[11px] text-[var(--wf-ink-3)]">
          {p.changes.length} change{p.changes.length === 1 ? "" : "s"}
        </span>
      </div>
    </div>
  )
}

/** A settled proposal: one quiet row, still a way back to the steps it touched. */
function HistoryRow({ p, onFocus }: { p: Proposal; onFocus: () => void }) {
  return (
    <button type="button" onClick={onFocus} className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[12px] hover:bg-[var(--wf-panel-2)]">
      {p.status === "applied" ? <CheckIcon className="size-3.5 shrink-0 text-[var(--wf-accent)]" /> : <XIcon className="size-3.5 shrink-0 text-[var(--wf-ink-3)]" />}
      <span className={cn("min-w-0 flex-1 truncate", p.status === "applied" ? "text-[var(--wf-ink-2)]" : "text-[var(--wf-ink-3)] line-through")}>{p.summary || "Proposed changes"}</span>
      <span className="shrink-0 text-[10.5px] text-[var(--wf-ink-3)]">{p.status}</span>
    </button>
  )
}

/**
 * The review tray: a slim bar at the top of the panel that says what is waiting,
 * and opens over the conversation (never shrinking it) to the pending cards in
 * the order they were proposed, with settled ones folded into a history list.
 */
function ProposalTray({ list, onApply, onApplyAll, onDismiss, onDismissAll, onFocus }: { list: Proposal[]; onApply: (p: Proposal) => void; onApplyAll: () => void; onDismiss: (p: Proposal) => void; onDismissAll: () => void; onFocus: (p: Proposal) => void }) {
  const pending = list.filter((p) => p.status === "pending")
  const settled = list.filter((p) => p.status !== "pending").reverse()
  const [open, setOpen] = React.useState(false)
  const [showHistory, setShowHistory] = React.useState(false)
  // A new proposal opens the tray; the last one settled closes it.
  const newest = pending[pending.length - 1]?.id
  React.useEffect(() => {
    if (newest) setOpen(true)
  }, [newest])
  React.useEffect(() => {
    if (pending.length === 0 && !showHistory) setOpen(false)
  }, [pending.length, showHistory])
  if (list.length === 0) return null
  return (
    <div className="relative z-20 shrink-0">
      <div className={cn("flex items-center gap-2 border-b border-[var(--wf-line)] px-3 py-1.5 text-[12px]", pending.length ? "bg-[color-mix(in_oklch,var(--wf-accent)_10%,var(--wf-panel))]" : "bg-[var(--wf-panel)]")}>
        <button type="button" className="flex min-w-0 flex-1 items-center gap-2 text-left" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
          {pending.length ? <SparklesIcon className="size-3.5 shrink-0 text-[var(--wf-accent)]" /> : <HistoryIcon className="size-3.5 shrink-0 text-[var(--wf-ink-3)]" />}
          <span className={cn("truncate", pending.length ? "font-medium text-[var(--wf-ink)]" : "text-[var(--wf-ink-3)]")}>
            {pending.length ? `${pending.length} proposal${pending.length === 1 ? "" : "s"} to review` : `${settled.length} reviewed`}
          </span>
          <ChevronDownIcon className={cn("size-3.5 shrink-0 text-[var(--wf-ink-3)] transition-transform", open && "rotate-180")} />
        </button>
        {pending.length > 1 ? (
          <Button size="sm" variant="ghost" className={quietButtonClass} onClick={onApplyAll} title="Apply every pending proposal, in order">
            <CheckCheckIcon className="size-3.5" />
            Apply all
          </Button>
        ) : null}
      </div>
      {open ? (
        <div className="absolute inset-x-0 top-full max-h-[min(70vh,560px)] overflow-y-auto border-b border-[var(--wf-line)] bg-[var(--wf-panel-2)] p-2.5 shadow-lg">
          <div className="space-y-2">
            {pending.map((p, i) => (
              <ProposalCard key={p.id} p={p} index={i + 1} onApply={() => onApply(p)} onDismiss={() => onDismiss(p)} onFocus={() => onFocus(p)} />
            ))}
          </div>
          {pending.length > 1 ? (
            <div className="mt-2 flex justify-end">
              <Button size="sm" variant="ghost" className={quietButtonClass} onClick={onDismissAll}>
                <XIcon className="size-3.5" />
                Discard all
              </Button>
            </div>
          ) : null}
          {settled.length > 0 ? (
            <div className={cn(pending.length > 0 && "mt-2 border-t border-[var(--wf-line)] pt-2")}>
              <button type="button" className="flex w-full items-center gap-1.5 px-1 py-1 text-[11px] font-medium uppercase tracking-wide text-[var(--wf-ink-3)]" onClick={() => setShowHistory((s) => !s)} aria-expanded={showHistory}>
                <ChevronDownIcon className={cn("size-3 transition-transform", !showHistory && "-rotate-90")} />
                History ({settled.length})
              </button>
              {showHistory ? (
                <div className="mt-0.5">
                  {settled.map((p) => (
                    <HistoryRow key={p.id} p={p} onFocus={() => onFocus(p)} />
                  ))}
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

export function AssistantPanel({ workflowId, workflowName, projectId, definition, settings, onApply, onFocusNodes, initialPrompt, onInitialPromptUsed }: AssistantPanelProps) {
  const server = useServer()
  const actions = useActionsContext()
  const key = sessionKey(server.id, workflowId)
  const [sessionId, setSessionId] = React.useState<string | null>(() => localStorage.getItem(key))
  const meta = useSessionMeta(sessionId ?? "")
  const path = `/api/signals/${encodeURIComponent(workflowId)}`
  const proposals = useApiQuery<{ proposals: Proposal[] }>(signalsKey(server).concat(["copilot", workflowId]), `${path}/copilot/proposals`, {
    refetchInterval: sessionId ? 3000 : false,
  })

  // A remembered thread that is gone (trashed, pruned) starts over.
  React.useEffect(() => {
    if (!sessionId || meta !== undefined) return
    const t = setTimeout(() => {
      localStorage.removeItem(key)
      setSessionId(null)
    }, 1500)
    return () => clearTimeout(t)
  }, [sessionId, meta, key])

  // The server binds thread to signal in memory; say it again on every mount (a restart forgot it).
  React.useEffect(() => {
    if (sessionId) void api(server, `${path}/copilot`, { method: "POST", body: JSON.stringify({ sessionId }) }).catch(() => {})
  }, [sessionId, server, path])

  // The live draft, debounced: what the copilot reads is what is on the canvas.
  React.useEffect(() => {
    if (!sessionId) return
    const t = setTimeout(() => void api(server, `${path}/copilot/draft`, { method: "PUT", body: JSON.stringify({ definition, settings }) }).catch(() => {}), 400)
    return () => clearTimeout(t)
  }, [sessionId, definition, settings, server, path])

  /* The conversation is a draft thread from the moment the panel opens, so its
     composer is the app's own: agent, profile, model, effort and tools are
     picked there before the first send, exactly as on a new thread. The
     server learns the binding now, so the spawn that the first send causes
     already carries the copilot MCP server. */
  const minting = React.useRef(false)
  const [failed, setFailed] = React.useState<string | null>(null)
  const [attempt, setAttempt] = React.useState(0)
  React.useEffect(() => {
    if (sessionId || minting.current || failed) return
    minting.current = true
    const id = actions.startThreadIn({ projectId, text: initialPrompt ?? undefined })
    if (initialPrompt) onInitialPromptUsed?.()
    if (!id) {
      setFailed("No profile can start a thread in this project yet.")
      minting.current = false
      return
    }
    void Promise.all([
      api(server, `${path}/copilot`, { method: "POST", body: JSON.stringify({ sessionId: id }) }),
      api(server, `${path}/copilot/draft`, { method: "PUT", body: JSON.stringify({ definition, settings }) }),
    ])
      .then(() => {
        localStorage.setItem(key, id)
        setSessionId(id)
      })
      // Said on the panel, not only in a toast: a stuck "Starting" told nobody why.
      .catch((err: unknown) => setFailed(err instanceof Error ? err.message : String(err)))
      .finally(() => (minting.current = false))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId, actions, projectId, server, path, key, failed, attempt])

  const mark = (id: string, status: "applied" | "dismissed") =>
    api(server, `${path}/copilot/proposals/${encodeURIComponent(id)}`, { method: "POST", body: JSON.stringify({ status }) }).then(() => void proposals.refetch())

  const apply = async (p: Proposal) => {
    try {
      const res = await onApply(p.ops)
      await mark(p.id, "applied")
      onFocusNodes(res.touched)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  // Later proposals build on earlier ones, so they are reviewed and applied oldest first.
  const list = [...(proposals.data?.proposals ?? [])].sort((a, b) => a.at - b.at)

  const applyAll = async () => {
    for (const p of list.filter((q) => q.status === "pending")) {
      try {
        await onApply(p.ops)
        await mark(p.id, "applied")
      } catch (err) {
        toast.error(`"${p.summary || "Proposal"}" did not apply: ${err instanceof Error ? err.message : String(err)}`)
        return
      }
    }
  }
  const dismissAll = () => Promise.all(list.filter((p) => p.status === "pending").map((p) => mark(p.id, "dismissed"))).catch((err: unknown) => toast.error(err instanceof Error ? err.message : String(err)))

  if (!sessionId && failed)
    return (
      <div className="grid gap-3 p-4 text-[12.5px]">
        <p className="font-medium text-[var(--wf-ink)]">The assistant could not start</p>
        <p className="text-[var(--wf-bad)]">{failed}</p>
        {/no such endpoint/i.test(failed) ? <p className="text-[var(--wf-ink-3)]">The server is older than this app: restart it so it has the copilot routes.</p> : null}
        <div>
          <Button
            size="sm"
            variant="outline"
            onClick={() => {
              setFailed(null)
              setAttempt((n) => n + 1)
            }}
          >
            <RotateCcwIcon className="size-3.5" /> Try again
          </Button>
        </div>
      </div>
    )

  if (!sessionId)
    return (
      <div className="flex items-center gap-2 p-4 text-[12.5px] text-[var(--wf-ink-3)]">
        <SparklesIcon className="size-4" /> Starting the assistant for {workflowName}...
      </div>
    )

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col">
      <ProposalTray
        list={list}
        onApply={(p) => void apply(p)}
        onApplyAll={() => void applyAll()}
        onDismiss={(p) => void mark(p.id, "dismissed")}
        onDismissAll={() => void dismissAll()}
        onFocus={(p) => onFocusNodes(p.touched)}
      />
      <CopilotThread sessionId={sessionId} />
      <div className="border-t border-[var(--wf-line)] p-2">
        <Button
          size="sm"
          variant="ghost"
          className={quietButtonClass}
          onClick={() => {
            localStorage.removeItem(key)
            setSessionId(null)
          }}
        >
          <RotateCcwIcon className="size-3.5" /> New conversation
        </Button>
      </div>
    </div>
  )
}
