/* ── Sort / filter, remembered on this device ──
   How the thread list is *read* is the reader's property, not the
   conversation's: the harness's session list is shared, and one person's
   sidebar must not reorder another's. The values live with every other layout
   option (`lib/layout-options`: `sidebarSort`, `sidebarFilter`,
   `sidebarWithin`), so Settings › Appearance › Sidebar edits the same ones;
   this is the quick menu on the Threads label. */
import { ListFilter } from "lucide-react"
import { tagIcon, useThreadTags } from "@/lib/thread-tags"
import { useNavigate } from "react-router"
import { Button } from "@/components/ui/button"
import { Panel, PanelCheckboxItem, PanelContent, PanelItem, PanelRadioGroup, PanelRadioItem, PanelSeparator, PanelSub, PanelSubContent, PanelSubTrigger, PanelTrigger } from "@/components/ui/panel"
import {
  setLayoutOption,
  useLayoutOptions,
  type TabNavigation,
  type SidebarFilter,
  type SidebarSort,
  type SidebarSubs,
  type SidebarWithin,
} from "@/lib/layout-options"
import { settingsPath } from "@/lib/router"
import { cn } from "@/lib/utils"
import { MENU_ROW, MENU_WIDTH } from "@/components/menu-row"

export const SORT_LABELS: Record<SidebarSort, string> = {
  recent: "Recent activity",
  created: "Newest created",
  title: "Title (A–Z)",
  project: "By project",
}
export const FILTER_LABELS: Record<SidebarFilter, string> = {
  all: "All threads",
  running: "Running",
  waiting: "Needs you",
  unread: "Unread",
  closed: "Closed",
  trash: "Trash",
}
export const SUBS_LABELS: Record<SidebarSubs, string> = {
  all: "All sub threads",
  active: "Active only",
  off: "Hidden",
}
/** Where a clicked thread opens — the same setting Settings › Appearance ›
    Interface › Tabs edits, here because it is about clicking these rows. */
export const OPEN_LABELS: Record<TabNavigation, string> = {
  ask: "Ask each time",
  switch: "This tab",
  newTab: "New tab",
  replace: "Always replace",
}
export const WITHIN_LABELS: Record<SidebarWithin, string> = {
  any: "Any time",
  day: "Last 24 hours",
  week: "Last 7 days",
  month: "Last 30 days",
}

/** One reading of the list as a submenu: the trigger names it and says what it
    is set to, the radio group inside picks. */
function ChoiceSub<T extends string>({
  title,
  labels,
  value,
  onChange,
}: {
  title: string
  labels: Record<T, string>
  value: T
  onChange: (value: T) => void
}) {
  return (
    <PanelSub>
      <PanelSubTrigger className={MENU_ROW}>
        <span className="flex-1">{title}</span>
        <span className="text-xs text-muted-foreground">{labels[value]}</span>
      </PanelSubTrigger>
      <PanelSubContent className={MENU_WIDTH}>
        <PanelRadioGroup value={value} onValueChange={(next) => onChange(next as T)}>
          {(Object.keys(labels) as T[]).map((key) => (
            <PanelRadioItem key={key} value={key}>
              {labels[key]}
            </PanelRadioItem>
          ))}
        </PanelRadioGroup>
      </PanelSubContent>
    </PanelSub>
  )
}

/** Sort and filter, in one small menu on the Threads label — the controls
    Claude Code desktop puts at the top of its session list. The trigger
    lights up while a filter is on so a short list is never mistaken for an
    empty install.

    **Hiding is not a filter.** It used to be a fifth position of `Show`, so
    reading the hidden threads cost you the list you were reading — but hiding
    is something the list *stops* doing, not a way of reading it. It is a
    checkbox now (`sidebarShowHidden`), and what it brings back is a group of
    their own under the list. */
