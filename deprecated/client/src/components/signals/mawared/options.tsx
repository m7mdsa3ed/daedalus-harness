import * as React from "react"
import { ChevronsUpDownIcon, CornerDownLeftIcon } from "lucide-react"
import { Panel, PanelContent, PanelGroup, PanelItem, PanelLabel, PanelRadioGroup, PanelRadioItem, PanelTrigger, panelFilter } from "@/components/ui/panel"
import { isExpr } from "./completion"
import { fieldClass } from "./styles"
import { useDependency, useMcpTool } from "./option-hooks"
import { useAgents, useAgentsStatus, useMcpServers, usePersonas, useProfiles } from "@/lib/queries/catalog"
import { optionKey, useAgentOptions } from "@/lib/agent-options"
import { useWorkflowsMeta } from "./meta"
import { useWorkflowCatalog } from "./hooks"
import type { FieldSource, WorkflowNode } from "./workflows-api"
import { cn } from "@/lib/utils"
import { AgentIcon, McpIcon, ProfileIcon } from "@/components/entity-icon"
import { mcpSubtitle, profileSupports, servesChat } from "@/lib/settings"

/**
 * Live choices for builder fields (presets, MCP tools, events...), shared by
 * node fields and the nested forms of JSON values.
 */

/** `alias` is a second stored spelling of the same choice (an MCP row's id beside its name): it finds the option, a pick still writes `value`. */
/** `unlisted` names a stored value the list no longer offers (a hidden or disabled profile): the trigger says it by name, the list does not show it. */
export type Option = { value: string; label: string; description?: string; group?: string; icon?: React.ReactNode; alias?: string; unlisted?: boolean }

export type OptionsResult = { options: Option[]; loading: boolean; hint?: string }

export type OptionsProps = {
  source?: FieldSource
  /** Static choices when there is no source. */
  options?: Option[]
  /** Value of the field the choices depend on (mcpTools -> server, asteriskDevices -> clientId). */
  dependency?: unknown
  nodes: WorkflowNode[]
  /** Step left out of the "nodes" source (the one being edited). */
  selfId?: string
  children: (r: OptionsResult) => React.ReactNode
}

/* Harness sources: the profiles, agents and personas the harness owns (mawared's presets, voices,
   Asterisk and provider sources have no counterpart here and are not offered). */
/* The composer's rule (session-config.tsx): with an Agent picked, only the shown profiles that
   serve it and its chat; without one, every agent's, each virtual Default named for its agent. */
function ProfilesSource({ dependency, children }: OptionsProps) {
  const profiles = useProfiles()
  const agents = useAgents()
  const agentId = typeof dependency === "string" && !dependency.startsWith("=") ? dependency : ""
  const agentName = (id: string) => agents.find((a) => a.id === id)?.name ?? id
  const offered = (p: (typeof profiles)[number]) => !p.hidden && !p.disabled && servesChat(p) && (!agentId || profileSupports(p, agentId))
  return children({
    loading: false,
    // Every profile is named; only the offered ones are listed, so a step already on another still reads as its name.
    options: profiles.map((p) => {
      const owner = p.virtual ? p.id.slice("default:".length) : agentId
      const listed = offered(p)
      return {
        value: p.id,
        label: p.virtual && !agentId ? `Default · ${agentName(owner)}` : p.name,
        description: !listed ? (p.disabled ? "Disabled" : p.hidden ? "Hidden" : undefined) : p.virtual ? "No credentials: the agent's own login" : (p.defaultModel ?? undefined),
        icon: <ProfileIcon profile={p} agentId={owner || undefined} className="size-4" />,
        unlisted: !listed,
      }
    }),
  })
}
/* The draft menu's Agent row (draft-config.tsx): the runtime's mark, and a measured missing binary named. */
function AgentsSource({ children }: OptionsProps) {
  const agents = useAgents()
  const { status } = useAgentsStatus()
  const missing = new Set((status?.agents ?? []).filter((a) => !a.installed).map((a) => a.agentId))
  return children({
    loading: false,
    options: agents.map((a) => ({
      value: a.id,
      label: a.name,
      description: missing.has(a.id) ? "Not installed" : undefined,
      icon: <AgentIcon agentId={a.id} className="size-4" />,
    })),
  })
}
function PersonasSource({ children }: OptionsProps) {
  const personas = usePersonas()
  return children({ loading: false, options: personas.map((p) => ({ value: p.id, label: p.name, description: p.description ?? undefined })) })
}
/* An agent's modes are the binary's, not a profile's: any profile's probe of
   that agent answers, the virtual Default first. Display-only; nothing is
   probed from here, and a typed id still goes through. */
