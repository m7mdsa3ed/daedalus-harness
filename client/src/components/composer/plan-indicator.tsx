/* ── What is left of the plan the thread spends ──
   A reading of its own in the composer footer's cluster: the account this
   thread is billed to, and how much of its windows are gone.

   It used to be the bottom half of the context-window popover, under a rule.
   The two answer different questions — how full *this thread's* window is
   (the agent handles that, by compacting) against how much of *the account* is
   left (a wall nothing handles for you) — and one of them is the reason there
   may be no next turn. A glance you have to open the context ring to find was
   the wrong place for the more urgent of the two, so it is drawn beside the
   ring instead, with its own mark and its own number.

   It draws for a pair with a plan to read (`planReadable`): a profile that
   names one of its own, or a thread on the agent's Default profile, which
   spends the machine's own `claude`/`codex login`. A thread on a stored
   profile with neither is billed to an API key and has nothing a glance could
   say. Settings › Usage is the full view.

   Fetched when the popover first opens rather than with the thread: it costs a
   process on the server, and a thread nobody expands should not pay for one.
   After that the socket keeps it current on its own — the server re-reads on
   every settled turn — so this asks once and then only listens. */
import * as React from "react"

import { Button } from "@/components/ui/button"
import { Panel, PanelTrigger } from "@/components/ui/panel"
import { Notice } from "@/components/notice"
import { Spinner } from "@/components/ui/spinner"
import { GaugeIcon } from "lucide-react"

import {
  READING_MARK,
  READING_TRIGGER,
  ReadingFace,
  ReadingPopoverContent,
} from "@/components/composer/indicator"
import {
  accountsByProvider,
  formatAmount,
  formatReset,
  peakWindow,
  planReadable,
  quotaStatusText,
  quotaTone,
  windowTitle,
  type QuotaWindow,
} from "@/lib/quota"
import type { Actions } from "@/lib/actions"
import type { SessionMeta } from "@/lib/settings"
import { useAgents, useProfiles } from "@/lib/queries/catalog"
import type { ThreadState } from "@/lib/store"
import { cn } from "@/lib/utils"

/** One window of a plan, at a glance's measure: the name, the amounts behind
    the percentage, the bar and when it rolls over. Shared by a flat reading and
    by each account inside a gateway's, because an account's bars are the same
    bars. A window nothing is counted against wears `Unlimited` instead of a
    track — a bar at 0% and "there is no ceiling" are different statements. */
function WindowBar({ window, label }: { window: QuotaWindow; label: string }) {
  const percent = Math.min(100, Math.max(0, Math.round(window.usedPercent)))
  const tone = quotaTone(percent)
  const reset = formatReset(window)
  const amount = formatAmount(window)
  const metered = window.unlimited === true
  return (
    <div>
      <div className="flex items-baseline justify-between gap-2 text-sm">
        <span className="truncate text-muted-foreground">{label}</span>
        <span className="flex shrink-0 items-baseline gap-1">
          {amount && <span className="text-muted-foreground tabular-nums">{amount}</span>}
          {metered ? (
            <span className="font-medium text-muted-foreground">Unlimited</span>
          ) : (
            <span className={cn("font-medium tabular-nums", tone.text)}>{percent}%</span>
          )}
        </span>
      </div>
      {!metered && (
        <div
          className="mt-1 h-1 w-full overflow-hidden rounded-pill bg-muted"
          role="progressbar"
          aria-label={label}
          aria-valuenow={percent}
          aria-valuemin={0}
          aria-valuemax={100}
        >
          <div className={cn("h-full rounded-pill transition-[width,background-color]", tone.bar)} style={{ width: `${percent}%` }} />
        </div>
      )}
      {reset && <p className="mt-1 text-xs text-muted-foreground">Resets {reset}</p>}
    </div>
  )
}

/** The plan's reading for a thread: whether there is one to read, the quota
    once asked for, and whether the ask is in flight. Fetched on first use rather
    than with the thread — it costs a process on the server. */
export function usePlanReading({
  thread,
  meta,
  actions,
  enabled = true,
}: {
  thread: Pick<ThreadState, "quota">
  meta?: SessionMeta
  actions: Actions
  enabled?: boolean
}) {
  const profileId = meta?.profileId
  const agentId = meta?.agentId
  const profile = useProfiles().find((p) => p.id === profileId) ?? null
  const agent = useAgents().find((a) => a.id === agentId) ?? null
  const readable = planReadable(profile, agent)
  const { quota } = thread
  const asked = React.useRef(false)
  /* True from the ask until the answer: the probe spawns a CLI on the server,
     which can take seconds, and the reading should say so rather than appear
     from nowhere once it lands. Cleared on failure too — a swallowed error
     leaves `quota` null, and a spinner that never stops is worse than no row. */
  const [pending, setPending] = React.useState(false)
  React.useEffect(() => {
    if (!enabled || asked.current || quota || !meta || !readable) return
    asked.current = true
    setPending(true)
    void actions.loadQuota(meta).finally(() => setPending(false))
  }, [enabled, quota, meta, actions, readable])
  const hidden = !readable || quota?.status === "unsupported"
  return { quota, pending, hidden }
}

/** The plan's windows or accounts — the popover's body and the Details panel's
    Plan usage section. */
