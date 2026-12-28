import * as React from "react"
import { Navigate, useNavigate, useParams } from "react-router"
import { Plus, Tag, Trash2 } from "lucide-react"
import {
  useCreateThreadTag,
  useDeleteThreadTag,
  useUpdateThreadTag,
} from "@/lib/queries/thread-tags"
import { captureError, inlineFromQuery, type InlineError } from "@/lib/errors"
import { useServer } from "@/lib/server-context"
import { threadTagsKey } from "@/lib/queries/keys"
import { useApiQuery } from "@/lib/queries/helpers"
import { Empty } from "@/components/empty"
import type { ThreadTag } from "@/lib/settings"
import type { ColumnDef } from "@/lib/table"
import { useIsNarrow } from "@/hooks/use-device"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"
import { Input } from "@/components/ui/input"
import { DataTable, type TableAction } from "@/components/ui/data-table"
import { useTableFilter } from "@/lib/use-table-filter"
import { ErrorNote } from "@/components/error-note"
import { settingsFormPath, settingsPath } from "@/lib/router"
import { tagIcon } from "@/lib/thread-tags"
import { TagIconPicker } from "@/components/tag-icon-picker"
import { Field, FormActions, FormPageHeader, FormSection, PageForm, PageHeader, Section, StatusBadge } from "./primitives"
import { sectionMeta } from "./sections"

/* ── Thread tags ──
   The vocabulary a thread is flagged with (docs/thread-tags.md): builtins the
   server ships — `deleted`/`hidden`/`closed` derived from the row's
   timestamps, `done`, `signal`, `github`, `bugsnag` — beside the person's
   own. Every tag carries a title, a description of what it means and an
   icon; the icon picker here offers the names the client knows how to draw
   (`TAG_ICONS`), and an unknown name draws the generic tag rather than
   breaking.

   A builtin's words stay editable and it cannot be deleted — the server
   refuses, and the delete action is not offered. Its `id` never changes:
   the derivation and stored assignments point at it. Layout mirrors Model
   roles: inline title/description on desktop, a form page on a phone. */

const INPUT = "pointer-coarse:h-11"
const UNSET = "border-dashed"

export function ThreadTagsPage() {
  const meta = sectionMeta("thread-tags")
  const navigate = useNavigate()
  const state = useApiQuery<ThreadTag[]>(threadTagsKey(useServer()), "/api/thread-tags", { staleTime: 60_000 })
  const tags = React.useMemo(() => (Array.isArray(state.data) ? state.data : []), [state.data])
  const updateTag = useUpdateThreadTag()
  const deleteTag = useDeleteThreadTag()
  const [error, setError] = React.useState<InlineError | null>(null)

  const rootRef = React.useRef<HTMLDivElement>(null)
  const narrow = useIsNarrow(rootRef)

  const updateField = React.useCallback(
    (id: string, field: "title" | "description", value: string) => {
      updateTag.mutate({ id, [field]: value }, {
        onError: (err) => setError(captureError(err, "Couldn't update the tag")),
      })
    },
    [updateTag],
  )

  const removeTag = React.useCallback(
    (id: string) => {
      deleteTag.mutate({ id }, {
        onError: (err) => setError(captureError(err, "Couldn't delete the tag")),
      })
    },
    [deleteTag],
  )

  const f = useTableFilter(tags, {
    text: (t) => `${t.id} ${t.title} ${t.description}`,
    placeholder: "Search tags…",
    fields: [{ id: "kind", label: "Kind", of: (t) => (t.builtin ? "Built-in" : "Custom") }],
  })

  const columns = React.useMemo<ColumnDef<ThreadTag, unknown>[]>(
    () => [
      {
        id: "tag",
        header: "Tag",
        meta: { title: true, className: "w-[18rem]" },
        cell: ({ row }) => {
          const tag = row.original
          const Icon = tagIcon(tag.icon)
          return (
            <div className="min-w-0 space-y-1 py-0.5">
              <div className="flex items-center gap-2">
                <Icon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                <SavedInput
                  value={tag.title}
                  onSave={(v) => updateField(tag.id, "title", v)}
                  placeholder="Tag title"
                  aria-label={`Title for ${tag.id}`}
                  className={cn(INPUT, "font-medium")}
                />
              </div>
              <div className="flex items-center gap-1.5 pl-6">
                <Badge variant="secondary" className="max-w-full truncate font-mono" title={tag.id}>
                  {tag.id}
                </Badge>
                {tag.builtin && <Badge variant="outline">Built-in</Badge>}
              </div>
            </div>
          )
        },
      },
      {
        id: "description",
        header: "Description",
        cell: ({ row }) => {
          const tag = row.original
          return (
            <SavedInput
              value={tag.description}
              onSave={(v) => updateField(tag.id, "description", v)}
              placeholder="What being tagged means — one line"
              aria-label={`Description for ${tag.id}`}
              className={cn(INPUT, !tag.description.trim() && UNSET)}
            />
          )
        },
      },
      {
        id: "status",
        header: "Status",
        meta: { align: "end", className: "w-32" },
        cell: ({ row }) => <TagStatus tag={row.original} />,
      },
    ],
    [updateField],
  )

  const actions = React.useMemo<TableAction<ThreadTag>[]>(
    () => [
      {
        id: "delete",
        label: "Delete tag",
        icon: <Trash2 />,
        tone: "danger",
        disabled: (tag) => tag.builtin,
        onClick: (tag) => removeTag(tag.id),
      },
    ],
    [removeTag],
  )

  const addButton = (
    <Button type="button" onClick={() => void navigate(settingsFormPath("thread-tags"))}>
      <Plus data-icon="inline-start" /> New tag
    </Button>
  )

  return (
    <div ref={rootRef}>
      <PageHeader meta={meta} action={addButton} />
      {error && (
        <Section>
          <ErrorNote error={error} />
        </Section>
      )}
      {state.error ? (
        <Section>
          <ErrorNote error={inlineFromQuery(state.error, "Couldn't read the thread tags")} onRetry={() => void state.refetch()} />
        </Section>
      ) : tags.length === 0 && !state.isPending ? (
        <Empty size="lg" icon={Tag} action={<div className="[&_[data-slot=button]]:pointer-coarse:h-11">{addButton}</div>}>
          No tags yet.
        </Empty>
      ) : (
        <Section
          label="Tags"
          count={state.isPending ? undefined : tags.length}
          hint="Built-in tags ship with the server and cannot be deleted; their titles and descriptions are yours to edit. Deleting a custom tag leaves threads carrying it flagged with a tag no surface can name — the chip simply stops drawing."
        >
          <DataTable
            columns={columns}
            data={f.rows}
            getRowId={(t) => t.id}
            isLoading={state.isPending}
            pageSize={25}
            actions={actions}
            mark={() => <Tag />}
            filtering={f.filtering}
            emptyIcon={<Tag />}
            onRowClick={narrow ? (t) => void navigate(settingsFormPath("thread-tags", t.id)) : undefined}
            mobile={{ renderRow: (tag) => <TagRow tag={tag} /> }}
          />
        </Section>
      )}
    </div>
  )
}

