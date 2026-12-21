/* ── /reports/<key> — one report ──
   A report is one durable inbox row (notifications, source `report`), rewritten
   in place by addOrUpdateReport and addressed by its key. The row carries its
   document in `data`: a JSON Schema (`schema`), a view in openui-lang (`view`)
   and the rows it draws (`rows`). This page draws the view when there is one and
   the rows as they are when there is not, so a report written before it has a
   view is still readable — which is the whole point of the schema. */
import * as React from "react"
import { useNavigate, useParams } from "react-router"
import { ChartColumnIcon } from "lucide-react"

import { Empty } from "@/components/empty"
import { ErrorNote } from "@/components/error-note"
import { SurfaceHeader } from "@/components/page-primitives"
import { Section } from "@/components/settings/primitives"
import { Skeleton } from "@/components/ui/skeleton"
import { inlineFromQuery } from "@/lib/errors"
import { useReport } from "@/lib/queries/surfaces"
import { shortAge } from "@/lib/time"

const OpenuiView = React.lazy(() =>
  import("@/components/openui-view").then((module) => ({ default: module.OpenuiView }))
)

/** What a report document may hold; anything else is ignored. */
type ReportDocument = {
  schema?: Record<string, unknown>
  view?: string
  rows?: unknown[]
  version?: number
}

function readDocument(data: unknown): ReportDocument {
  if (!data || typeof data !== "object" || Array.isArray(data)) return {}
  const d = data as Record<string, unknown>
  return {
    schema: d.schema && typeof d.schema === "object" && !Array.isArray(d.schema) ? (d.schema as Record<string, unknown>) : undefined,
    view: typeof d.view === "string" ? d.view : undefined,
    rows: Array.isArray(d.rows) ? d.rows : undefined,
    version: typeof d.version === "number" ? d.version : undefined,
  }
}

export function ReportPage() {
  const { reportKey = "" } = useParams()
  const key = decodeURIComponent(reportKey)
  const navigate = useNavigate()
  const { report, isPending, error, refetch } = useReport(key)
  const errorNote = React.useMemo(() => inlineFromQuery(error, "Couldn't read the report"), [error])
  const doc = React.useMemo(() => readDocument(report?.data), [report])

  if (!report && isPending) {
    return (
      <>
        <div className="mb-8 border-b pb-6">
          <Skeleton className="h-8 w-56 max-w-full" />
          <Skeleton className="mt-2 h-4 w-2/3" />
        </div>
        <Section>
          <Skeleton className="h-40 w-full" />
        </Section>
      </>
    )
  }

  return (
    <>
      <SurfaceHeader
        icon={ChartColumnIcon}
        title={report?.title || key}
        description={report?.body ?? undefined}
        meta={report ? <>First written {shortAge(report.createdAt)}</> : undefined}
        onBack={() => void navigate("/notifications")}
      />
      {!report && errorNote ? (
        <Section>
          <ErrorNote error={errorNote} onRetry={refetch} />
        </Section>
      ) : !report ? (
        <Empty size="lg" icon={ChartColumnIcon}>
          No report has been written under “{key}” yet.
        </Empty>
      ) : doc.view ? (
        <Section>
          <React.Suspense fallback={<Skeleton className="h-40 w-full" />}>
            <OpenuiView code={withRows(doc.view, doc.rows ?? [])} streaming={false} />
          </React.Suspense>
        </Section>
      ) : (
        <Section label="Data" count={doc.rows?.length}>
          <pre className="max-h-[60vh] min-w-0 overflow-auto rounded-xl bg-muted/40 p-4 font-mono text-[11.5px] leading-relaxed whitespace-pre-wrap break-words">
            {JSON.stringify(dataOf(report.data), null, 2)}
          </pre>
        </Section>
      )}
    </>
  )
}

/** The stored view plus the document's rows as a `rows` statement ahead of it.
    openui-lang resolves references after parsing, so a statement written first
    is visible to every line of the view that follows — and the view itself
    never has to embed data it does not own. Rows are JSON-encoded: a run
    wrote them from the outside, so they are data, never program text. */
function withRows(view: string, rows: unknown[]): string {
  return `rows = ${JSON.stringify(rows)}\n${view}`
}

/** The document's own fields without the view, which is the other branch. */
function dataOf(data: unknown): unknown {
  const doc = readDocument(data)
  return { schema: doc.schema, rows: doc.rows ?? [], version: doc.version }
}
