/* ── What a tab group is about ──
   A tab group is dockview's (a chip over a run of tabs in one strip); this file
   is what the harness knows about one that dockview does not: which project a
   tab belongs to, what a group of them should be called, and how a strip is
   sorted into one group per project.

   **A name is a reading of the tabs, never a guess.** `suggestGroupName` asks
   only what the descriptors and the session rows already say: one project is
   that project's name; several projects with one kind of tab is that kind
   ("Terminals"); otherwise the titles' shared leading word, else nothing — an
   empty suggestion is honest, where a made-up word is not. The chip then reads `UNTITLED`, drawn and never stored.

   Two flags in `componentParams`, because they end at different moments:
   - `autoName: true` — the harness made this group, so its name follows its
     tabs (re-read whenever one joins or leaves). Typing a name ends it.
   - `auto: <projectId>` — the project pass made it, so the next pass may
     rename, refill or dissolve it. A hand-made group is never touched; an
     automatic one becomes the person's the moment a tab of another project is
     put in it, or it is renamed. */
import type { DockviewApi, DockviewGroupPanel, IDockviewPanel, ITabGroup } from "dockview-react"

import { parsePanel, PANEL_SPECS, type PanelDescriptor, type PanelKind } from "@/lib/workspace/panels"

/** What a group with no name reads as. Drawn, never written to its label. */
export const UNTITLED = "Untitled"

/** The longest name a chip carries; past it the strip is a label, not tabs. */
export const TAB_GROUP_NAME_MAX = 40

/** Who a tab's project is: a descriptor names it, a chat asks its session row. */
export type ProjectOf = (descriptor: PanelDescriptor) => string | undefined
/** A project's display name, or undefined for one this device cannot see. */
export type ProjectName = (projectId: string) => string | undefined

/** The project a group was made for, when it was made automatically. */
export function autoProjectOf(tabGroup: ITabGroup): string | undefined {
  const auto = tabGroup.componentParams?.auto
  return typeof auto === "string" ? auto : undefined
}

/** Whether the group's name is still the harness's to keep up to date. */
export function hasAutoName(tabGroup: ITabGroup): boolean {
  return tabGroup.componentParams?.autoName === true
}

function dropParams(tabGroup: ITabGroup, keys: string[]): void {
  const params = tabGroup.componentParams
  if (!params || !keys.some((key) => key in params)) return
  const rest = Object.fromEntries(Object.entries(params).filter(([key]) => !keys.includes(key)))
  tabGroup.setComponentParams(Object.keys(rest).length > 0 ? rest : undefined)
}

/** A tab of another project was put in it: no longer the project pass's to
    manage, though its name may still follow its tabs. */
export function releaseTabGroup(tabGroup: ITabGroup): void {
  dropParams(tabGroup, ["auto"])
}

/** A person named it: theirs entirely — name and membership. */
export function claimTabGroup(tabGroup: ITabGroup): void {
  dropParams(tabGroup, ["auto", "autoName"])
}

/** The tab group whose run strictly contains strip slot `index` (between two of
    its tabs), with the run's first and last strip index. `skip` is a panel to
    read the strip without — the one being moved. */
function runAround(api: DockviewApi, strip: DockviewGroupPanel, index: number, skip?: string) {
  const panels = strip.panels.filter((panel) => panel.id !== skip)
  const before = panels[index - 1]
  const after = panels[index]
  if (!before || !after) return undefined
  const tabGroup = api.getTabGroupForPanel({ groupId: strip.id, panelId: before.id })
  if (!tabGroup?.containsPanel(after.id)) return undefined
  const members = panels.flatMap((panel, at) => (tabGroup.containsPanel(panel.id) ? [at] : []))
  return { tabGroup, first: members[0], last: members[members.length - 1] }
}

/**
 * Strip slot `index`, moved out of any tab group's run it falls inside. A tab
 * group's tabs are one run, and joining one is said by name (the tab's menu,
 * opening beside a grouped tab) — so a tab put between two of its tabs any
 * other way would split the run. `"after"` lands past the run's end, where a
 * tab opened from inside it — or at the end of the strip — belongs; `"before"` ahead of its start, for a tab
 * stepped leftward into it; `"nearest"` takes the closer edge, for a slot
 * somebody pointed at. `skip` reads the strip without the tab being moved, so
 * the answer is the index `moveTo` takes.
 */
export function slotOutsideTabGroups(
  api: DockviewApi,
  strip: DockviewGroupPanel,
  index: number,
  side: "before" | "after" | "nearest" = "after",
  skip?: string
): number {
  const run = runAround(api, strip, index, skip)
  /* A member moving inside its own run is a reorder, not a join. */
  if (!run || (skip && run.tabGroup.containsPanel(skip))) return index
  if (side === "before" || (side === "nearest" && index - run.first <= run.last + 1 - index)) return run.first
  return run.last + 1
}

