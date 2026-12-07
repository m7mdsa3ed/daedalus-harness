import { BotIcon, ChevronsUpDownIcon } from "lucide-react"
import { AgentIcon, EntityIcon, ModelIcon, ProfileIcon } from "@/components/entity-icon"
import { AvatarGroup } from "@/components/ui/avatar"
import { Button } from "@/components/ui/button"
import { Panel, PanelContent, PanelNote, PanelRow, PanelSection, PanelTrigger } from "@/components/ui/panel"
import { levelOf, withEffortIcons, withModeIcons } from "@/components/composer/option-icons"
import { type ChoicePick, MenuRow, PersonaRow, PILL, PillLabel, modelChoiceDetails, selectChoices } from "@/components/config-menu"
import * as React from "react"
import { optionKey, shownOptions, useAgentOptions, useProbeStatus } from "@/lib/agent-options"
import { Spinner } from "@/components/ui/spinner"
import { useActionsContext } from "./actions-context"
import { useWorkflowEditor } from "./editor-context"
import { currentChoiceLabel, partitionSessionOptions } from "@/lib/session-options"
import { chatModels, profileSupports, servesChat } from "@/lib/settings"
import { useAgents, useAgentsStatus, useProfiles } from "@/lib/queries/catalog"
import { cn } from "@/lib/utils"
import { fieldClass } from "./styles"
import type { FieldSpec, WorkflowNode } from "./workflows-api"

/**
 * The agent.run step's spawn settings as the composer draws them: one pill
 * naming the pair and its model, opening the draft menu's rows (Agent,
 * Profile, Model, Effort, Persona, then the agent's own Mode and options).
 * The node still stores the flat keys the server validates and runs on;
 * this is only how they are picked. The agent's options are the ones a
 * thread last remembered for the pair: a step has no process to probe.
 */

/** The keys the panel owns; the inspector draws them nowhere else. */
export const PAIR_KEYS = ["agentId", "profileId", "model", "effort", "modeId", "personaId", "configChoices"] as const

const DEFAULT_CHOICE = "__default__"
const PROJECT_PAIR = "__project__"

export function fieldsWithoutPair(fields: FieldSpec[]): FieldSpec[] {
  if (!fields.some((f) => f.editor === "agentPair")) return fields
  return fields.filter((f) => f.editor === "agentPair" || !(PAIR_KEYS as readonly string[]).includes(f.key))
}

const str = (v: unknown) => (typeof v === "string" ? v : "")
const isExpr = (v: unknown) => typeof v === "string" && v.startsWith("=")