/** Add a tag ("new") or edit the one the route names. */
export function ThreadTagFormPage() {
  const { entryId } = useParams()
  const navigate = useNavigate()
  const state = useApiQuery<ThreadTag[]>(threadTagsKey(useServer()), "/api/thread-tags", { staleTime: 60_000 })
  const tags = React.useMemo(() => (Array.isArray(state.data) ? state.data : []), [state.data])
  const createTag = useCreateThreadTag()
  const updateTag = useUpdateThreadTag()
  const deleteTag = useDeleteThreadTag()
  const [error, setError] = React.useState<InlineError | null>(null)
  const [draftId, setDraftId] = React.useState("")
  const [draftTitle, setDraftTitle] = React.useState("")
  const [draftDescription, setDraftDescription] = React.useState("")
  const [draftIcon, setDraftIcon] = React.useState("tag")
  const adding = entryId === "new"
  const editing = adding ? undefined : tags.find((t) => t.id === entryId)
  if (!adding && !editing) return <Navigate to={settingsPath("thread-tags")} replace />
  const back = () => void navigate(settingsPath("thread-tags"))

  const addTag = () => {
    const title = draftTitle.trim()
    if (!title) return
    createTag.mutate(
      {
        ...(draftId.trim() ? { id: draftId.trim() } : {}),
        title,
        description: draftDescription.trim(),
        icon: draftIcon,
      },
      {
        onSuccess: back,
        onError: (err) => setError(captureError(err, "Couldn't add the tag")),
      },
    )
  }
  const save = (id: string, field: "title" | "description" | "icon", value: string) =>
    updateTag.mutate({ id, [field]: value }, {
      onError: (err) => setError(captureError(err, "Couldn't update the tag")),
    })

  return (
    <>
      <FormPageHeader
        title={editing ? "Edit tag" : "Add a tag"}
        description={
          editing
            ? `${editing.id} cannot be renamed; title, description and icon save as you pick them.`
            : "Id is optional and cannot change once the tag exists; leave it empty and the server mints one."
        }
        onBack={back}
      />
      {editing ? (
        <PageForm onSubmit={(e) => e.preventDefault()}>
          <FormSection label="Tag">
            <Field label="Title">
              <SavedInput
                value={editing.title}
                onSave={(v) => save(editing.id, "title", v)}
                placeholder="Tag title"
                aria-label={`Title for ${editing.id}`}
                className={cn(INPUT, "font-medium")}
              />
            </Field>
            <Field label="Description">
              <SavedInput
                value={editing.description}
                onSave={(v) => save(editing.id, "description", v)}
                placeholder="What being tagged means — one line"
                aria-label={`Description for ${editing.id}`}
                className={cn(INPUT, !editing.description.trim() && UNSET)}
              />
            </Field>
            <Field label="Icon">
              <TagIconPicker value={editing.icon} onPick={(icon) => save(editing.id, "icon", icon)} />
            </Field>
          </FormSection>
          <FormActions
            busy={false}
            error={error}
            done={back}
            leading={
              editing.builtin ? undefined : (
                <Button
                  variant="outline"
                  type="button"
                  className="text-destructive"
                  onClick={() =>
                    deleteTag.mutate(
                      { id: editing.id },
                      {
                        onSuccess: back,
                        onError: (err) => setError(captureError(err, "Couldn't delete the tag")),
                      },
                    )
                  }
                  aria-label={`Delete tag ${editing.id}`}
                >
                  <Trash2 data-icon="inline-start" />
                  Delete tag
                </Button>
              )
            }
          />
        </PageForm>
      ) : (
        <PageForm
          onSubmit={(e) => {
            e.preventDefault()
            addTag()
          }}
        >
          <FormSection label="Tag">
            <Field label="Id">
              <Input
                value={draftId}
                onChange={(e) => setDraftId(e.target.value)}
                placeholder="Id (optional) — urgent"
                title="Optional. What a thread's assignment points at; it cannot be changed once the tag exists. Leave empty and the server mints one."
                aria-label="Id"
                className={cn(INPUT, "font-mono")}
              />
            </Field>
            <Field label="Title">
              <Input
                value={draftTitle}
                onChange={(e) => setDraftTitle(e.target.value)}
                placeholder="Title — Urgent"
                aria-label="Title"
                className={INPUT}
                required
              />
            </Field>
            <Field label="Description">
              <Input
                value={draftDescription}
                onChange={(e) => setDraftDescription(e.target.value)}
                placeholder="Description — Needs attention before the release"
                aria-label="Description"
                className={INPUT}
              />
            </Field>
            <Field label="Icon">
              <TagIconPicker value={draftIcon} onPick={setDraftIcon} />
            </Field>
          </FormSection>
          <FormActions busy={createTag.isPending} onCancel={back} error={error} submitLabel="Add tag" />
        </PageForm>
      )}
    </>
  )
}

