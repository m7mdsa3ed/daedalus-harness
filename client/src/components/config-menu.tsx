/* ── One row shape for every setting ──
   Model, effort, permission mode and whatever else an agent invents all render
   through here, in the session menu and in the draft menu alike. The point is
   that a picker driven by ACP and a picker driven by the profile catalog are
   the same control to look at — the difference between them is what happens on
   select, and that is the caller's business, not the row's. */
import type * as acp from "@daedalus/acp"
import * as React from "react"
import { CheckIcon, ChevronsUpDownIcon, PlusIcon, RefreshCwIcon, Trash2Icon } from "lucide-react"
import { Button } from "@/components/ui/button"
import {
  Panel,
  PanelContent,
  PanelItem,
  PanelNote,
  PanelRow,
  PanelSearch,
  PanelSection,
  PanelSeparator,
  PanelSkeletonRow,
  PanelSubmenu,
  PanelTrigger,
  panelFilter,
  usePanel,
} from "@/components/ui/panel"
import { flattenSelectOptions, recommendedValue } from "@/lib/session-options"
import { normalizeSuggestKinds, SUGGEST_KINDS } from "@/lib/suggestions"
import { DEFAULT_UI_GROUPS, normalizeUiGroups, UI_GROUPS } from "@/lib/openui/groups"
import { chatModels, profileSupports, type ModelOption, type ModelRole } from "@/lib/settings"
import { formatTokens } from "@/lib/tokens"
import { cn } from "@/lib/utils"
import { isCostly, type ConfigCost } from "@/lib/config-cost"
import { useAgents, usePersonas, useProfiles } from "@/lib/queries/catalog"
import { AgentIcon, ModelIcon, ProfileIcon } from "@/components/entity-icon"
import { RECENT_SHOWN, recordConfig, sameConfig, useConfigRecents, type RecentConfig } from "@/lib/config-recents"
import { EffortMeter, ModeIcon } from "@/components/composer/option-icons"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"

export interface Choice {
  value: string
  name: string
  /** A mark drawn before the name — a profile's logo, an agent's brand. */
  icon?: React.ReactNode
  /** Optional group label — choices with the same group are rendered under a
      shared heading in the submenu. */
  group?: string
  /** Compact facts shown below the name, useful for model choices. */
  details?: string[]
  /** The agent marks this one as its recommendation (ACP `_meta`, read in
      `selectChoices`) — drawn as a muted suffix, never selected for you. */
  recommended?: boolean
  /** A muted word on the row's end that is a *fact about the choice*, not a
      recommendation — "Not installed". The row stays pickable. */
  note?: string
}

interface ChoiceSection {
  group?: string
  choices: Choice[]
}

/** Collect matching groups together, ordered by their first choice. */
function groupChoices(choices: Choice[]): ChoiceSection[] {
  const sections = new Map<string | undefined, ChoiceSection>()
  for (const choice of choices) {
    let section = sections.get(choice.group)
    if (!section) {
      section = { group: choice.group, choices: [] }
      sections.set(choice.group, section)
    }
    section.choices.push(choice)
  }
  return [...sections.values()]
}

/** The row that makes the list longer, at the foot of a submenu: "Add model…",
    "New profile…", "New project…". A catalog you can pick from and a catalog
    you can only add to from settings are the same menu to look at, and the
    second one sends you three clicks away to name one model. */
export interface MenuAdd {
  label: string
  /** Runs on select; the menu closes first, because every one of these opens
      something (a prompt, a page) that owns the focus next. */
  onSelect: () => void
}

/** Past this many choices the submenu grows a filter box. Under it the list is
    shorter than the box would make it, and a search field over six rows is a
    control asking to be used for nothing. */
const SEARCH_THRESHOLD = 8

/** The one filter rule, under the name the pickers already import. */
export const menuFilter = panelFilter

/** The filter box at the head of a view whose own header is not the panel's
    (`PickerMenu`, the prompt history): the panel's `PanelSearch`, which folds
    into an icon on touch so opening the list never raises a keyboard. A view
    that `PanelSubmenu` draws takes the `search` option instead. */
