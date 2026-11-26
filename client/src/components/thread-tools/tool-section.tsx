/**
 * One kind of tool as a submenu: the trigger that says how many of that kind
 * the thread carries, and the list behind it.
 *
 * Written once and invoked once per kind, because MCP servers, skills and
 * commands differ only in a title, an icon, a library and the one line each
 * entry prints under its name — everything else (what a draft may pick, what a
 * started thread lists, the counts, the locked profile rows) is the same
 * question three times. It is handed the thread's links for its own kind as a
 * set and a list rather than a `LinkKey`, so it never learns which one it is.
 */
import * as React from "react"

import { PanelNote, PanelSection, PanelSubmenu } from "@/components/ui/panel"

import { menuFilter } from "@/components/config-menu"

import { ToolRow } from "./tool-row"

/** Past this many entries the submenu grows a filter box — the same threshold
    and the same box as the model and effort rows. */
const SEARCH_THRESHOLD = 8

export function ToolSection<T extends { id: string; name: string }>({
  title,
  icon,
  items,
  itemIcon,
  hint,
  inherited,
  own,
  editable,
  needsAuth,
  /** What this runtime does not read out of the workspace, in words ("skills"),
      or null when it reads this kind — see the menu, which decides it. */
  unreadable,
  /** Every item is available to invoke, without a per-thread selection. */
  alwaysAvailable = false,
  agentName,
  onToggle,
}: {
  title: string
  icon?: React.ReactNode
  items: T[]
  itemIcon?: (item: T) => React.ReactNode
  hint: (item: T) => string
  /** Linked by the profile: checked, locked, and not this menu's to clear. */
  inherited: Set<string>
  /** Linked by the thread itself. */
  own: string[]
  editable: boolean
  needsAuth: (item: { id: string }) => boolean
  unreadable: string | null
  alwaysAvailable?: boolean
  agentName: string | undefined
  onToggle: (id: string, on: boolean) => void
}) {
  /* A draft or an editable thread can pick from the catalog; a read-out only
     lists what the thread actually carries. */
  const shown = editable || alwaysAvailable
    ? items
    : items.filter((item) => inherited.has(item.id) || own.includes(item.id))
  if (!editable && !alwaysAvailable && shown.length === 0) return null
  const [query, setQuery] = React.useState("")
  const searchable = shown.length > SEARCH_THRESHOLD
  const matching = searchable
    ? menuFilter(
        shown.map((item) => ({ item, value: item.id, name: item.name, hint: hint(item) })),
        query
      ).map((row) => row.item)
    : shown
  const on = shown.filter((item) => inherited.has(item.id) || own.includes(item.id)).length
  return (
    <PanelSubmenu
      leading={icon}
      label={title}
      /* The count is the point of the row: it is what the flat menu made you
         open a group to learn. "2 of 9" while picking, a bare figure once the
         thread has spawned and the library is no longer a choice. */
      value={alwaysAvailable ? shown.length : editable ? (on === 0 ? `${shown.length}` : `${on} of ${shown.length}`) : on}
      /* The box is about *this* opening of the view, never the last one. */
      onOpenChange={(open) => !open && setQuery("")}
      search={searchable ? { label: title, value: query, onChange: setQuery } : undefined}
    >
      {unreadable && (
        <PanelNote>
          {alwaysAvailable
            ? `${agentName} does not support library ${unreadable}.`
            : `${agentName} does not read ${unreadable} from the project — these are linked, but it will not see them.`}
        </PanelNote>
      )}
      {alwaysAvailable && !unreadable && (
        <PanelNote>Available to invoke with /name; command text is only sent when invoked.</PanelNote>
      )}
      {shown.length === 0 ? (
        <PanelNote>None in the library.</PanelNote>
      ) : matching.length === 0 ? (
        <PanelNote>No match</PanelNote>
      ) : (
        <PanelSection>
          {matching.map((item) => {
            const from = inherited.has(item.id)
            return (
              <ToolRow
                key={item.id}
                name={item.name}
                icon={itemIcon?.(item)}
                checked={alwaysAvailable || from || own.includes(item.id)}
                disabled={alwaysAvailable || from || !editable}
                from={from}
                needsAuth={needsAuth(item)}
                hint={hint(item)}
                onCheckedChange={(checked) => {
                  if (editable) onToggle(item.id, checked)
                }}
              />
            )
          })}
        </PanelSection>
      )}
    </PanelSubmenu>
  )
}