export function ViewMenu({
  sort,
  filter,
  within,
  subs,
  compact,
  showHidden,
  split,
}: {
  sort: SidebarSort
  filter: SidebarFilter
  within: SidebarWithin
  subs: SidebarSubs
  compact: boolean
  showHidden: boolean
  /** Whether threads are split per server — absent when only one server is
      connected, where there is nothing to split. */
  split?: boolean
}) {
  const navigate = useNavigate()
  const { tabNavigation, tabSwitchHint, sidebarTag } = useLayoutOptions()
  const vocabulary = useThreadTags()
  const filtered = filter !== "all" || within !== "any" || subs !== "all" || !!sidebarTag
  const tagLabel = sidebarTag
    ? (vocabulary.find((t) => t.id === sidebarTag)?.title ?? sidebarTag)
    : "Any tag"
  return (
    <Panel>
      <PanelTrigger
        render={
          <Button
            variant="ghost"
            size="icon-xs"
            title="Sort and filter"
            className={cn(filtered ? "text-primary" : "text-muted-foreground")}
          />
        }
      >
        <ListFilter />
        <span className="sr-only">Sort and filter threads</span>
      </PanelTrigger>
      <PanelContent side="right" align="start" className={MENU_WIDTH}>
        {/* One submenu per reading, its current value on the trigger, so the
            top level stays short and a filter that is on can be seen without
            opening anything. */}
        <ChoiceSub
          title="Sort"
          labels={SORT_LABELS}
          value={sort}
          onChange={(value) => setLayoutOption("sidebarSort", value)}
        />
        <ChoiceSub
          title="Show"
          labels={FILTER_LABELS}
          value={filter}
          onChange={(value) => setLayoutOption("sidebarFilter", value)}
        />
        <ChoiceSub
          title="Active in"
          labels={WITHIN_LABELS}
          value={within}
          onChange={(value) => setLayoutOption("sidebarWithin", value)}
        />
        <ChoiceSub
          title="Sub threads"
          labels={SUBS_LABELS}
          value={subs}
          onChange={(value) => setLayoutOption("sidebarSubThreads", value)}
        />
        {/* The tag reading: one tag at a time, intersecting the Show filter
            above. Offered only when the vocabulary loaded — a server
            without thread tags has nothing to pick from. */}
        {vocabulary.length > 0 && (
          <PanelSub>
            <PanelSubTrigger className={MENU_ROW}>
              <span className="flex-1">Tag</span>
              <span className="text-xs text-muted-foreground">{tagLabel}</span>
            </PanelSubTrigger>
            <PanelSubContent className={MENU_WIDTH}>
              <PanelRadioGroup value={sidebarTag} onValueChange={(next) => setLayoutOption("sidebarTag", next)}>
                <PanelRadioItem value="">Any tag</PanelRadioItem>
                {vocabulary.map((tag) => {
                  const Icon = tagIcon(tag.icon)
                  return (
                    <PanelRadioItem key={tag.id} value={tag.id}>
                      <span className="inline-flex items-center gap-1.5">
                        <Icon aria-hidden className="size-3.5 text-muted-foreground" />
                        {tag.title}
                      </span>
                    </PanelRadioItem>
                  )
                })}
              </PanelRadioGroup>
            </PanelSubContent>
          </PanelSub>
        )}
        <PanelSeparator />
        {/* A switch, not a position: picked anywhere it adds the group, so a
            hidden thread is found without leaving the list you were reading. */}
        <PanelCheckboxItem checked={showHidden} onCheckedChange={(checked) => setLayoutOption("sidebarShowHidden", checked)}>
          Hidden threads
        </PanelCheckboxItem>
        <PanelCheckboxItem checked={compact} onCheckedChange={(checked) => setLayoutOption("sidebarCompact", checked)}>
          Compact rows
        </PanelCheckboxItem>
        {split !== undefined && (
          <PanelCheckboxItem checked={split} onCheckedChange={(checked) => setLayoutOption("sidebarSplitServers", checked)}>
            Split by server
          </PanelCheckboxItem>
        )}
        <PanelSeparator />
        {/* Clicking a row is what this list is for, so where it opens is set
            here too. An open tab always comes forward first (except Always
            replace); this picks what happens when none shows the thread. */}
        <ChoiceSub
          title="Open threads in"
          labels={OPEN_LABELS}
          value={tabNavigation}
          onChange={(value) => setLayoutOption("tabNavigation", value)}
        />
        <PanelCheckboxItem
          checked={tabSwitchHint}
          disabled={tabNavigation === "replace"}
          onCheckedChange={(checked) => setLayoutOption("tabSwitchHint", checked)}
        >
          Say when an open tab comes forward
        </PanelCheckboxItem>
        <PanelSeparator />
        <PanelItem onClick={() => void navigate(`${settingsPath("appearance")}#interface`)}>
          {/* No glyph: every other row here is words alone, and one text column. */}
          Sidebar settings…
        </PanelItem>
      </PanelContent>
    </Panel>
  )
}
