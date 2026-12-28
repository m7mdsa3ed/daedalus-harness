/* ── /notifications/<id> — one signal notice ──
   What a Notify step sent, and nothing else: its title, and its body drawn as
   markdown (or as the view an `openui-lang` fence describes). The run that sent
   it — every step, its output and its state — is one press away on "View run",
   because a reader opening a message wants the message. The step's `data` is
   not drawn: it is context kept for whoever investigates, and the run has it. */
import * as React from "react"
import { BellIcon, RadioTowerIcon, WorkflowIcon } from "lucide-react"
import { useNavigate, useParams } from "react-router"

import { Empty } from "@/components/empty"
import { ErrorNote } from "@/components/error-note"
import { MetaFact, SurfaceHeader } from "@/components/page-primitives"
import { Section, StatusBadge } from "@/components/settings/primitives"
import { signalPath, signalRunPath } from "@/components/signals/status"
import { ProseWithOpenui } from "@/components/tool-parts"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { inlineFromQuery } from "@/lib/errors"
import { useMarkNotificationsRead, useSignalNotice } from "@/lib/queries/surfaces"
import { notificationsPath } from "@/lib/router"
import { shortAge } from "@/lib/time"

export function NoticePage() {
  const { noticeId = "" } = useParams()
  const navigate = useNavigate()
  const { notice, isFetching, error: readError, refetch } = useSignalNotice(noticeId)
  const error = React.useMemo(() => inlineFromQuery(readError, "Couldn't read the notification"), [readError])
  const { mutate: markRead } = useMarkNotificationsRead()
  const back = () => void navigate(notificationsPath())

  /* A push tap lands here without passing a row, so the page is what marks it
     read. Once per notice: the write refetches the list this reads. */
  const marked = React.useRef<string | null>(null)
  const unreadId = notice && !notice.read ? notice.id : null
  React.useEffect(() => {
    if (!unreadId || marked.current === unreadId) return
    marked.current = unreadId
    markRead(unreadId)
  }, [unreadId, markRead])

  if (!notice)
    return (
      <>
        <SurfaceHeader title="Notification" onBack={back} />
        {/* A cached list may predate the notice, so only a settled read says it is gone. */}
        {isFetching ? (
          <div role="status" aria-label="Loading notification" className="space-y-3">
            <Skeleton className="h-4 w-full" />
            <Skeleton className="h-4 w-11/12" />
            <Skeleton className="h-4 w-2/3" />
          </div>
        ) : error ? (
          <Section>
            <ErrorNote error={error} onRetry={refetch} />
          </Section>
        ) : (
          <Empty size="lg" icon={BellIcon}>
            This notification is no longer in the inbox.
          </Empty>
        )}
      </>
    )

  const ref = notice.ref?.source === "signal" ? notice.ref : null
  const source = ref?.signalId ? (ref.runId ? signalRunPath(ref.signalId, ref.runId) : signalPath(ref.signalId)) : null

  return (
    <>
      <SurfaceHeader
        title={<span className="break-words">{notice.title || "Notification"}</span>}
        onBack={back}
        meta={
          <span className="flex flex-wrap items-center gap-x-4 gap-y-1">
            {notice.level === "error" && <StatusBadge tone="bad">Error</StatusBadge>}
            {notice.level === "warn" && <StatusBadge tone="warn">Warning</StatusBadge>}
            {ref?.dryRun && <StatusBadge tone="info" dot={false}>Dry run</StatusBadge>}
            <MetaFact icon={RadioTowerIcon} title="Signal">{ref?.signalName ?? "Signal"}</MetaFact>
            <MetaFact title={new Date(notice.createdAt).toLocaleString()}>{shortAge(notice.createdAt)}</MetaFact>
          </span>
        }
        actions={
          source && (
            <Button variant="outline" onClick={() => void navigate(source)}>
              <WorkflowIcon data-icon="inline-start" />
              {ref?.runId ? "View run" : "View signal"}
            </Button>
          )
        }
      />
      {notice.body ? (
        <ProseWithOpenui text={notice.body} className="[overflow-wrap:anywhere]" />
      ) : (
        <p className="text-sm text-muted-foreground">This notification has no text beyond its title.</p>
      )}
    </>
  )
}
