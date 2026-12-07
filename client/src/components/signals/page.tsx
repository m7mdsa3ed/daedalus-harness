/* ── /signals — the surface ──
   One route element, three faces picked from the path: `/signals` the list
   (six tabs), `/signals/<id>` the builder (vendored from mawared, `./mawared`) and `/signals/<id>/runs/<runId>`
   one run. A server without the `signals` feature has none of it, and the
   page says so rather than drawing requests that 404. */
import { lazy, Suspense } from "react"
import { useParams } from "react-router"
import { RadioTowerIcon } from "lucide-react"

import { Empty } from "@/components/empty"
import type { Actions } from "@/lib/actions"
import { useFeature } from "@/lib/queries/surfaces"
import { SignalsListPage } from "./list-page"
import { SignalRunPage } from "./run-page"

// The builder pulls in the canvas, elk and every panel; only a signal page pays for it.
const MawaredBuilder = lazy(() => import("./mawared"))

export function SignalsPage({ actions }: { actions: Actions }) {
  const params = useParams()
  const supported = useFeature("signals")
  if (!supported)
    return (
      <Empty size="lg" icon={RadioTowerIcon}>
        This server has no Signals yet. Update it to use them.
      </Empty>
    )
  if (params.signalId && params.runId) return <SignalRunPage key={params.runId} signalId={params.signalId} runId={params.runId} />
  if (params.signalId) return (
      <Suspense fallback={null}>
        <MawaredBuilder key={params.signalId} signalId={params.signalId} actions={actions} />
      </Suspense>
    )
  return <SignalsListPage />
}
