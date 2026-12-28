import * as React from "react"

import { Panel, PanelContent, PanelContextTrigger, PanelItem, PanelSeparator, PanelSub, PanelSubContent, PanelSubTrigger } from "@/components/ui/panel"
import { MENU_ROW, MENU_WIDTH, MenuRow, type MenuRowProps } from "@/components/menu-row"

/**
 * One item shape for a row's actions, wherever they show up. A surface builds
 * a MenuItemSpec[] once and renders it into its dropdown AND its right-click
 * menu — both are a `Panel`, so the same array feeds both and the lists
 * cannot drift apart.
 */
export type MenuItemSpec =
  | ({
      type?: "item"
      onClick: () => void
      destructive?: boolean
      disabled?: boolean
    } & MenuRowProps)
  /** A nested list. Both menu families ship the submenu triple, so a group of
      related actions can be one row that opens sideways rather than five more
      rows in a list somebody has to read past. A sub is the same row as an
      item — same icon, same hint — because it is one to read past too. */
  | ({
      type: "sub"
      items: MenuItemSpec[]
      disabled?: boolean
    } & Omit<MenuRowProps, "trailing">)
  | { type: "separator" }
  /** A row of icon-only actions across the top of a menu, as Windows 11's
      context menu does for cut/copy/paste. Each is a real menu item (it closes
      the menu, takes the arrows) with its name as `title`/`aria-label`. */
  | {
      type: "icons"
      items: { icon: React.ReactNode; label: string; onClick: () => void; disabled?: boolean }[]
    }

/** The flat reading of a spec list: submenus opened out in place, their rows
    kept in order. For a surface that draws the items itself and has no
    submenu of its own — the phone info card's action list. */
export function flattenMenuItems(items: MenuItemSpec[]): MenuItemSpec[] {
  return items.flatMap((item) => (item.type === "sub" ? flattenMenuItems(item.items) : [item]))
}

type MenuParts = {
  Item: React.ComponentType<{
    variant?: "default" | "destructive"
    disabled?: boolean
    onClick?: React.MouseEventHandler
    className?: string
    title?: string
    "aria-label"?: string
    children?: React.ReactNode
  }>
  Separator: React.ComponentType
  /** The submenu triple, when the surface has one. Absent, a `sub` spec is
      *flattened* into its parent between separators rather than dropped: a
      menu that cannot nest must still offer every action it was handed. */
  Sub?: React.ComponentType<{ children?: React.ReactNode }>
  SubTrigger?: React.ComponentType<{
    disabled?: boolean
    className?: string
    children?: React.ReactNode
  }>
  SubContent?: React.ComponentType<{ className?: string; children?: React.ReactNode }>
}

/** Render specs into the menu parts you hand it — `{PanelItem, PanelSeparator, ...}`. */
export function renderMenuItems(items: MenuItemSpec[], parts: MenuParts) {
  const { Item, Separator, Sub, SubTrigger, SubContent } = parts
  return items.map((item, index) =>
    item.type === "separator" ? (
      <Separator key={index} />
    ) : item.type === "icons" ? (
      <div key={index} className="flex items-center gap-1 p-1">
        {item.items.map((entry) => (
          <Item
            key={entry.label}
            title={entry.label}
            aria-label={entry.label}
            disabled={entry.disabled}
            onClick={entry.onClick}
            className="size-8 flex-none justify-center p-0"
          >
            {entry.icon}
          </Item>
        ))}
      </div>
    ) : item.type === "sub" ? (
      Sub && SubTrigger && SubContent ? (
        <Sub key={index}>
          <SubTrigger disabled={item.disabled} className={MENU_ROW}>
            <MenuRow icon={item.icon} label={item.label} hint={item.hint} />
          </SubTrigger>
          {/* A submenu is as wide as the menu that opened it — the rows inside
              it are the same rows, so they cannot be measured differently. */}
          <SubContent className={MENU_WIDTH}>{renderMenuItems(item.items, parts)}</SubContent>
        </Sub>
      ) : (
        <React.Fragment key={index}>
          <Separator />
          {renderMenuItems(item.items, parts)}
          <Separator />
        </React.Fragment>
      )
    ) : (
      <Item
        key={index}
        variant={item.destructive ? "destructive" : undefined}
        disabled={item.disabled}
        onClick={item.onClick}
        className={MENU_ROW}
      >
        <MenuRow
          icon={item.icon}
          label={item.label}
          hint={item.hint}
          shortcut={item.shortcut}
          trailing={item.trailing}
        />
      </Item>
    )
  )
}

/**
 * Right-click (or long-press) menu on an existing element. The trigger merges
 * onto `children` via Base UI's `render`, so no wrapper DOM is added — pass
 * the element that already is the row.
 */
export function ItemContextMenu({
  items,
  children,
  ...triggerProps
}: {
  items: MenuItemSpec[]
  children: React.ReactElement<Record<string, unknown>>
} & Omit<React.ComponentProps<typeof PanelContextTrigger>, "render" | "children">) {
  if (items.length === 0) return children
  return (
    <Panel>
      <PanelContextTrigger render={children} {...triggerProps} />
      <PanelContent>
        {renderMenuItems(items, {
          Item: PanelItem,
          Separator: PanelSeparator,
          Sub: PanelSub,
          SubTrigger: PanelSubTrigger,
          SubContent: PanelSubContent,
        })}
      </PanelContent>
    </Panel>
  )
}