export function MenuSearchInput({
  label,
  value,
  onChange,
}: {
  label: string
  value: string
  onChange: (value: string) => void
}) {
  return <PanelSearch label={label} value={value} onChange={onChange} />
}


/** Metadata that helps distinguish models before choosing one. Keep the
    catalogue's facts verbatim in meaning; unknown fields stay omitted. */
export function modelChoiceDetails(model: ModelOption): string[] {
  const facts = [
    model.contextWindow ? `${formatTokens(model.contextWindow)} context` : null,
    model.maxOutputTokens ? `${formatTokens(model.maxOutputTokens)} max output` : null,
    model.pricing
      ? `$${model.pricing.input}/$${model.pricing.output} per 1M tokens (in/out)`
      : null,
    model.modalities?.length ? model.modalities.join(", ") : null,
    model.reasoningEfforts.length ? `Effort: ${model.reasoningEfforts.join(", ")}` : null,
  ].filter((fact): fact is string => !!fact)

  return [facts.length ? facts.join(" · ") : undefined, model.description].filter(
    (detail): detail is string => !!detail,
  )
}

/** The add row at the foot of a menu, for the pickers that can grow their own
    catalog. Same shape in a submenu and in the strip's picker.

    ponytail: the caller closes the menu and opens its dialog in the same tick,
    and the menu's own focus-restore fires as it unmounts. The dialog is modal
    and re-traps, so it wins; if a browser is ever seen yanking the caret back
    to the trigger, defer the `onSelect` past the close animation. */
export function MenuAddItem({ add }: { add: MenuAdd }) {
  return (
    <>
      <PanelSeparator />
      <PanelItem onClick={add.onSelect}>
        <PlusIcon className="size-4 text-muted-foreground" />
        {add.label}
      </PanelItem>
    </>
  )
}

/** The add row at the foot of a config panel view. It closes the panel first:
    every caller opens something (a prompt, a page) that owns the focus next. */
export function ConfigAddRow({ add }: { add: MenuAdd }) {
  const panel = usePanel()
  return (
    <PanelSection>
      <PanelRow
        icon={PlusIcon}
        label={add.label}
        onSelect={() => {
          panel?.close()
          add.onSelect()
        }}
      />
    </PanelSection>
  )
}

/** What a row picks from — the submenu's (`MenuRow`), so a picker keeps its props. */
export interface ChoicePick {
  label: string
  value: string
  choices: Choice[]
  onSelect: (value: string) => void
  /** When the catalog this row draws can be added to from here. */
  add?: MenuAdd
  /** What a pick costs a started thread; absent on a draft, which has nothing to lose. */
  cost?: ConfigCost
}

/* What picking in a submenu costs a started thread (`lib/config-cost.ts`): a
   glyph on the row when it restarts the agent or starts the prompt cache over,
   and the sentence at the head of the submenu, so it is read before the pick. */
export function CostMark({ cost }: { cost?: ConfigCost }) {
  if (!cost || !isCostly(cost)) return null
  return <RefreshCwIcon className="size-3 shrink-0 text-muted-foreground" aria-hidden />
}

export function CostNote({ cost }: { cost?: ConfigCost }) {
  if (!cost) return null
  const Icon = isCostly(cost) ? RefreshCwIcon : CheckIcon
  return (
    <div className="flex items-start gap-1.5 px-2 pb-1 pt-1.5 text-xs text-muted-foreground">
      <Icon className="mt-0.5 size-3 shrink-0" aria-hidden />
      <span>{cost.text}</span>
    </div>
  )
}

/** The choices of one pick, filed under their group headings — the body of a
    composer submenu, and of a standalone `ChoicePanel`. `onPicked` runs
    first, so the caller leaves the view (back, or close) before the value moves. */
