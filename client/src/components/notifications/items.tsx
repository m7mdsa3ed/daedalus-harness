/* ── The inbox, drawn ──
   Three surfaces read the same list — the bell's popover (the passing glance),
   `/inbox` (the page, the whole history) and the Signals page's Inbox tab (one
   source's slice) — so the row is written once here: a notice that says one
   thing in the popover and another on the page is two inboxes.

   The row *is* the acknowledgement: opening it goes where the notice points
   (its thread, or a signal's own message — `notificationHref`) and marks it read. The
   tick that appears beside an unread row is the other half — "I saw this, and
   there is nothing to go and look at".

   Layout is a line of type, not a card: a bare glyph for the kind, the title
   with its age on the same baseline, the body under it, and a meta line that
   says where it came from in words. No start bar, no row tint, no disc, no
   capsule. Unread is said by weight and a dot in the gutter; read rows go
   quiet. Colour is spent only on what is actually bad: a failure or an error
   is red, a warning or a permission amber, and only while unread. */
import {
  ChartColumnIcon,
  CheckIcon,
  CircleAlertIcon,
  CircleCheckIcon,
  CircleXIcon,
  MessageCircleQuestionIcon,
  MessageSquareReplyIcon,
  OctagonAlertIcon,
  RadioTowerIcon,
  ShieldAlertIcon,
  type LucideIcon,
} from "lucide-react"

import type { AppNotification, NotificationKind } from "@/lib/notifications-inbox"
import { useMarkNotificationsRead, useOpenNotification } from "@/lib/queries/surfaces"
import { shortAge } from "@/lib/time"
import { cn } from "@/lib/utils"
import type { StatusTone } from "@/components/settings/primitives"
import { Button } from "@/components/ui/button"

export const KIND_META: Record<
  NotificationKind,
  {
    label: string
    /** Read as a request: something the agent is waiting on. */
    needsYou: boolean
    icon: LucideIcon
    /** The state it is said in. */
    tone: StatusTone
  }
> = {
  permission: { label: "Permission needed", needsYou: true, icon: ShieldAlertIcon, tone: "warn" },
  question: { label: "Question asked", needsYou: true, icon: MessageCircleQuestionIcon, tone: "info" },
  turn_finished: { label: "Turn finished", needsYou: false, icon: CircleCheckIcon, tone: "ok" },
  turn_failed: { label: "Turn failed", needsYou: false, icon: CircleXIcon, tone: "bad" },
  signal: { label: "Signal", needsYou: false, icon: RadioTowerIcon, tone: "neutral" },
  report: { label: "Report", needsYou: false, icon: ChartColumnIcon, tone: "neutral" },
  inbox_answer: { label: "Answer", needsYou: false, icon: MessageSquareReplyIcon, tone: "info" },
  inbox_blocker: { label: "Blocked", needsYou: true, icon: OctagonAlertIcon, tone: "warn" },
}

/** A signal notice is as loud as its level; a thread notice as its kind. */
function toneOf(n: Pick<AppNotification, "kind" | "level">): StatusTone {
  if (n.kind === "signal") return n.level === "error" ? "bad" : n.level === "warn" ? "warn" : "neutral"
  return KIND_META[n.kind].tone
}

const INK: Partial<Record<StatusTone, string>> = {
  bad: "text-destructive",
  warn: "text-warning",
}

/** The count capsule — one of the app's genuine capsules, so `rounded-pill`.
    Neutral ink, not destructive red: the badge sits on the header's glass and
    reads as a count, not as an alarm. */
export function UnreadCount({ count, className }: { count: number; className?: string }) {
  return (
    <span
      className={cn(
        "grid h-4 min-w-4 place-items-center rounded-pill bg-foreground px-1 text-3xs leading-none font-semibold text-background tabular-nums",
        className
      )}
    >
      {count > 99 ? "99+" : count}
    </span>
  )
}

/** The kind's bare glyph. Coloured only when the notice is unread and bad
    news; otherwise ink, and muted once read. */
export function KindGlyph({
  kind,
  level,
  read,
  className,
}: {
  kind: NotificationKind
  level?: AppNotification["level"]
  read: boolean
  className?: string
}) {
  /* A signal notice is told apart by how bad it is, not by being a signal's:
     forty radio towers in a row say nothing. */
  const Icon = kind === "signal" ? (level === "error" ? CircleXIcon : level === "warn" ? CircleAlertIcon : RadioTowerIcon) : KIND_META[kind].icon
  const ink = INK[toneOf({ kind, level })] ?? (read ? "text-muted-foreground" : "text-foreground")
  return <Icon aria-hidden strokeWidth={1.75} className={cn("size-4 shrink-0 transition-colors", ink, className)} />
}

const exactStamp = (at: number) =>
  new Date(at).toLocaleString(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  })

/** The words under a notice: what it is and where it came from. The level
    leads, since it is what a scan is for; the source follows. */