const PLURAL: Record<PanelKind, string> = {
  chat: "Threads",
  terminal: "Terminals",
  web: "Previews",
  tasks: "Boards",
  page: "Pages",
  browser: "Browsers",
}

function descriptorsOf(api: DockviewApi, panelIds: readonly string[]) {
  return panelIds.flatMap((id) => {
    const panel = api.getPanel(id)
    const descriptor = panel ? parsePanel(panel.api.component, panel.params) : null
    return panel && descriptor ? [{ panel, descriptor }] : []
  })
}

/** The leading word every title shares ("Settings — General", "Settings — Agents"
    → "Settings"), when it is a word and not a fragment of one. */
function sharedLead(titles: string[]): string | undefined {
  if (titles.length < 2) return undefined
  const words = titles.map((title) => title.trim().split(/[\s\-—–:·/|]+/)[0] ?? "")
  const first = words[0]
  if (first.length < 3) return undefined
  return words.every((word) => word.toLowerCase() === first.toLowerCase()) ? first : undefined
}

/**
 * What a group holding `panelIds` would be called, read off its tabs. Empty
 * when the tabs say nothing in common — the chip reads `UNTITLED`, not a guess.
 */
export function suggestGroupName(
  api: DockviewApi,
  panelIds: readonly string[],
  projectOf: ProjectOf,
  projectName: ProjectName
): string {
  const tabs = descriptorsOf(api, panelIds)
  if (tabs.length === 0) return ""
  const projects = new Set(tabs.map(({ descriptor }) => projectOf(descriptor)))
  if (projects.size === 1) {
    const [only] = projects
    const name = only ? projectName(only) : undefined
    if (name) return name.slice(0, TAB_GROUP_NAME_MAX)
  }
  const kinds = new Set(tabs.map(({ descriptor }) => descriptor.kind))
  if (kinds.size === 1 && tabs.length > 1) {
    const [kind] = kinds
    return PLURAL[kind]
  }
  const titles = tabs.map(({ panel }) => panel.title ?? PANEL_SPECS[tabs[0].descriptor.kind].defaultTitle)
  return (sharedLead(titles) ?? "").slice(0, TAB_GROUP_NAME_MAX)
}

/** The palette colour a project's group wears: stable per project id, so the
    same project is the same colour in every strip and after every regroup. */
export function colourForProject(projectId: string, palette: readonly { id: string }[]): string {
  let hash = 0
  for (let i = 0; i < projectId.length; i++) hash = (hash * 31 + projectId.charCodeAt(i)) | 0
  return palette[Math.abs(hash) % palette.length].id
}

/**
 * Sort one strip into a group per project. Only tabs that belong to a project
 * and are not already in a hand-made group move; a project with a single tab in
 * the strip gets no group (a chip over one tab is a label for nothing). Groups
 * this made earlier are reused, renamed to the project's current name and
 * dissolved when their project has gone down to one tab.
 */
export function groupStripByProject(
  api: DockviewApi,
  strip: DockviewGroupPanel,
  projectOf: ProjectOf,
  projectName: ProjectName,
  palette: readonly { id: string }[]
): void {
  const groupId = strip.id
  const existing = api.getTabGroups({ groupId })
  const autoFor = new Map<string, ITabGroup>()
  for (const tabGroup of existing) {
    const project = autoProjectOf(tabGroup)
    if (project) autoFor.set(project, tabGroup)
  }
  const handMade = new Set(existing.filter((tabGroup) => !autoProjectOf(tabGroup)).flatMap((tabGroup) => tabGroup.panelIds))

  const byProject = new Map<string, IDockviewPanel[]>()
  for (const panel of strip.panels) {
    if (handMade.has(panel.id)) continue
    const descriptor = parsePanel(panel.api.component, panel.params)
    const project = descriptor ? projectOf(descriptor) : undefined
    if (!project) continue
    byProject.set(project, [...(byProject.get(project) ?? []), panel])
  }

  for (const [project, tabGroup] of autoFor) {
    if ((byProject.get(project)?.length ?? 0) < 2) api.dissolveTabGroup({ groupId, tabGroupId: tabGroup.id })
  }

  for (const [project, panels] of byProject) {
    if (panels.length < 2) continue
    const label = projectName(project) ?? ""
    let tabGroup = autoFor.get(project)
    if (!tabGroup || tabGroup.isEmpty) {
      tabGroup = api.createTabGroup({
        groupId,
        label,
        color: colourForProject(project, palette),
        componentParams: { auto: project, autoName: true },
      })
    } else if (label && tabGroup.label !== label) {
      tabGroup.setLabel(label)
    }
    for (const panel of panels) {
      if (!tabGroup.containsPanel(panel.id)) api.addPanelToTabGroup({ groupId, tabGroupId: tabGroup.id, panelId: panel.id })
    }
  }
}
