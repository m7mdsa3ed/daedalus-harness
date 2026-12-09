/* ── The server switcher ──
   With several servers connected, one row above the thread list says which
   server the list is showing ("All servers" or one of them) with its thread
   count, and opens a menu of every server to pick from. Picking one narrows
   the whole list to that server, which is the answer to "the busy server
   pushed the other one off the bottom".

   A menu rather than a strip of chips: a strip either wraps, scrolls sideways
   or cuts names off mid-word once there are more than two servers or one long
   hostname, and the sidebar is too narrow for any of those to read well. The
   menu has room for each whole name, its count, whether it is offline and how
   many threads there need you.

   Each server wears a hue hashed off its name (the same `hueOf` projects and
   MCP servers use), so the trigger tells you which server you are on before
   you read the name. */
import * as React from "react"
import { ChevronsUpDown, Layers } from "lucide-react"
import { MENU_ROW, MENU_WIDTH, MenuRow } from "@/components/menu-row"
import { Panel, PanelContent, PanelGroup, PanelLabel, PanelRadioGroup, PanelRadioItem, PanelSeparator, PanelTrigger } from "@/components/ui/panel"
import { hueOf } from "@/lib/hue"
import { cn } from "@/lib/utils"

export interface SwitcherServer {
  id: string
  name: string
  offline: boolean
  count: number
  needsYou: number
}

const plural = (n: number) => `${n} thread${n === 1 ? "" : "s"}`

export function ServerSwitcher({
  servers,
  value,
  onChange,
}: {
  servers: SwitcherServer[]
  /** A server id, or `"all"`. */
  value: string
  onChange: (next: string) => void
}) {
  const total = servers.reduce((n, s) => n + s.count, 0)
  const waiting = servers.reduce((n, s) => n + s.needsYou, 0)
  const current = servers.find((s) => s.id === value)
  const label = current?.name ?? "All servers"
  const count = current?.count ?? total
  const needsYou = current?.needsYou ?? waiting

  return (
    <Panel>
      <PanelTrigger
        render={
          <button
            type="button"
            aria-label={`Show threads from: ${label}`}
            title={current?.offline ? `${label} - offline` : `${label} · ${plural(count)}`}
            className={cn(
              "flex h-7 w-full min-w-0 items-center gap-2 rounded-md px-3 text-xs outline-none transition-colors",
              "text-sidebar-foreground hover:bg-sidebar-accent data-[popup-open]:bg-sidebar-accent",
              "focus-visible:ring-2 focus-visible:ring-sidebar-ring pointer-coarse:h-9",
              "group-data-[collapsible=icon]:hidden"
            )}
          >
            {/* A row icon's 16px slot, so the label starts on the rows' column. */}
            <span aria-hidden className="flex size-4 shrink-0 items-center justify-center">
              {current ? (
                <ServerDot name={current.name} offline={current.offline} />
              ) : (
                <Layers className="size-3.5 text-muted-foreground" />
              )}
            </span>
            <span className={cn("min-w-0 flex-1 truncate text-left font-medium", current?.offline && "opacity-60")}>
              {label}
            </span>
            <span className="shrink-0 tabular-nums text-muted-foreground">{count}</span>
            <NeedsYou count={needsYou} />
            <ChevronsUpDown aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
          </button>
        }
      />
      <PanelContent align="start" side="bottom" className={MENU_WIDTH}>
        <PanelGroup>
          <PanelLabel>Show threads from</PanelLabel>
          <PanelRadioGroup value={value} onValueChange={onChange}>
            <PanelRadioItem value="all" closeOnClick className={MENU_ROW}>
              <MenuRow
                icon={<Layers />}
                label="All servers"
                hint={plural(total)}
                trailing={<NeedsYou count={waiting} />}
              />
            </PanelRadioItem>
          </PanelRadioGroup>
        </PanelGroup>
        <PanelSeparator />
        <PanelRadioGroup value={value} onValueChange={onChange}>
          {servers.map((server) => (
            <PanelRadioItem key={server.id} value={server.id} closeOnClick className={MENU_ROW}>
              <MenuRow
                icon={<ServerDot name={server.name} offline={server.offline} />}
                label={server.name}
                hint={server.offline ? `Offline · ${plural(server.count)}` : plural(server.count)}
                trailing={<NeedsYou count={server.needsYou} />}
              />
            </PanelRadioItem>
          ))}
        </PanelRadioGroup>
      </PanelContent>
    </Panel>
  )
}

/** The server's hue as a dot; hollow while it is offline. */
function ServerDot({ name, offline }: { name: string; offline: boolean }) {
  return (
    <span
      aria-hidden
      style={{ "--hue": String(hueOf(name)) } as React.CSSProperties}
      className={cn(
        "size-2 shrink-0 rounded-full",
        offline
          ? "ring-1 ring-muted-foreground ring-inset"
          : "bg-[oklch(0.62_0.15_var(--hue))] dark:bg-[oklch(0.74_0.13_var(--hue))]"
      )}
    />
  )
}

function NeedsYou({ count }: { count: number }) {
  if (count <= 0) return null
  return (
    <span className="shrink-0 self-center rounded-sm bg-warning/15 px-1 text-2xs font-medium tabular-nums text-warning">
      {count}
      <span className="sr-only"> need you</span>
    </span>
  )
}
