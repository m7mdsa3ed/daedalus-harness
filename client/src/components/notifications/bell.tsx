/* ── The bell, in the sidebar footer ──
   An icon in the footer's row of them, beside the space, servers and
   settings. The count is the button's own badge rather than a label, which is
   what lets it share a line with three other icons — and the popover is the
   glance: the newest handful, unread first in the sense that they are the
   coloured ones, and one line to the page for the rest. `/notifications` is
   the whole history. Fetched on open and on return to the window, never on a
   timer (see lib/notifications-inbox). */
import * as React from "react"
import { BellIcon, CheckCheckIcon, ChevronRightIcon } from "lucide-react"
import { useNavigate } from "react-router"

import { NotificationRow, UnreadCount } from "@/components/notifications/items"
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

  const unread = inbox?.unread ?? 0
  const items = inbox?.items ?? []
  const shown = items.slice(0, GLANCE)
  const rest = items.length - shown.length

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
        className="w-[min(24rem,calc(var(--float-w)-1rem))] gap-0 p-0"
      >
        {/* `overflow-hidden` is not decoration: the popup is `rounded-2xl` and
            this column fills it edge to edge, so without it the header's rule,
            the first row's hover fill and the footer's would all paint square
            corners over the card's rounded ones. */}
        <div className="flex max-h-[min(28rem,var(--available-height))] flex-col overflow-hidden rounded-2xl">
          {/* Header: the title, the unread count as a plain phrase, and the
              one action that belongs with a glance. The padding is the row's
              own (`items.tsx`, the compact face) so the header, the notices
              and the footer stand in one rhythm rather than three. */}
          <div className="flex items-center gap-2 border-b px-3 py-2.5">
            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium">Notifications</p>
              {!inbox && isPending ? (
                /* The summary is read, not guessed: a skeleton claims the line
                   "Loading…" did and does not move when the count lands. */
                <Skeleton className="mt-0.5 h-3 w-24" />
              ) : (
                <p className="text-xs text-muted-foreground tabular-nums">
                  {!inbox
                    ? "Not read"
                    : items.length === 0
                      ? "Nothing recorded"
                      : unread > 0
                        ? `${unread} unread`
                        : "All read"}
                </p>
              )}
            </div>
            {unread > 0 && (
              /* The button's own `xs` size rather than a hand-set height and
                 padding — one scale, and it keeps the pill every other button
                 in the app has. */
              <Button
                variant="ghost"
                size="xs"
                className="shrink-0 text-muted-foreground"
                onClick={() => markRead.mutate(undefined)}
                title="Mark all read"
              >
                <CheckCheckIcon data-icon="inline-start" />
                Mark all read
              </Button>
            )}
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto">
            {!inbox && error ? (
              <div className="p-2">
                <ErrorNote error={error} onRetry={refetch} />
              </div>
            ) : !inbox ? (
              /* "You're all caught up" is a fact about a list, and it is not
                 one yet while the list is still arriving. */
              <NotificationRowsSkeleton rows={5} />
            ) : shown.length === 0 ? (
              <p className="px-3 py-2.5 text-xs text-muted-foreground">You&rsquo;re all caught up.</p>
            ) : (
              <ul className="divide-y">
                {shown.map((n) => (
                  <li key={n.id}>
                    <NotificationRow notification={n} />
                  </li>
                ))}
              </ul>
            )}
          </div>

          {/* Clearing the inbox is housekeeping, and it lives on the page: a
              destructive button under a list you opened for a glance is one
              press away from taking the history with it. The footer is one
              line to the page, and says how much is waiting there. */}
          <button
            type="button"
            onClick={goToAll}
            /* The focus ring is `inset`, like the landing page's own full-bleed
               rows: a ring drawn outside a row that reaches the card's edge is
               a ring the `overflow-hidden` above clips off. */
            className="flex shrink-0 items-center justify-between gap-2 border-t px-3 py-2.5 text-left text-xs font-medium text-muted-foreground transition-colors outline-none hover:bg-muted hover:text-foreground focus-visible:bg-muted focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:ring-inset"
          >
            <span className="truncate">
              {rest > 0 ? `${rest} more in the inbox` : "All notifications"}
            </span>
            <ChevronRightIcon className="size-4 shrink-0" />
          </button>
        </div>
      </PanelContent>
    </Panel>
  )
}