export function ChoiceList({
  label,
  value,
  choices,
  onSelect,
  onPicked,
}: {
  label: string
  value: string
  /** Already filtered by the caller's search box. */
  choices: Choice[]
  onSelect: (value: string) => void
  onPicked?: () => void
}) {
  const sections = groupChoices(choices)
  const renderChoice = (choice: Choice) => (
    <PanelRow
      key={choice.value}
      leading={choice.icon}
      label={choice.name}
      description={
        choice.details?.length ? (
          <>
            {choice.details.map((detail) => (
              <span key={detail}>{detail}</span>
            ))}
          </>
        ) : undefined
      }
      trailing={
        (choice.note || choice.recommended) && (
          <span className={cn("shrink-0 ps-2 text-xs", choice.note ? "text-destructive" : "text-muted-foreground")}>
            {choice.note ?? "Recommended"}
          </span>
        )
      }
      selected={choice.value === value}
      onSelect={() => {
        onPicked?.()
        if (choice.value && choice.value !== value) onSelect(choice.value)
      }}
    />
  )
  return (
    <>
      <div role="radiogroup" aria-label={label}>
        {sections.map((section) => (
          <PanelSection key={section.group ?? "ungrouped"} label={section.group}>
            {section.choices.map(renderChoice)}
          </PanelSection>
        ))}
      </div>
      {/* Absence is said, because a filter that matches nothing and a
          catalog that is empty look identical as a blank view. */}
      {choices.length === 0 && <PanelNote>No match</PanelNote>}
    </>
  )
}

export function MenuRow({
  label,
  value,
  choices,
  onSelect,
  add,
  cost,
}: ChoicePick) {
  const panel = usePanel()
  const current = choices.find((choice) => choice.value === value)
  const [query, setQuery] = React.useState("")
  const searchable = choices.length > SEARCH_THRESHOLD
  const shown = searchable ? menuFilter(choices, query) : choices

  return (
    <PanelSubmenu
      label={label}
      title={cost?.text}
      trailing={
        <>
          <CostMark cost={cost} />
          {current?.icon}
        </>
      }
      value={<span className="block max-w-28 truncate">{current?.name ?? value}</span>}
      /* The box is about *this* opening of the view, never the last one. */
      onOpenChange={(open) => !open && setQuery("")}
      search={searchable ? { label, value: query, onChange: setQuery } : undefined}
    >
      <CostNote cost={cost} />
      <ChoiceList label={label} value={value} choices={shown} onSelect={onSelect} onPicked={() => panel?.back()} />
      {add && <ConfigAddRow add={add} />}
    </PanelSubmenu>
  )
}

/**
 * One pick as its own panel, for a form rather than the composer's menu: a
 * field-shaped trigger naming the current choice, opening the same grouped,
 * searchable list `MenuRow` draws as a submenu. Picking closes it.
 */
export function ChoicePanel({
  label,
  value,
  choices,
  onSelect,
  placeholder,
  className,
}: Pick<ChoicePick, "label" | "value" | "choices" | "onSelect"> & {
  /** The trigger's words when nothing listed is the value. */
  placeholder?: string
  className?: string
}) {
  const [open, setOpen] = React.useState(false)
  const [query, setQuery] = React.useState("")
  React.useEffect(() => {
    if (!open) setQuery("")
  }, [open])
  const current = choices.find((choice) => choice.value === value)
  const searchable = choices.length > SEARCH_THRESHOLD
  const shown = searchable ? menuFilter(choices, query) : choices
  return (
    <Panel open={open} onOpenChange={setOpen}>
      <PanelTrigger
        render={
          <Button
            variant="outline"
            className={cn("w-full justify-start gap-2 px-3 font-normal", className)}
            aria-label={label}
            title={current?.name ?? placeholder}
          >
            {current?.icon}
            <span className={cn("min-w-0 flex-1 truncate text-start", !current && "text-muted-foreground")}>
              {current?.name ?? placeholder ?? label}
            </span>
            <ChevronsUpDownIcon className="size-3.5 shrink-0 text-muted-foreground" />
          </Button>
        }
      />
      <PanelContent
        align="start"
        sideOffset={6}
        aria-label={label}
        className="w-[min(20rem,calc(100vw-2rem))]"
        search={searchable ? { label, value: query, onChange: setQuery } : undefined}
      >
        <ChoiceList label={label} value={value} choices={shown} onSelect={onSelect} onPicked={() => setOpen(false)} />
      </PanelContent>
    </Panel>
  )
}