function metaOf(n: AppNotification, detailed: boolean): Array<{ text: string; tone?: StatusTone }> {
  if (n.kind === "signal") {
    const ref = n.ref?.source === "signal" ? n.ref : null
    const out: Array<{ text: string; tone?: StatusTone }> = []
    if (n.level === "error") out.push({ text: "Error", tone: "bad" })
    else if (n.level === "warn") out.push({ text: "Warning", tone: "warn" })
    out.push({ text: ref?.signalName ?? "Signal" })
    if (ref?.askId) out.push({ text: "Waiting on you" })
    if (ref?.dryRun) out.push({ text: "Dry run" })
    return out
  }
  if (n.kind === "report") return detailed ? [{ text: KIND_META.report.label, tone: KIND_META.report.tone }] : []
  // The popover's glyph says a thread notice's kind; the page spells it out.
  if (!detailed || !n.threadTitle) return []
  const meta = KIND_META[n.kind]
  return [{ text: meta.label, tone: meta.tone }]
}

/**
 * One notice.
 *
 * A fixed rhythm, so the bell, the page and the Signals tab line up to the
 * pixel: `--notice-x` is the inset on both sides, the glyph sits in a 2rem
 * tile on the first line's centre, and the action column only takes room when
 * there is an action. `detailed` is the page's face — the body wraps and the
 * meta line is always shown; the glance keeps two lines.
 */
export function NotificationRow({
  notification: n,
  detailed = false,
}: {
  notification: AppNotification
  detailed?: boolean
}) {
  const open = useOpenNotification()
  const markRead = useMarkNotificationsRead()
  const signal = n.kind === "signal"
  const kindLabel = KIND_META[n.kind].label
  const title = (signal ? n.title : n.threadTitle) || kindLabel
  const meta = metaOf(n, detailed)
  /* The glance is two lines: a signal's second line is where it came from
     (its body is on the page); a thread's is its own line. */
  const body = !detailed && signal ? null : (n.body ?? (!signal && n.threadTitle ? kindLabel : null))
  const tone = toneOf(n)

  return (
    <article
      data-unread={!n.read || undefined}
      className={cn(
        "group/notice relative flex items-start gap-3 px-(--notice-x) py-3 transition-colors [--notice-x:--spacing(4)]",
        detailed && "@panel-sm:py-3.5 @panel-sm:[--notice-x:--spacing(5)]",
        "hover:bg-accent/60 has-[[data-open]:focus-visible]:bg-accent/60"
      )}
    >
      <span
        aria-hidden
        className={cn(
          "relative grid size-8 shrink-0 place-items-center rounded-lg transition-colors",
          tone === "bad" ? "bg-destructive/10" : tone === "warn" ? "bg-warning/10" : "bg-muted",
          n.read && "opacity-70"
        )}
      >
        <KindGlyph kind={n.kind} level={n.level} read={n.read} />
        {/* Unread is a mark on the tile, not a stripe down the row. */}
        {!n.read && <span className="absolute -top-0.5 -right-0.5 size-2 rounded-full bg-primary ring-2 ring-popover" />}
      </span>

      <button
        type="button"
        data-open
        onClick={() => open(n)}
        className="min-w-0 flex-1 self-stretch text-left focus-visible:outline-none"
      >
        <span className="flex items-baseline gap-3">
          <span
            className={cn(
              "min-w-0 flex-1 text-sm leading-5",
              detailed ? "line-clamp-2 break-words" : "truncate",
              n.read ? "text-muted-foreground" : "font-medium text-foreground"
            )}
          >
            {title}
          </span>
          <span className="shrink-0 text-xs leading-5 tabular-nums text-muted-foreground" title={exactStamp(n.createdAt)}>
            <span className="sr-only">{n.read ? "" : "Unread, "}</span>
            {shortAge(n.createdAt)}
          </span>
        </span>
        {body && (
          <span
            className={cn(
              "block text-[13px] leading-5 text-muted-foreground",
              detailed ? "mt-0.5 line-clamp-3 text-pretty break-words" : "truncate"
            )}
          >
            {body}
          </span>
        )}
        {meta.length > 0 && (
          <span className={cn("flex min-w-0 items-center gap-1.5 text-xs leading-5 text-muted-foreground", detailed ? "mt-1 flex-wrap" : "overflow-hidden")}>
            {meta.map((m, i) => (
              <span key={i} className="flex min-w-0 items-center gap-1.5">
                {i > 0 && <span aria-hidden className="size-0.5 rounded-full bg-muted-foreground/60" />}
                <span className={cn("truncate", m.tone && INK[m.tone], m.tone && n.read && "opacity-70")}>{m.text}</span>
              </span>
            ))}
          </span>
        )}
      </button>

      {/* Mark read floats over the age on a pointer, so a read row loses no
          width to an empty column; on touch it is always there. */}
      {!n.read && (
        <Button
          type="button"
          variant="secondary"
          size="icon-xs"
          aria-label="Mark read"
          title="Mark read"
          onClick={() => markRead.mutate(n.id)}
          className="absolute top-2.5 right-(--notice-x) opacity-0 shadow-sm transition-opacity group-hover/notice:opacity-100 focus-visible:opacity-100 pointer-coarse:static pointer-coarse:opacity-100"
        >
          <CheckIcon />
        </Button>
      )}
    </article>
  )
}

/** The list a run of notices sits in: one surface, hairlines between rows,
    and no inset of its own — each row pads itself, so nothing pulls back out. */
export const NOTICE_LIST = "divide-y divide-border/60"

/** The card the page and the Signals tab put a list in: the theme's own card
    ground, ring and radius, edge to edge. */
export const NOTICE_CARD = "@container min-w-0 overflow-hidden rounded-2xl bg-card text-card-foreground ring-1 ring-foreground/10"
