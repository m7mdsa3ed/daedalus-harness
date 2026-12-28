/* Where a notice goes when it is opened — the one place that reads a notice's
   link by its source, so the bell, the page, the Signals tab and a push tap
   cannot disagree. A thread notice opens its thread; a signal notice opens as
   itself, what the Notify step sent, with its run one press away; an ask the
   Asks tab; a report notice its report. */
import type { AppNotification } from "@/lib/notifications-inbox"
import { noticePath, reportPath, threadPath } from "@/lib/router"

export function notificationHref(n: Pick<AppNotification, "id" | "sessionId" | "ref">): string | null {
  if (n.sessionId) return threadPath(n.sessionId)
  const ref = n.ref
  if (ref?.source === "signal") {
    if (ref.askId) return "/signals?tab=asks"
    return noticePath(n.id)
  }
  if (ref?.source === "report") return reportPath(ref.reportKey)
  return null
}