/**
 * The recents that still resolve, newest first: the profile exists, is shown,
 * serves the agent, and still lists the model (and the effort, if one was set).
 * `agentId` narrows them to one runtime — a started thread cannot change agent;
 * a draft passes none and may jump between agents. One reading for the menu's
 * rows and the `cycleSetup` chord, so the key never lands on a row the menu hides.
 */
export function useRecentSetups(agentId?: string) {
  const recents = useConfigRecents()
  const profiles = useProfiles()
  return recents.flatMap((config) => {
    if (agentId !== undefined && config.agentId !== agentId) return []
    const profile = profiles.find((p) => p.id === config.profileId)
    if (!profile || profile.hidden || profile.disabled || !profileSupports(profile, config.agentId)) return []
    const models = chatModels(profile.models)
    const model = models.find((m) => m.id === (config.model || profile.defaultModel))
    if (models.length === 0 || (config.model && !model)) return []
    if (config.effort && !model?.reasoningEfforts.includes(config.effort)) return []
    return [{ config, profile, model }]
  })
}

/**
 * The setups this device last switched between, as one-click rows at the head
 * of the config menu. Picking one records both ends, so the setup being left
 * is the next row.
 */
export function RecentConfigsGroup({
  current,
  agentId,
  onPick,
}: {
  current: RecentConfig
  agentId?: string
  onPick: (config: RecentConfig) => void
}) {
  const agents = useAgents()
  const rows = useRecentSetups(agentId)
    .filter(({ config }) => !sameConfig(config, current))
    .slice(0, RECENT_SHOWN)
    .map((row) => ({
      ...row,
      agent: row.config.agentId !== current.agentId ? agents.find((a) => a.id === row.config.agentId) : undefined,
    }))
  if (rows.length === 0) return null
  return (
    <PanelSection label="Recent">
      {rows.map(({ config, profile, model, agent }) => (
        <PanelRow
          key={[config.agentId, config.profileId, config.model, config.effort].join("\u0000")}
          leading={
            agent ? (
              <AgentIcon agentId={agent.id} className="size-4" />
            ) : model?.iconUrl ? (
              <ModelIcon iconUrl={model.iconUrl} className="size-4" />
            ) : (
              <ProfileIcon profile={profile} agentId={config.agentId} className="size-4" />
            )
          }
          label={config.model ? (model?.label ?? config.model) : "Profile default"}
          description={[agent?.name, profile.name, config.effort].filter(Boolean).join(" · ")}
          onSelect={() => {
            recordConfig(current)
            recordConfig(config)
            onPick(config)
          }}
        />
      ))}
    </PanelSection>
  )
}

/**
 * The session's answer settings as one submenu — the same shape as every other
 * row, with how many are on beside the label.
 *
 * Both are *sets*, each a submenu of its own inside this one, a row per entry
 * of a registry — so an entry added there appears here with no edit — and each
 * counts as one setting, on while any entry is:
 *
 * - `suggestions`: which closing blocks answers carry (`SUGGEST_KINDS`);
 * - `ui`: "Draw answers as UI" — which groups of components the model is taught
 *   (`UI_GROUPS`). It is the one setting for the drawn-view lane: empty is off.
 */
export function SessionSettingsSub({
  suggestions,
  ui,
  cost,
}: {
  suggestions: { kinds: readonly string[]; onChange: (kinds: string[]) => void }
  ui: { groups: readonly string[]; onChange: (groups: string[]) => void }
  cost?: ConfigCost
}) {
  const on = (suggestions.kinds.length > 0 ? 1 : 0) + (ui.groups.length > 0 ? 1 : 0)
  return (
    <PanelSubmenu
      label="Session settings"
      title={cost?.text}
      trailing={<CostMark cost={cost} />}
      value={`${on} of 2`}
    >
      <CostNote cost={cost} />
      <PanelSection>
        <SuggestionKindsSub {...suggestions} />
        <UiGroupsSub {...ui} />
      </PanelSection>
    </PanelSubmenu>
  )
}

