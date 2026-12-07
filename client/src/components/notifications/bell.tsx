/* ── The bell, in the sidebar footer ──
   An icon in the footer's row of them, beside the space, servers and
   settings. The count is the button's own badge rather than a label, which is
   what lets it share a line with three other icons — and the popover is the
   glance: the newest handful, unread first in the sense that they are the
   coloured ones, and one line to the page for the rest. `/notifications` is
   the whole history. Fetched on open and on return to the window, never on a
   timer (see lib/notifications-inbox). */
import * as React from "react"
import { ArrowUpRightIcon, BellIcon, CheckCheckIcon } from "lucide-react"
import { useNavigate } from "react-router"

import { NOTICE_LIST, NotificationRow, UnreadCount } from "@/components/notifications/items"
import { Segmented } from "@/components/settings/primitives"
import { Button } from "@/components/ui/button"
import { Panel, PanelContent, PanelTrigger } from "@/components/ui/panel"
import { Skeleton } from "@/components/ui/skeleton"
import { NotificationRowsSkeleton } from "@/components/ui/skeletons"
import {
  useInbox,
  useMarkNotificationsRead,
} from "@/lib/queries/surfaces"
import { notificationsPath } from "@/lib/router"
import { ErrorNote } from "@/components/error-note"
import { inlineFromQuery } from "@/lib/errors"
import { cn } from "@/lib/utils"
import { FOOTER_ICON } from "@/components/sidebar/scale"
import { useFooterMenuSide, type FooterMenuSide } from "@/components/sidebar/footer-menu"

/** The glance is the newest few; the page is the rest. */
const GLANCE = 8

export function NotificationIconButton({
  side: sideProp,
  align = "start",
  className,
}: {
  /** Which way the card opens. Defaults to the footer's (`useFooterMenuSide`):
      upward on a desktop sidebar, downward on the phone sheet. A frame that
      stands the bell in a top bar says `bottom`. */
  side?: FooterMenuSide
  /** `start` from a left-hand column; `end` from the right end of a bar. */
  align?: "start" | "end"
  className?: string
} = {}) {
  /* The query cache owns the read: the badge fetches on mount, opening
     re-fetches, and returning to the window re-fetches via focus — the three
     moments the old module store asked for by hand. */
  const { inbox, isPending, error: readError, refetch } = useInbox()
  const error = React.useMemo(() => inlineFromQuery(readError, "Couldn't read the inbox"), [readError])
  const markRead = useMarkNotificationsRead()
  const navigate = useNavigate()
  const footerSide = useFooterMenuSide()
  const side = sideProp ?? footerSide
  const [open, setOpen] = React.useState(false)
  const [view, setView] = React.useState<"all" | "unread">("all")

  const unread = inbox?.unread ?? 0
  const items = inbox?.items ?? []
  const pool = view === "unread" ? items.filter((n) => !n.read) : items
  const shown = pool.slice(0, GLANCE)
  const rest = pool.length - shown.length

  const goToAll = () => {
    setOpen(false)
    void navigate(notificationsPath())
  }

  return (
    <Panel
      open={open}
      onOpenChange={(next) => {
        setOpen(next)
        if (next) refetch()
      }}
    >
      <PanelTrigger
        render={
          <Button
            variant="ghost"
            size="icon-sm"
            /* The count rides the bell's corner: in a row of icons there is no
               trailing slot for it, and the number is a property of this button
               rather than a fourth label. */
            className={cn(FOOTER_ICON, "relative", className)}
            aria-label={unread > 0 ? `Notifications (${unread} unread)` : "Notifications"}
            title={unread > 0 ? `Notifications (${unread} unread)` : "Notifications"}
          >
            <BellIcon />
            {unread > 0 && (
              <UnreadCount count={unread} className="absolute -top-0.5 -right-0.5" />
            )}
          </Button>
        }
      />
      {/* `align="start"` and not `end`: the
          button is at the sidebar's inner edge, so a 24rem card aligned to its
          end opens off the left of the screen and gets shoved back by collision
          handling. From the start edge it opens across the content, which is
          the room there is. Upward on the rail, downward on the phone sheet —
          the footer is mid-screen there, and a card opening up would go off the
          top (and into the keyboard's way). */}
      <PanelContent layout="card"
        align={align}
        side={side}
        className="w-[min(25rem,calc(var(--float-w)-1rem))] gap-0 overflow-hidden bg-popover p-0 text-popover-foreground"
      >
        <div className="flex max-h-[min(32rem,var(--available-height))] flex-col">
          {/* Header: title and count on one line, then what to look at. The
              filter is the glance's one choice — what is new, or everything —
              and it sits where the eye starts, not as a tab strip. */}
          <div className="flex shrink-0 flex-col gap-3 px-4 pt-4 pb-3">
            <div className="flex items-center gap-2">
              <p className="text-sm font-semibold">Notifications</p>
              {!inbox && isPending ? (
                <Skeleton className="h-4 w-6 rounded-full" />
              ) : unread > 0 ? (
                <span className="rounded-full bg-primary px-1.5 text-[11px] leading-4 font-semibold text-primary-foreground tabular-nums">
                  {unread > 99 ? "99+" : unread}
                </span>
              ) : null}
              <div className="ml-auto flex items-center gap-1">
                {unread > 0 && (
                  <Button variant="ghost" size="icon-xs" className="text-muted-foreground" onClick={() => markRead.mutate(undefined)} title="Mark all read" aria-label="Mark all read">
                    <CheckCheckIcon />
                  </Button>
                )}
                <Button variant="ghost" size="icon-xs" className="text-muted-foreground" onClick={goToAll} title="Open the inbox" aria-label="Open the inbox">
                  <ArrowUpRightIcon />
                </Button>
              </div>
            </div>
            <Segmented
              label="Show"
              value={view}
              onChange={setView}
              options={[
                { value: "all", label: "All" },
                { value: "unread", label: "Unread", count: unread || undefined },
              ]}
              className="w-full"
            />
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto border-t border-border/60">
            {!inbox && error ? (
              <div className="p-3">
                <ErrorNote error={error} onRetry={refetch} />
              </div>
            ) : !inbox ? (
              <NotificationRowsSkeleton rows={5} />
            ) : shown.length === 0 ? (
              <div className="grid place-items-center gap-2 px-6 py-10 text-center">
                <span className="grid size-10 place-items-center rounded-xl bg-muted text-muted-foreground">
                  <BellIcon className="size-4.5" />
                </span>
                <p className="text-sm font-medium">{view === "unread" ? "You're caught up" : "No notifications"}</p>
                <p className="text-xs text-muted-foreground">
                  {view === "unread" ? "Nothing new since you last looked." : "Turns, questions and signals land here."}
                </p>
              </div>
            ) : (
              <ul className={NOTICE_LIST}>
                {shown.map((n) => (
                  <li key={n.id}>
                    <NotificationRow notification={n} />
                  </li>
                ))}
              </ul>
            )}
          </div>

          {/* One line to the page, which is where clearing and the full
              history live — never a destructive button under a glance. */}
          {rest > 0 && (
            <button
              type="button"
              onClick={goToAll}
              className="shrink-0 border-t border-border/60 bg-muted/30 px-4 py-2.5 text-center text-xs font-medium text-muted-foreground transition-colors outline-none hover:bg-accent hover:text-accent-foreground focus-visible:bg-accent focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:ring-inset"
            >
              View all · {rest} more
            </button>
          )}
        </div>
      </PanelContent>
    </Panel>
  )
}