/** An input over a value the server owns (see model-roles' `SavedInput`). */
function SavedInput({
  value,
  onSave,
  ...props
}: Omit<React.ComponentProps<typeof Input>, "value" | "onChange"> & {
  value: string
  onSave: (value: string) => void
}) {
  const [local, setLocal] = React.useState(value)
  const focused = React.useRef(false)
  React.useEffect(() => {
    if (!focused.current) setLocal(value)
  }, [value])
  return (
    <Input
      {...props}
      value={local}
      onChange={(e) => {
        setLocal(e.target.value)
        onSave(e.target.value)
      }}
      onFocus={() => (focused.current = true)}
      onBlur={() => {
        focused.current = false
        setLocal(value)
      }}
      onClick={(e) => e.stopPropagation()}
    />
  )
}

/** The status cell: built-in, or warn when nothing says what the tag means. */
function TagStatus({ tag }: { tag: ThreadTag }) {
  if (tag.builtin) return <StatusBadge tone="ok">Built-in</StatusBadge>
  return tag.description.trim() ? (
    <StatusBadge tone="ok">Ready</StatusBadge>
  ) : (
    <StatusBadge tone="warn">No description</StatusBadge>
  )
}

/** A tag on a phone: tap to edit; icon, title, description and id beneath. */
function TagRow({ tag }: { tag: ThreadTag }) {
  const Icon = tagIcon(tag.icon)
  return (
    <div className="flex min-w-0 items-center gap-3">
      <div className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
        <Icon className="size-4" />
      </div>
      <div className="min-w-0 flex-1">
        <div className="truncate text-sm font-medium">{tag.title || tag.id}</div>
        <div
          className={cn(
            "truncate text-sm",
            tag.description.trim() ? "text-muted-foreground" : "italic text-muted-foreground",
          )}
        >
          {tag.description.trim() || "No description"}
        </div>
        <div className="truncate font-mono text-xs text-muted-foreground">
          {tag.id}
          {tag.builtin ? " · built-in" : ""}
        </div>
      </div>
    </div>
  )
}