/**
 * Which closing blocks answers carry, as a submenu of switches: one row per
 * entry of the registry (`lib/suggestions`) with what it does beneath. Each
 * toggle sends the whole new set — the server stages or respawns on a set that
 * differs, so a burst of toggles is one change, not one per row.
 */
function SuggestionKindsSub({
  kinds,
  onChange,
}: {
  kinds: readonly string[]
  onChange: (kinds: string[]) => void
}) {
  const picked = new Set(kinds)
  return (
    <PanelSubmenu
      label="Suggestions"
      value={kinds.length === 0 ? "Off" : `${kinds.length} of ${SUGGEST_KINDS.length}`}
    >
      <PanelSection>
        {SUGGEST_KINDS.map((kind) => (
          <PanelRow
            key={kind.id}
            icon={kind.icon}
            label={kind.label}
            description={kind.description}
            wrap
            multiple
            selected={picked.has(kind.id)}
            onSelect={() => {
              const next = new Set(picked)
              if (next.has(kind.id)) next.delete(kind.id)
              else next.add(kind.id)
              onChange(normalizeSuggestKinds([...next]))
            }}
          />
        ))}
      </PanelSection>
    </PanelSubmenu>
  )
}

/**
 * "Draw answers as UI": which component groups a drawn view may use, as a
 * submenu of checkboxes drawn from the registry (`lib/openui/groups`). The set
 * is the whole setting — empty is off. `layout` is the master row (the root
 * `Stack` lives there): unticking it turns the lane off and disables the rest,
 * ticking it from off turns every group on. Each toggle sends the whole new
 * set, like the suggestions above, so a burst coalesces into one change.
 */
function UiGroupsSub({
  groups,
  onChange,
}: {
  groups: readonly string[]
  onChange: (groups: string[]) => void
}) {
  const picked = new Set(normalizeUiGroups(groups))
  const enabled = picked.size > 0
  return (
    <PanelSubmenu label="Draw answers as UI" value={enabled ? `${picked.size} of ${UI_GROUPS.length}` : "Off"}>
      <PanelSection>
        {UI_GROUPS.map((group) => {
          const master = group.id === "layout"
          return (
            <PanelRow
              key={group.id}
              label={group.label}
              description={group.caption}
              wrap
              multiple
              selected={picked.has(group.id)}
              disabled={!master && !enabled}
              onSelect={() => {
                const checked = !picked.has(group.id)
                if (master) return onChange(checked ? [...DEFAULT_UI_GROUPS] : [])
                const next = new Set(picked)
                if (checked) next.add(group.id)
                else next.delete(group.id)
                onChange(normalizeUiGroups([...next]))
              }}
            />
          )
        })}
      </PanelSection>
    </PanelSubmenu>
  )
}

/**
 * The same row, for a setting whose choices have not been learned yet.
 *
 * A menu that simply leaves the row out until the probe answers is a menu that
 * changes height and order under the pointer, and — worse — one that says this
 * agent has no model to pick for as long as the spawn takes. Drawn disabled and
 * with the value skeletoned, which is the same bargain the project page's tiles
 * make: a shape that is waiting, never a zero.
 */
const NO_PERSONA = "__none__"

/** The thread's persona (Settings › Personas), one of the library or none.
    Draws nothing while the library is empty and none is picked. */
export function PersonaRow({
  value,
  onSelect,
  cost,
}: {
  value: string | null | undefined
  onSelect: (personaId: string | null) => void
  cost?: ConfigCost
}) {
  const personas = usePersonas()
  if (personas.length === 0 && !value) return null
  return (
    <MenuRow
      label="Persona"
      value={value || NO_PERSONA}
      choices={[
        { value: NO_PERSONA, name: "None" },
        ...personas.map((p) => ({ value: p.id, name: p.name, ...(p.description ? { details: [p.description] } : {}) })),
      ]}
      onSelect={(picked) => onSelect(picked === NO_PERSONA ? null : picked)}
      cost={cost}
    />
  )
}

export function MenuRowSkeleton({ label }: { label: string }) {
  return (
    <PanelRow
      label={label}
      disabled
      value={<PanelSkeletonValue />}
    />
  )
}