function AgentModesSource({ dependency, children }: OptionsProps) {
  const agentId = typeof dependency === "string" && !dependency.startsWith("=") ? dependency : ""
  const profiles = useProfiles()
  const known = useAgentOptions(
    optionKey(`default:${agentId}`, agentId),
    profiles.map((p) => optionKey(p.id, agentId)),
  )
  if (!agentId) return children({ loading: false, options: [], hint: "Pick an Agent first, or type a mode id." })
  const modes = known.modes?.availableModes ?? []
  return children({
    loading: false,
    hint: modes.length === 0 ? "This agent's modes are not known yet: start a thread with it once, or type a mode id." : undefined,
    options: modes.map((m) => ({ value: m.id, label: m.name, description: m.description ?? undefined })),
  })
}
function McpServersSource({ children }: OptionsProps) {
  const servers = useMcpServers()
  const meta = useWorkflowsMeta()
  const builtin = (meta.data?.builtinMcp ?? []).map((s) => ({ value: s.name, label: s.name, description: s.description }))
  // The runtime takes a row's id as well as its name (resolveServer), so a step holding the id is still this row.
  const configured = servers.map((s) => ({ value: s.name, alias: s.id, label: s.name, description: mcpSubtitle(s), icon: <McpIcon server={s} className="size-4" /> }))
  return children({ loading: false, hint: configured.length === 0 ? "Add MCP servers in Settings > MCP servers, or type a name." : undefined, options: [...builtin, ...configured] })
}
function McpToolsSource({ dependency, children }: OptionsProps) {
  const t = useMcpTool(dependency, undefined)
  return children({
    loading: t.loading,
    hint: t.serverProblem ?? (t.toolsError ? "Could not reach the server." : undefined),
    options: t.tools.map((x) => ({ value: x.name, label: x.name, description: x.description ?? undefined })),
  })
}

function CatalogSource({ source, children }: OptionsProps) {
  const q = useWorkflowCatalog()
  const defs = useWorkflowsMeta().data?.eventDefs
  const d = q.data
  // Registry facts on each event: claim events reach one workflow; platform events cannot be emitted by a step.
  const eventNote = (name: string) => {
    const def = defs?.find((e) => e.name === name)
    if (!def) return ""
    return [def.delivery === "claim" ? "one handler" : null, def.owner === "system" ? "platform" : null].filter(Boolean).join(" · ")
  }
  const options: Option[] =
    source === "workflows" || source === "signals"
      ? (d?.workflows ?? []).map((w) => ({ value: w.slug, alias: w.id, label: w.name, description: `${w.slug}${w.published ? "" : " · not published"}` }))
      : source === "resources"
        ? (d?.resources ?? []).map((r) => ({ value: r.name, label: r.name, description: r.description ?? `capacity ${r.capacity}` }))
        : (d?.events ?? []).map((e) => {
            const note = eventNote(e.name)
            return { value: e.name, label: e.name, description: note ? `${e.description} (${note})` : e.description }
          })
  return children({ loading: q.isLoading, options })
}
function StaticSource({ source, options, nodes, selfId, children }: OptionsProps) {
  if (source === "nodes") {
    return children({ loading: false, options: nodes.filter((n) => n.id !== selfId).map((n) => ({ value: n.id, label: n.name ?? n.id, description: n.type })) })
  }
  return children({ loading: false, options: options ?? [] })
}

const SOURCES: Partial<Record<FieldSource, (p: OptionsProps) => React.ReactNode>> = {
  profiles: ProfilesSource,
  agents: AgentsSource,
  agentModes: AgentModesSource,
  personas: PersonasSource,
  mcpServers: McpServersSource,
  mcpTools: McpToolsSource,
  workflows: CatalogSource,
  signals: CatalogSource,
  resources: CatalogSource,
  events: CatalogSource,
}

