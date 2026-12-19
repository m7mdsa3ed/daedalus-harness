import * as React from "react"
import { History } from "lucide-react"
import { useJournalRetention, useSetJournalRetention } from "@/lib/queries/journal-retention"
import { useAppMeta, useFeature } from "@/lib/queries/surfaces"
import { captureError, type InlineError } from "@/lib/errors"
import { toast } from "@/lib/toast"
import { Input } from "@/components/ui/input"
import { Notice } from "@/components/notice"
import { Field, FormActions, Group, PageForm, PageHeader, Row, Section, StatusBadge } from "./primitives"
import { sectionMeta } from "./sections"

/* ── Settings › Retention ──
   How long a retired thread's event log — the transcript a thread is read from
   without spawning an agent — is kept in the database before the hourly sweep
   drops it (`SessionManager.pruneJournals`).

   Dropping it never loses the conversation: the thread's row stays, and opening
   a pruned thread revives it through the runtime's own store (`session/load`),
   which is the source resuming was always read from. So the window is a
   question about database size, not about losing history — said in words here
   so nobody sets it to 0 to save space expecting to lose what they wrote.

   The window is server state (`journal-retention.ts`), not a device pick, and
   the sweep reads it on every run: a saved value applies on the next hourly
   sweep with no restart. A deployment that never saved one here runs on
   `sessionJournalRetentionDays` from data/config.json, which the server
   answers as `fallback` and which this page draws while it is what is in force.

   `-1` turns the sweep off (keep every archive), `0` drops a retired archive at
   the next sweep, and a positive number keeps it that many days. */
export function RetentionPage() {
  const meta = sectionMeta("retention")
  const offered = useFeature("journalRetention")
  const appMeta = useAppMeta()
  const { days, fallback } = useJournalRetention()
  const save = useSetJournalRetention()
  const [draft, setDraft] = React.useState("")
  const [saveError, setSaveError] = React.useState<InlineError | null>(null)
  /* The field follows the server's answer until somebody types into it — a
     value saved from another device, or the first read landing, should not be
     overwritten by an empty draft. */
  const [edited, setEdited] = React.useState(false)
  React.useEffect(() => {
    if (!edited) setDraft(String(days))
  }, [days, edited])

  const parsed = Number(draft)
  const invalid = draft.trim() === "" || !Number.isInteger(parsed) || parsed < -1 || parsed > 3_650
  const changed = !invalid && parsed !== days

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (invalid || !changed) return
    setSaveError(null)
    try {
      await save.mutateAsync({ days: parsed })
      setEdited(false)
      toast.success("Retention saved", {
        description:
          parsed < 0
            ? "Archives are kept forever from the next sweep."
            : parsed === 0
              ? "Retired archives are dropped at the next sweep."
              : `Retired archives are kept for ${parsed} day${parsed === 1 ? "" : "s"}.`,
      })
    } catch (err) {
      setSaveError(captureError(err, "Couldn't save the retention window"))
    }
  }

  /* Only a definite answer blocks or says "older server": while /api/meta is
     loading its features read as [], which is not the same as a server that
     predates this setting. */
  if (appMeta.isError || (!appMeta.isPending && !offered)) {
    return (
      <>
        <PageHeader meta={meta} />
        <Section>
          <Notice tone="info">
            {appMeta.isError
              ? "Couldn't read this server's capabilities, so the retention window can't be changed here right now."
              : `This server build predates a settable retention window. The sweep still runs on its deployment setting (currently ${days} day${days === 1 ? "" : "s"}) and nothing here can change it.`}
          </Notice>
        </Section>
      </>
    )
  }

  return (
    <>
      <PageHeader meta={meta} />
      <PageForm onSubmit={submit}>
        <Group
          label="Journal retention"
          hint="How long the database keeps a retired thread's transcript. Only a thread with no running agent process is ever eligible."
        >
          <Row
            icon={History}
            title="Keep retired transcripts for"
            subtitle="Days after a thread's last event before its journal is dropped. The thread itself — title, project, links, model — is never touched."
          >
            <StatusBadge tone="info" dot={false}>
              {days < 0 ? "Off" : days === 0 ? "Drop at next sweep" : `${days} day${days === 1 ? "" : "s"}`}
            </StatusBadge>
          </Row>
          <Field
            label="Days"
            hint={
              invalid
                ? "A whole number: -1 turns the sweep off, 0 drops a retired archive at the next sweep, a positive number keeps it that many days."
                : `-1 turns the sweep off, 0 drops a retired archive at the next sweep. Deployment default: ${fallback} day${fallback === 1 ? "" : "s"} (data/config.json).`
            }
          >
            <Input
              type="number"
              inputMode="numeric"
              min={-1}
              max={3_650}
              step={1}
              value={draft}
              aria-invalid={invalid}
              aria-label="Days to keep a retired thread's journal"
              className="max-w-40 pointer-coarse:h-11"
              onChange={(e) => {
                setEdited(true)
                setDraft(e.target.value)
              }}
              onBlur={() => {
                if (invalid) {
                  setDraft(String(days))
                  setEdited(false)
                }
              }}
            />
          </Field>
          <Notice tone="neutral">
            A pruned thread is not lost: its row stays, and opening it revives the conversation from the agent&apos;s own
            store. The next sweep runs within the hour — no restart needed.
          </Notice>
        </Group>
        <FormActions
          busy={save.isPending}
          submitLabel="Save"
          error={saveError}
          leading={
            <span className="text-sm text-muted-foreground">
              {days < 0
                ? "Nothing is dropped."
                : days === 0
                  ? "Retired archives go at the next sweep."
                  : `Retired archives go after ${days} day${days === 1 ? "" : "s"}.`}
            </span>
          }
        />
      </PageForm>
    </>
  )
}