/** The value slot of a row that is waiting — the panel's own shimmer. */
function PanelSkeletonValue() {
  return <span aria-hidden className="skeleton-shimmer block h-3 w-14 rounded-md bg-muted" />
}

/** One role→model entry of the thread's helper map (docs/model-roles.md). */
export interface HelperModelRow {
  role: string
  model: string
}

const SESSION_MODEL_CHOICE = "__session_model__"

/**
 * The thread's helper models, as a submenu: a row per role, each picking the
 * model a subagent spawned on that role runs on (docs/model-roles.md). Chosen
 * on the draft menu and edited on a started thread — a spawn input, so a change
 * costs a respawn and the caller routes it accordingly.
 *
 * Each assigned role gets one model picker (`""` = the session model), plus a
 * Remove action. The models are the Model row's own choices — the profile's
 * catalog where it has one, the agent's own list where it defers (the virtual
 * Default), which the server then passes through as written. Drawn only when
 * both lists have something in them. One entry per role, so Add appears only
 * while some role is still unassigned.
 */
export function HelperModelsSub({
  rows,
  roles,
  models,
  onChange,
  cost,
}: {
  rows: HelperModelRow[]
  /** The whole `model_roles` vocabulary, in its own order. */
  roles: ModelRole[]
  /** The Model row's choices, minus its own "default" row. */
  models: Choice[]
  onChange: (next: HelperModelRow[]) => void
  cost?: ConfigCost
}) {
  if (roles.length === 0 || models.length === 0) return null
  const modelChoices: Choice[] = [{ value: SESSION_MODEL_CHOICE, name: "Session model" }, ...models]
  const used = new Set(rows.map((row) => row.role))
  const addRole = roles.find((role) => !used.has(role.id))
  const replace = (index: number, patch: Partial<HelperModelRow>) =>
    onChange(rows.map((row, i) => (i === index ? { ...row, ...patch } : row)))
  const remove = (index: number) => onChange(rows.filter((_, i) => i !== index))

  return (
    <PanelSubmenu
      label="Helper models"
      title={cost?.text}
      trailing={<CostMark cost={cost} />}
      value={rows.length > 0 ? rows.length : undefined}
    >
      <CostNote cost={cost} />
      <PanelSection>
        {rows.map((row, index) => {
          const role = roles.find((r) => r.id === row.role)
          const model = models.find((m) => m.value === row.model)
          return (
            <PanelSubmenu
              key={`${row.role}-${index}`}
              label={role?.label ?? row.role}
              value={model?.name ?? (row.model || "Session model")}
            >
              <PanelSection>
                <MenuRow
                  label="Model"
                  value={row.model}
                  choices={modelChoices}
                  onSelect={(model) => replace(index, { model })}
                />
              </PanelSection>
              <PanelSection>
                <RemoveRow onRemove={() => remove(index)} />
              </PanelSection>
            </PanelSubmenu>
          )
        })}
      </PanelSection>
      {/* Not `ConfigAddRow`: that one closes because its callers open a
          dialog, and here the new row has to stay in view to be filled. */}
      <PanelSection>
        {addRole ? (
          <PanelRow
            icon={PlusIcon}
            label="Add helper model"
            onSelect={() => onChange([...rows, { role: addRole.id, model: "" }])}
          />
        ) : (
          <PanelNote>Every role is assigned</PanelNote>
        )}
      </PanelSection>
    </PanelSubmenu>
  )
}

/** Removing a role's row takes its view off the stack with it. */
function RemoveRow({ onRemove }: { onRemove: () => void }) {
  const panel = usePanel()
  return (
    <PanelRow
      icon={Trash2Icon}
      label="Remove"
      onSelect={() => {
        panel?.back()
        onRemove()
      }}
    />
  )
}

/** A select option's choices, flattened out of any groups the agent used. */
export const selectChoices = (option: acp.SessionConfigOption): Choice[] => {
  if (option.type !== "select") return []
  const recommended = recommendedValue(option)
  return flattenSelectOptions(option.options).map((choice) => ({
    value: choice.value,
    name: choice.name,
    recommended: choice.value === recommended,
  }))
}

