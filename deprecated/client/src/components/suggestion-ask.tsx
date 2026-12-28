/* ── A suggested ask, launched with a click ──
   The `asks` layout of the suggestion card (`suggestion-group.tsx`): a line of
   the agents kind (`Agent / Profile | task`) drawn as the pair it would go to
   and the task, with two doors beside the composer fill every row has:

   - **Ask now** launches the `agent` tool's own one-step run from the click
     (`actions.askAgent` → `POST /api/sessions/:id/steps`, feature
     `directAsk`), so the person does not wait for the thread's agent to read
     the line and decide to call the tool. The child is drawn under the thread
     as any ask is, and its answer reaches the thread's agent as a
     <task-notification> — the same run, only the hand that started it differs.
   - **The chevron** opens the run's settings before it goes: which agent,
     which profile, and the task in an editable box. The thread's "Ask agents"
     choice for an agent wins on the server whatever is picked here — the same
     rule the tool obeys — so the popover says so where it applies rather than
     offering a pick that would be ignored.

   The pair is matched by name against what this server can actually run
   (`useAskAgents`); a line naming a pair that is not installed, or not on that
   profile, keeps its fill and its config, and Ask now opens the config instead
   of sending a launch the server would refuse. */
import * as React from "react"
import { ChevronDownIcon, PlayIcon } from "lucide-react"

import { useAskAgents, type AskAgent } from "@/components/ask-agents"
import { AgentIcon, ProfileIcon } from "@/components/entity-icon"
import { LABEL } from "@/components/tool-parts"
import { Button } from "@/components/ui/button"
import { Panel, PanelContent, PanelTrigger } from "@/components/ui/panel"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Spinner } from "@/components/ui/spinner"
import { Textarea } from "@/components/ui/textarea"
import type { AskProfiles } from "@/lib/settings"
import type { SuggestRow } from "@/lib/suggestions"
import { dominantTextDir } from "@/lib/text-direction"
import { takeoff } from "@/lib/morph"
import { cn } from "@/lib/utils"

/** What a launch sends: the `agent` tool's body, by id. */
export interface AskLaunch {
  agent: string
  profile: string
  prompt: string
  description?: string
}

const FOCUS_RING = "outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase()

/** The installed agent and profile a suggested line names, or undefined. */
function resolvePair(agents: AskAgent[], row: SuggestRow): { agent: AskAgent; profileId: string } | undefined {
  if (!row.ask) return undefined
  const agent = agents.find((a) => same(a.name, row.ask!.agent) || a.id === row.ask!.agent)
  const profile = agent?.profiles.find((p) => same(p.name, row.ask!.profile) || p.id === row.ask!.profile)
  return agent && profile ? { agent, profileId: profile.id } : undefined
}

/** A short row name for the child: the task's first line, cut to the server's 120. */
const describe = (task: string) => {
  const first = task.split("\n")[0]!.trim()
  return first.length > 100 ? `${first.slice(0, 99)}…` : first
}

export function AskRows({
  rows,
  onPick,
  onAsk,
  askProfiles,
}: {
  rows: SuggestRow[]
  onPick: (text: string) => void
  /** Launch the ask. Absent = the server has no `directAsk` door. */
  onAsk?: (launch: AskLaunch) => Promise<unknown>
  /** The thread's "Ask agents" choices, which outrank a pick made here. */
  askProfiles: AskProfiles
}) {
  const agents = useAskAgents()
  const [busy, setBusy] = React.useState<string | null>(null)

  const launch = (row: SuggestRow, l: AskLaunch) => {
    if (!onAsk || busy) return
    setBusy(row.line)
    /* Failures are recorded into the thread by the action. */
    onAsk(l)
      .catch(() => {})
      .finally(() => setBusy(null))
  }

  return (
    <div className="min-w-0 divide-y overflow-hidden rounded-xl bg-card ring-1 ring-foreground/10">
      {rows.map((row) => (
        <AskRow
          key={row.line}
          row={row}
          agents={agents}
          askProfiles={askProfiles}
          busy={busy === row.line}
          locked={busy !== null}
          onPick={onPick}
          onLaunch={onAsk ? (l) => launch(row, l) : undefined}
        />
      ))}
    </div>
  )
}