export function PlanBody({ quota, pending }: { quota: ThreadState["quota"]; pending: boolean }) {
  const peak = quota ? peakWindow(quota) : null
  const accounts = quota?.accounts ?? []
  const windowsByGroup = new Map<string, QuotaWindow[]>()
  for (const window of quota?.windows ?? []) {
    if (!window.group) continue
    const grouped = windowsByGroup.get(window.group)
    if (grouped) grouped.push(window)
    else windowsByGroup.set(window.group, [window])
  }
  return (
    <>
    {!quota ? (
      <p className="flex items-center gap-1 text-xs text-muted-foreground" aria-live="polite">
        {pending ? (
          <>
            <Spinner aria-hidden className="size-3" />
            Reading plan usage…
          </>
        ) : (
          "No reading yet."
        )}
      </p>
    ) : quota.windows.length === 0 && accounts.length === 0 ? (
      <p className="text-xs text-muted-foreground">{quotaStatusText(quota)}</p>
    ) : accounts.length > 0 ? (
      /* A gateway's reading, at a glance's measure: the *provider* is the
         heading, because that is the choice a person makes ("I am out of
         Claude, is a Command Code seat free?"), and each account is one
         compact line under it with its own worst window's number. Folded
         per account would ask a tap per line to learn what one number
         already says, in a popover with room for about eight of them. */
      <div className="max-h-64 space-y-2 overflow-y-auto overscroll-contain pr-1">
        {accountsByProvider(accounts).map((group) => (
          <div key={group.label}>
            <p className="text-xs font-medium text-muted-foreground">
              {group.label}
              <span className="ps-1.5 font-normal tabular-nums text-muted-foreground/70">
                {group.accounts.length === 1 ? "1 account" : `${group.accounts.length} accounts`}
              </span>
            </p>
            <div className="mt-1 space-y-1.5">
              {group.accounts.map((account) => {
                const windows = windowsByGroup.get(account.group) ?? []
                const accountPeak = windows.reduce<QuotaWindow | null>(
                  (worst, window) => (!worst || window.usedPercent > worst.usedPercent ? window : worst),
                  null
                )
                const share = accountPeak ? Math.min(100, Math.max(0, Math.round(accountPeak.usedPercent))) : null
                const accountTone = share === null || account.disabled ? null : quotaTone(share)
                return (
                  <div key={account.id} className="flex min-w-0 items-baseline gap-2">
                    <span className="min-w-0 flex-1 truncate text-sm">{account.name}</span>
                    {account.disabled ? (
                      <span className="shrink-0 text-xs text-muted-foreground">off</span>
                    ) : share === null ? (
                      <span className="shrink-0 text-xs text-muted-foreground">no reading</span>
                    ) : (
                      <span className={cn("shrink-0 text-sm font-medium tabular-nums", accountTone?.text)}>{share}%</span>
                    )}
                  </div>
                )
              })}
            </div>
          </div>
        ))}
      </div>
    ) : (
      <div className="space-y-3">
        {quota.windows.map((window) => (
          <WindowBar key={window.id} window={window} label={windowTitle(window)} />
        ))}
        {peak && peak.usedPercent >= 90 && (
          <Notice
            tone="error"
            copy={`Nearly out of plan — ${windowTitle(peak).toLowerCase()} is ${Math.round(peak.usedPercent)}% used.`}
          >
            Nearly out of plan — {windowTitle(peak).toLowerCase()} is {Math.round(peak.usedPercent)}% used.
          </Notice>
        )}
      </div>
    )}
    </>
  )
}

/**
 * The plan behind the turn.
 *
 * Two different questions used to share the context popover on purpose — the
 * stats there are about *this thread*, and the plan is about the account it
 * spends — and the plan is the one that decides whether there is a next turn
 * at all. It has a reading of its own now (see this file's header).
 */
export function PlanIndicator({
  thread,
  meta,
  actions,
}: {
  thread: Pick<ThreadState, "quota">
  /** Absent for a draft, which has no server-side thread to ask about yet. */
  meta?: SessionMeta
  actions: Actions
}) {
  const { quota, pending, hidden } = usePlanReading({ thread, meta, actions })
  /* A thread on a stored profile with no plan of its own draws nothing: the
     reading an agent probe would give back belongs to the machine's login,
     which that thread never spent, and Settings › Usage is where that answer
     lives. */
  if (hidden) return null
  /* Nothing yet and nothing asked for: the trigger is the mark alone, so the
     cluster keeps its row rather than the reading popping in on the answer. */
  const peak = quota ? peakWindow(quota) : null
  const percent = peak ? Math.min(100, Math.max(0, Math.round(peak.usedPercent))) : null
  const tone = percent === null ? "text-muted-foreground" : quotaTone(percent).text

  return (
    <Panel>
      <PanelTrigger
        render={
          <Button
            variant="ghost"
            size="icon-xs"
            className={cn(READING_TRIGGER, "text-muted-foreground hover:text-foreground")}
            title={
              quota
                ? percent === null
                  ? "Plan usage"
                  : `Plan — ${windowTitle(peak!).toLowerCase()} ${percent}% used`
                : "Plan usage"
            }
            aria-label="Plan usage"
          >
            <ReadingFace
              icon={<GaugeIcon className={cn(READING_MARK, percent !== null && tone)} />}
              label={percent === null ? "Plan" : `${percent}%`}
            />
          </Button>
        }
      />
      <ReadingPopoverContent
        heading="Plan"
        meta={quota?.planName ?? undefined}
        className="w-80 max-w-[calc(100vw-2rem)]"
      >
        <PlanBody quota={quota} pending={pending} />
      </ReadingPopoverContent>
    </Panel>
  )
}