/** Mounts only the query its source needs. */
export function Options(props: OptionsProps) {
  const Source = (props.source && SOURCES[props.source]) || StaticSource
  return <>{Source(props)}</>
}

/** A searchable picker in the app's Panel that still accepts a typed value or an expression. */
export function Picker({ value, options, onChange, placeholder, loading, hint, compact }: { value: string; options: Option[]; onChange: (v: string | undefined) => void; placeholder?: string; loading?: boolean; hint?: string; compact?: boolean }) {
  const [open, setOpen] = React.useState(false)
  const [query, setQuery] = React.useState("")
  const current = options.find((o) => o.value === value) ?? options.find((o) => o.alias === value)
  const chosen = current?.value ?? value
  const listed = options.filter((o) => !o.unlisted)
  const shown = panelFilter(
    listed.map((o) => ({ ...o, name: o.label, hint: o.description })),
    query,
  )
  const groups = [...new Set(shown.map((o) => o.group ?? ""))]
  const typed = query.trim()
  const pick = (v: string | undefined) => {
    onChange(v)
    setOpen(false)
  }
  return (
    <Panel
      open={open}
      onOpenChange={(next: boolean) => {
        setOpen(next)
        if (!next) setQuery("")
      }}
    >
      {/* min-w-0 + shrink: a long label or description would otherwise set the sheet's width. */}
      <PanelTrigger className={cn(fieldClass, "flex w-full rounded-md border outline-none focus-visible:ring-[3px] min-w-0 shrink items-center justify-start gap-2 overflow-hidden text-left text-sm font-normal", compact ? "h-8 px-2.5" : "h-9 px-3")}>
        {current?.icon}
        <span className={cn("min-w-0 flex-1 truncate", !value && "text-[var(--wf-ink-3)]", isExpr(value) && "wf-mono text-xs")}>
          {current?.label ?? (value || placeholder || "Choose…")}
        </span>
        {current?.description ? <span className="hidden min-w-0 max-w-[45%] shrink truncate text-xs text-[var(--wf-ink-3)] sm:inline">{current.description}</span> : null}
        <ChevronsUpDownIcon className="size-3.5 shrink-0 text-[var(--wf-ink-3)]" />
      </PanelTrigger>
      <PanelContent align="start" className={cn("wf-scope max-h-96 max-w-[min(32rem,var(--available-width))] min-w-72 overflow-y-auto")} search={{ value: query, onChange: setQuery, label: "options" }}>
        {typed && !options.some((o) => o.value === typed) ? (
          <PanelGroup>
            <PanelLabel>Use as typed</PanelLabel>
            <PanelItem onClick={() => pick(typed)}>
              <CornerDownLeftIcon className="size-3.5" />
              <span className="wf-mono min-w-0 truncate text-xs">{typed}</span>
            </PanelItem>
          </PanelGroup>
        ) : null}
        {shown.length === 0 ? (
          <p className="px-2.5 py-2 text-xs text-[var(--wf-ink-3)]">{loading ? "Loading…" : hint ?? (listed.length ? "No matches. Use what you typed above." : "Nothing to choose from yet. Type a value to use it as-is.")}</p>
        ) : null}
        <PanelRadioGroup value={chosen} onValueChange={(v) => pick(v)}>
          {groups.map((g) => (
            <PanelGroup key={g || "all"}>
              {g ? <PanelLabel>{g}</PanelLabel> : null}
              {shown
                .filter((o) => (o.group ?? "") === g)
                .map((o) => (
                  <PanelRadioItem key={`${g}:${o.value}`} value={o.value} onClick={o.value === chosen ? () => pick(undefined) : undefined}>
                    {o.icon}
                    <div className="min-w-0 flex-1">
                      <div className="break-words text-sm">{o.label}</div>
                      {o.description ? <div className="line-clamp-3 break-words whitespace-normal text-xs text-[var(--wf-ink-3)]" title={o.description}>{o.description}</div> : null}
                    </div>
                  </PanelRadioItem>
                ))}
            </PanelGroup>
          ))}
        </PanelRadioGroup>
      </PanelContent>
    </Panel>
  )
}