function AskRow({
  row,
  agents,
  askProfiles,
  busy,
  locked,
  onPick,
  onLaunch,
}: {
  row: SuggestRow
  agents: AskAgent[]
  askProfiles: AskProfiles
  busy: boolean
  locked: boolean
  onPick: (text: string) => void
  onLaunch?: (launch: AskLaunch) => void
}) {
  const named = resolvePair(agents, row)
  const [open, setOpen] = React.useState(false)
  const [agentId, setAgentId] = React.useState<string | undefined>(named?.agent.id)
  const [profileId, setProfileId] = React.useState<string | undefined>(named?.profileId)
  const [task, setTask] = React.useState(row.ask?.task ?? row.text)
  /* The catalog arrives after the first render; adopt the line's pair once it
     resolves, unless the person has already picked. */
  React.useEffect(() => {
    if (named && agentId === undefined) {
      setAgentId(named.agent.id)
      setProfileId(named.profileId)
    }
  }, [named, agentId])

  const agent = agents.find((a) => a.id === agentId)
  const profile = agent?.profiles.find((p) => p.id === profileId)
  const preset = agent ? askProfiles[agent.id] : undefined
  const presetProfile = preset ? agent?.profiles.find((p) => p.id === preset.profileId) : undefined
  const ready = Boolean(agent && profile && task.trim())

  const go = () => {
    if (!onLaunch || !agent || !profile || !task.trim()) {
      setOpen(true)
      return
    }
    setOpen(false)
    onLaunch({ agent: agent.id, profile: profile.id, prompt: task.trim(), description: describe(task) })
  }

  return (
    <div className="group/suggestion flex min-w-0 items-start gap-1 transition-colors hover:bg-muted/60 focus-within:bg-muted/60">
      <button
        type="button"
        onClick={(event) => {
              takeoff("msg", event.currentTarget, row.fill)
              onPick(row.fill)
            }}
        title={row.fill}
        className={cn(
          "flex min-w-0 flex-1 cursor-pointer items-start gap-2.5 px-3 py-2 text-start pointer-coarse:py-3",
          FOCUS_RING,
          "focus-visible:ring-inset"
        )}
      >
        <span className="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-md bg-muted ring-1 ring-foreground/5">
          <AgentIcon agentId={named?.agent.id} className="size-4" />
        </span>
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          {row.title && (
            <span dir={dominantTextDir(row.title)} className="truncate text-sm leading-5 font-medium text-foreground">
              {row.title}
            </span>
          )}
          <span dir={dominantTextDir(row.text)} className="line-clamp-2 text-[0.8125rem] leading-5 text-muted-foreground">
            {row.text}
          </span>
        </span>
      </button>
      {onLaunch && (
        <div className="my-1.5 me-1.5 flex shrink-0 items-center rounded-md ring-1 ring-foreground/10">
          <button
            type="button"
            onClick={go}
            disabled={locked}
            title={ready ? `Ask ${agent?.name} now` : "Pick who to ask"}
            className={cn(
              "flex cursor-pointer items-center gap-1 rounded-s-md px-2 py-1 text-xs font-medium text-foreground transition-colors",
              "hover:bg-primary hover:text-primary-foreground disabled:cursor-default disabled:opacity-60",
              FOCUS_RING
            )}
          >
            {busy ? <Spinner className="size-3" /> : <PlayIcon aria-hidden className="size-3" />}
            <span className="hidden @panel-sm:inline">Ask now</span>
          </button>
          <Panel open={open} onOpenChange={setOpen}>
            <PanelTrigger
              render={
                <button
                  type="button"
                  disabled={locked}
                  aria-label="Configure this ask"
                  title="Configure this ask"
                  className={cn(
                    "flex cursor-pointer items-center self-stretch rounded-e-md border-s border-foreground/10 px-1 text-muted-foreground transition-colors",
                    "hover:bg-background hover:text-foreground disabled:cursor-default disabled:opacity-60",
                    FOCUS_RING
                  )}
                />
              }
            >
              <ChevronDownIcon aria-hidden className="size-3.5" />
            </PanelTrigger>
            <PanelContent layout="card" align="end" className="w-80 gap-3 p-3">
              <span className={LABEL}>Ask another agent</span>
              <Field label="Agent">
                <Select
                  value={agentId ?? ""}
                  onValueChange={(value) => {
                    const next = agents.find((a) => a.id === value)
                    setAgentId(next?.id)
                    setProfileId(next?.profiles[0]?.id)
                  }}
                >
                  <SelectTrigger size="sm" className="min-w-0 flex-1">
                    <SelectValue>
                      <span className="flex min-w-0 items-center gap-2">
                        {agent && <AgentIcon agentId={agent.id} className="size-4" />}
                        <span className="truncate">{agent?.name ?? "Pick an agent"}</span>
                      </span>
                    </SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    {agents.map((a) => (
                      <SelectItem key={a.id} value={a.id}>
                        <span className="flex items-center gap-2">
                          <AgentIcon agentId={a.id} className="size-4" />
                          {a.name}
                        </span>
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
              {agent && (
                <Field label="Profile">
                  <Select value={profileId ?? ""} onValueChange={(value) => setProfileId(value ?? undefined)}>
                    <SelectTrigger size="sm" className="min-w-0 flex-1">
                      <SelectValue>
                        <span className="flex min-w-0 items-center gap-2">
                          {profile && <ProfileIcon profile={profile} agentId={agent.id} className="size-4" />}
                          <span className="truncate">{profile?.name ?? "Pick a profile"}</span>
                        </span>
                      </SelectValue>
                    </SelectTrigger>
                    <SelectContent>
                      {agent.profiles.map((p) => (
                        <SelectItem key={p.id} value={p.id}>
                          <span className="flex items-center gap-2">
                            <ProfileIcon profile={p} agentId={agent.id} className="size-4" />
                            {p.name}
                          </span>
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </Field>
              )}
              {presetProfile && presetProfile.id !== profileId && (
                <p className="text-xs leading-snug text-muted-foreground">
                  This thread asks {agent?.name} on {presetProfile.name} (Ask agents), so that profile is used.
                </p>
              )}
              {agents.length === 0 && (
                <p className="text-xs leading-snug text-muted-foreground">No installed agent has a profile to ask.</p>
              )}
              <Field label="Task" stacked>
                <Textarea
                  value={task}
                  onChange={(event) => setTask(event.target.value)}
                  rows={4}
                  className="max-h-48 min-h-20 text-sm"
                />
              </Field>
              <div className="flex items-center justify-end gap-2">
                <Button type="button" size="sm" variant="ghost" onClick={(event) => {
              takeoff("msg", event.currentTarget, row.fill)
              onPick(row.fill)
            }}>
                  Edit in composer
                </Button>
                <Button type="button" size="sm" disabled={!ready || locked} onClick={go}>
                  <PlayIcon aria-hidden data-icon="inline-start" />
                  Ask {agent?.name ?? "agent"}
                </Button>
              </div>
            </PanelContent>
          </Panel>
        </div>
      )}
    </div>
  )
}

function Field({ label, stacked, children }: { label: string; stacked?: boolean; children: React.ReactNode }) {
  return (
    <div className={cn("flex min-w-0 gap-3", stacked ? "flex-col gap-1.5" : "items-center")}>
      <span className="w-14 shrink-0 text-sm text-muted-foreground">{label}</span>
      {children}
    </div>
  )
}