/** The composer's thread-settings chip. */
export const PILL =
  "h-6 min-w-0 shrink gap-1 border-0 bg-transparent ps-1 pe-2 text-xs text-muted-foreground hover:bg-muted hover:text-foreground aria-expanded:bg-muted data-popup-open:bg-muted pointer-coarse:h-8 pointer-coarse:ps-2 pointer-coarse:pe-3"

/**
 * The words on the settings chip, shared by the draft's trigger and the started
 * thread's so the two cannot drift. One line, read as a priority ladder: the
 * model (the only piece that ellipsizes), then effort as a compact meter and
 * its word, then the permission mode's glyph and its word, then the profile the
 * model is actually billed through.
 *
 * **The width is the row's, not the panel's.** The chip shares the composer's
 * send-side toolbar with whatever that moment needs (a completion, a length, an
 * expand key, voice, Send), so a wide panel with a busy row leaves it no more
 * room than a phone does — and a 40rem panel breakpoint was answering the wrong
 * question. The toolbar's control group is an `@container` and the chip climbs
 * inside it (`--container-pill-md|lg|xl`, index.css), each step buying its own
 * fact and the room to say the last one: marks and model name alone, then the
 * effort's word beside its meter, then the mode's word beside its glyph, then
 * the profile.
 *
 * **What is dropped is never a claim.** Every rung left off is still in the
 * `title` and the trigger's accessible name, so a phone reads the whole set
 * from the label while seeing three of its facts. That is also why the profile
 * arrives last and not first: it changes what the model costs, not what it is,
 * and it is the one fact whose absence the menu one tap away answers exactly.
 *
 * `effortLevel` is the pick's position in the agent's own ordered list, so the
 * meter needs no vocabulary. The mode's glyph is a keyword match with a neutral
 * fallback (and a warning tint on the risky concepts), so a miss costs a generic
 * glyph, never a wrong claim.
 */
export function PillLabel({
  model,
  effort,
  effortLevel,
  mode,
  modeId,
  profile,
}: {
  model: string
  effort?: string | null
  effortLevel?: { index: number; count: number } | null
  mode?: string
  modeId?: string
  /** The provider pair this thread runs on — the model's price and endpoint,
      which no mark in the trigger says once the model has its own icon. */
  profile?: string
}) {
  return (
    <span className="flex min-w-0 max-w-52 items-center gap-1.5 @pill-md:max-w-64 @pill-lg:max-w-80 @pill-xl:max-w-96 @pill-2xl:max-w-[28rem]">
      <span className="flex min-w-0 items-baseline gap-1">
        <span className="min-w-0 truncate font-medium text-foreground">{model}</span>
      </span>
      {effort && (
        <span
          className="flex shrink-0 items-center gap-1 capitalize"
          title={`Effort: ${effort}`}
        >
          {effortLevel ? (
            <EffortMeter index={effortLevel.index} count={effortLevel.count} />
          ) : null}
          {/* A meter is a reading of its own, so the word may wait for room. An
              effort with no place in an ordered list has nothing but the word —
              that one is never dropped. */}
          <span className={cn(effortLevel ? "hidden @pill-lg:inline" : "inline")}>{effort}</span>
        </span>
      )}
      {mode && (
        <span
          className="flex shrink-0 items-center gap-1"
          title={`Mode: ${mode}`}
          aria-label={`Mode: ${mode}`}
        >
          <ModeIcon id={modeId} name={mode} />
          <span className="hidden @pill-xl:inline">{mode}</span>
        </span>
      )}
      {profile && (
        /* Its own rule and its own tone: the three facts before it are about the
           answer, this one is about who is paid for it, and a gap alone read
           them as one long name. */
        <span
          className="hidden min-w-0 items-baseline gap-1.5 border-s border-border/70 ps-1.5 @pill-2xl:flex"
          title={`Profile: ${profile}`}
        >
          <span className="min-w-0 truncate">{profile}</span>
        </span>
      )}
    </span>
  )
}