export function AgentPairEditor({ node, onPatch, readOnly }: { node: WorkflowNode; onPatch: (patch: Record<string, unknown>) => void; readOnly?: boolean }) {
  const c = node.config ?? {}
  const agents = useAgents()
  const profiles = useProfiles()
  const { status } = useAgentsStatus()
  const missing = new Set((status?.agents ?? []).filter((a) => !a.installed).map((a) => a.agentId))

  const agentId = str(c.agentId)
  const profileId = str(c.profileId)
  const model = str(c.model)
  const effort = str(c.effort)
  const modeId = str(c.modeId)
  const choices = c.configChoices && typeof c.configChoices === "object" && !Array.isArray(c.configChoices) ? (c.configChoices as Record<string, string | boolean>) : {}
  const scripted = PAIR_KEYS.some((k) => isExpr(c[k]))

  const agent = agents.find((a) => a.id === agentId)
  const profile = profiles.find((p) => p.id === profileId)
  const agentProfiles = profiles.filter((p) => profileSupports(p, agentId) && servesChat(p) && (p.id === profileId || (!p.hidden && !p.disabled)))
  /* A saved profile that no longer serves the agent stays listed and says so, rather than reading as a bare id. */
  const strayProfile = profile && !agentProfiles.includes(profile) ? profile : undefined

  const known = useAgentOptions(
    optionKey(profileId, agentId),
    agentProfiles.filter((p) => p.id !== profileId).map((p) => optionKey(p.id, agentId)),
  )
  const agentOptions = partitionSessionOptions(shownOptions(known, choices, model, effort), new Set(known.modes?.availableModes.map((m) => m.id) ?? []))
  const modes = known.modes && known.modes.availableModes.length > 1 ? known.modes : null

  /* Ask the pair directly when the menu opens, as the draft menu does: one probe per pair per
     page-load, a no-op once known. The workflow's project is the cwd its threads spawn in. */
  const actions = useActionsContext()
  const { projectId } = useWorkflowEditor()
  const [open, setOpen] = React.useState(false)
  const probe = useProbeStatus(optionKey(profileId, agentId))
  const canProbe = !!(open && agentId && profileId && projectId && profile && agentProfiles.includes(profile))
  React.useEffect(() => {
    if (canProbe) void actions.learnAgentOptions(profileId, agentId, projectId!)
  }, [canProbe, actions, profileId, agentId, projectId])

  const models = chatModels(profile?.models ?? [])
  const resolvedModel = models.find((m) => m.id === (model || profile?.defaultModel))
  const overridden = models.length > 0
  const spawnEfforts = resolvedModel?.reasoningEfforts ?? []
  const profileEffort = overridden && spawnEfforts.length > 0
  const liveEffort = profileEffort ? undefined : agentOptions.effort
  const optionValue = (o?: { type: string; currentValue?: unknown }) => (o?.type === "select" ? String(o.currentValue ?? "") : "")

  const set = (patch: Record<string, unknown>) => {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(patch)) out[k] = v === "" || v === null ? undefined : v
    onPatch(out)
  }
  const clearSpawn = { model: "", effort: "", modeId: "", configChoices: undefined }

  /* The draft menu's rule: keep the profile when it serves the new agent, else the first shown one that does. */
  const chooseAgent = (next: string) => {
    if (next === PROJECT_PAIR) return set({ agentId: "", profileId: "", ...clearSpawn })
    const keep = profile && profileSupports(profile, next) && !profile.hidden && !profile.disabled ? profile : profiles.find((p) => profileSupports(p, next) && servesChat(p) && !p.hidden && !p.disabled)
    set({ agentId: next, profileId: keep?.id ?? "", ...clearSpawn })
  }

  const agentPick: ChoicePick = {
    label: "Agent",
    value: agentId || PROJECT_PAIR,
    choices: [
      { value: PROJECT_PAIR, name: "Project default", details: ["The project's own agent and profile"] },
      ...agents.map((a) => ({ value: a.id, name: a.name, icon: <AgentIcon agentId={a.id} className="size-4" />, note: missing.has(a.id) ? "Not installed" : undefined })),
    ],
    onSelect: chooseAgent,
  }
  const profilePick: ChoicePick = {
    label: "Profile",
    value: profileId,
    choices: [
      ...(strayProfile ? [{ value: strayProfile.id, name: strayProfile.name, icon: <ProfileIcon profile={strayProfile} className="size-4" />, note: "Not for this agent" }] : []),
      ...agentProfiles.map((p) => ({ value: p.id, name: p.name, icon: <ProfileIcon profile={p} agentId={agentId} className="size-4" /> })),
    ],
    onSelect: (id) => set({ profileId: id, model: "", effort: "" }),
  }
  const modelPick: ChoicePick | null = overridden
    ? {
        label: "Model",
        value: model || DEFAULT_CHOICE,
        choices: [
          { value: DEFAULT_CHOICE, name: "Profile default" },
          ...models.map((m) => ({ value: m.id, name: m.label, icon: <ModelIcon iconUrl={m.iconUrl} className="size-4" />, group: m.group || undefined, details: modelChoiceDetails(m) })),
        ],
        onSelect: (v) => set({ model: v === DEFAULT_CHOICE ? "" : v, effort: "" }),
      }
    : agentOptions.model
      ? {
          label: "Model",
          value: optionValue(agentOptions.model),
          choices: selectChoices(agentOptions.model).map((ch) => ({ ...ch, icon: <BotIcon className="size-4 text-muted-foreground" /> })),
          onSelect: (v) => set({ model: v }),
        }
      : null
  const effortPick: ChoicePick | null = profileEffort
    ? {
        label: "Effort",
        value: effort || DEFAULT_CHOICE,
        choices: withEffortIcons([{ value: DEFAULT_CHOICE, name: "Default" }, ...spawnEfforts.map((e) => ({ value: e, name: e }))]),
        onSelect: (v) => set({ effort: v === DEFAULT_CHOICE ? "" : v }),
      }
    : liveEffort
      ? { label: "Effort", value: optionValue(liveEffort), choices: withEffortIcons(selectChoices(liveEffort)), onSelect: (v) => set({ effort: v }) }
      : null

  const modelLabel = !agentId
    ? "Project default"
    : overridden
      ? (resolvedModel?.label ?? (model || "Profile default"))
      : agentOptions.model
        ? currentChoiceLabel(agentOptions.model)
        : (agent?.name ?? agentId)
  const effortLabel = profileEffort ? effort || null : liveEffort ? currentChoiceLabel(liveEffort) : null
  const modeLabel = modes?.availableModes.find((m) => m.id === (modeId || modes.currentModeId))?.name
  const profileName = profile && !profile.virtual ? profile.name : null
  const title = [modelLabel, effortLabel, modeLabel, profileName].filter(Boolean).join(" · ")

  const marks = !agentId ? (
    <BotIcon className="size-4 text-muted-foreground" />
  ) : resolvedModel?.iconUrl ? (
    <AvatarGroup className="-space-x-1">
      <AgentIcon agentId={agentId} className="size-4 ring-2 ring-background" />
      <EntityIcon src={resolvedModel.iconUrl} fallback={<ProfileIcon profile={profile} agentId={agentId} className="size-4 ring-2 ring-background" />} className="size-4 ring-2 ring-background" />
    </AvatarGroup>
  ) : profile?.logoUrl ? (
    <AvatarGroup className="-space-x-1">
      <AgentIcon agentId={agentId} className="size-4 ring-2 ring-background" />
      <ProfileIcon profile={profile} agentId={agentId} className="size-4 ring-2 ring-background" />
    </AvatarGroup>
  ) : profile ? (
    <ProfileIcon profile={profile} agentId={agentId} className="size-4" />
  ) : (
    <AgentIcon agentId={agentId} className="size-4" />
  )

  return (
    <div className="grid gap-1.5">
      <span className="text-[13px] font-medium">Agent</span>
      <Panel open={open} onOpenChange={setOpen}>
        <PanelTrigger
          disabled={readOnly}
          render={
            <Button variant="ghost" className={cn(PILL, fieldClass, "h-9 w-full justify-start rounded-md border px-3 text-sm pointer-coarse:h-10", strayProfile && "border-[var(--wf-bad)]")} title={title} aria-label={`Agent: ${title}`}>
              {marks}
              <span className="min-w-0 flex-1 text-start @container">
              <PillLabel model={modelLabel} profile={profileName ?? undefined} effort={effortLabel} effortLevel={profileEffort ? levelOf(spawnEfforts, effort) : liveEffort ? levelOf(selectChoices(liveEffort).map((ch) => ch.value), optionValue(liveEffort)) : null} mode={modeLabel} modeId={modeId || modes?.currentModeId} />
              </span>
              <ChevronsUpDownIcon className="size-3.5 shrink-0 text-[var(--wf-ink-3)]" />
            </Button>
          }
        />
        <PanelContent side="bottom" align="start" sideOffset={6} aria-label="Agent settings" className="w-[min(20rem,calc(100vw-2rem))]">
          {strayProfile ? <PanelNote>The saved profile, {strayProfile.name}, does not serve this agent. Pick one that does.</PanelNote> : null}
          {scripted ? (
            <PanelNote>Some of these are set by an expression in the step's JSON. Picking here replaces it.</PanelNote>
          ) : null}
          <PanelSection label="Run this turn with">
            <MenuRow {...agentPick} />
            {agentId ? <MenuRow {...profilePick} /> : null}
            {agentId && modelPick ? <MenuRow {...modelPick} /> : null}
            {agentId && effortPick ? <MenuRow {...effortPick} /> : null}
            <PersonaRow value={str(c.personaId) || null} onSelect={(personaId) => set({ personaId })} />
          </PanelSection>
          {agentId && (modes || agentOptions.rest.length > 0) ? (
            <PanelSection label="Agent options">
              {modes ? (
                <MenuRow
                  label="Mode"
                  value={modeId || modes.currentModeId}
                  choices={withModeIcons(modes.availableModes.map((m) => ({ value: m.id, name: m.name })))}
                  onSelect={(v) => set({ modeId: v })}
                />
              ) : null}
              {agentOptions.rest.map((option) =>
                option.type === "select" ? (
                  <MenuRow key={option.id} label={option.name} value={option.currentValue} choices={selectChoices(option)} onSelect={(v) => set({ configChoices: { ...choices, [option.id]: v } })} />
                ) : (
                  <PanelRow key={option.id} label={option.name} multiple selected={option.currentValue} onSelect={() => set({ configChoices: { ...choices, [option.id]: !option.currentValue } })} />
                ),
              )}
            </PanelSection>
          ) : null}
          {agentId && !overridden && !agentOptions.model && !modes ? (
            probe === "asking" ? (
              <PanelNote>
                <span className="inline-flex items-center gap-1.5"><Spinner className="size-3" /> Asking the agent for its models and options…</span>
              </PanelNote>
            ) : probe === "failed" ? (
              <PanelSection>
                <PanelNote>Could not ask the agent for its options.</PanelNote>
                <PanelRow label="Try again" onSelect={() => projectId && void actions.learnAgentOptions(profileId, agentId, projectId, true)} />
              </PanelSection>
            ) : probe === "done" ? (
              <PanelNote>This agent offers no model or options to pick.</PanelNote>
            ) : !profile || !agentProfiles.includes(profile) ? null : (
              <PanelNote>This agent's models and options are not known yet.</PanelNote>
            )
          ) : null}
        </PanelContent>
      </Panel>
    </div>
  )
}
