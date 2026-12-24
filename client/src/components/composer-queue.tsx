/* Messages wait here until the active turn finishes. A composer steer waits
   here for its undo window (`steerAt`) as an editable row, then is on the
   wire and is shown only until its transcript bubble lands. */
import * as React from "react"
import { DndContext, PointerSensor, closestCenter, useSensor, useSensors, type DragEndEvent } from "@dnd-kit/core"
import { SortableContext, arrayMove, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable"
import { CSS } from "@dnd-kit/utilities"
import {
  ChevronRightIcon,
  ChevronsDownUpIcon,
  ChevronsUpDownIcon,
  CornerDownRightIcon,
  GripVerticalIcon,
  ImageIcon,
  ListTodoIcon,
  PaperclipIcon,
  PencilIcon,
  SendHorizontalIcon,
  TriangleAlertIcon,
  XIcon,
} from "lucide-react"
import type { QueuedMessage } from "@daedalus/protocol"

import { formatElapsed } from "@/components/step-row"
import { Timestamp } from "@/components/tool-parts"
import { UserMessageFold, UserMessageText } from "@/components/thread-items/user-message"
import { parseTaskNotification, type TaskNotification } from "@/lib/tools"
import type { Actions } from "@/lib/actions"
import type { ThreadState } from "@/lib/store"
import { formatBytes } from "@/lib/attachments"
import { useAttachmentUrl } from "@/components/composer-attachments"
import { Badge } from "@/components/ui/badge"
import { SmokeGlow } from "@/components/ui/smoke-glow"

const STEER_COLORS = ["var(--chart-1)", "var(--chart-2)", "var(--chart-3)", "var(--chart-4)"]
import { Button } from "@/components/ui/busy-button"
import { Checkbox } from "@/components/ui/checkbox"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { cn } from "@/lib/utils"
import { Fold } from "@/components/ui/fold"
import { useLayoutOptionsContext } from "@/lib/layout-options"
import { useNow } from "@/components/composer/agents-indicator"
import { dominantTextDir } from "@/lib/text-direction"
import { land, takeoff } from "@/lib/morph"

export function ComposerQueue({
  sessionId,
  thread,
  actions,
  onEdit,
}: {
  sessionId: string
  thread: ThreadState
  actions: Actions
  /** Put these words back in the composer. The row has already been removed
      from the queue by the time this is called — see the note above. */
  onEdit: (text: string) => void
}) {
  /* A drop is drawn at once and the server's `queue` event replaces it: the
     order is kept against the list it was dragged from, so the next event —
     the answer, or anyone else's edit — is what is drawn, with no effect to
     clear it. */
  const [dragged, setDragged] = React.useState<{ from: QueuedMessage[]; ids: string[] } | null>(null)
  /* A steer in its undo window is drawn with the steers (it is one, a few
     seconds early) but stays editable; it never joins the drag or the picks. */
  const steers = thread.queue.filter((item) => item.steer || item.steerAt !== undefined)
  const queued = thread.queue.filter((item) => !item.steer && item.steerAt === undefined)
  const editable =
    dragged?.from === thread.queue
      ? dragged.ids.flatMap((id) => queued.find((item) => item.id === id) ?? [])
      : queued
  const items = [...steers, ...editable]
  const count = items.length
  const settings = steers.filter((item) => item.setting).length
  const tally = [
    count - settings > 0 && `${count - settings} ${count - settings === 1 ? "message" : "messages"}`,
    settings > 0 && `${settings} ${settings === 1 ? "setting" : "settings"}`,
  ].filter(Boolean).join(", ")
  /* The grip is its own target (as on Settings › Projects), so one pointer
     sensor covers mouse and touch with no swipe-versus-drag question. */
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 4 } }))
  /* Rows picked for "Send selected". Held in the component, not the store: a
     pick is a gesture on this device, and a row that left the queue drops out
     of it below rather than being sent as a stale id. */
  const [picked, setPicked] = React.useState<ReadonlySet<string>>(new Set())
  const pickedIds = editable.filter((item) => picked.has(item.id)).map((item) => item.id)
  const toggle = (id: string) =>
    setPicked((prev) => {
      const next = new Set(prev)
      if (!next.delete(id)) next.add(id)
      return next
    })
  const [busy, setBusy] = React.useState(false)
  /* ── One fold for the whole list ──
     Each row folds on its own (its chevron), and this is the reader's "open
     them all" over that: a counter, not a boolean, so a row remembers the
     answer it was given until the next one. Keyed off `queueCollapsed`, so a
     reader who keeps their queue open is not re-collapsed by a list that
     merely re-rendered — the mode is the option's, the temporary answer is
     this counter's. */
  const { queueCollapsed } = useLayoutOptionsContext()
  const [override, setAll] = React.useState<{ option: boolean; open: boolean } | null>(null)
  /* The override belongs to the setting it was made under: turn the option on
     and every row folds again, because the reader just said how they want the
     list drawn. Without this the "Open all" they clicked once would follow
     them into every later thread of this device. */
  const expanded = override && override.option === queueCollapsed ? override.open : !queueCollapsed
  const foldAll = (open: boolean) => setAll({ option: queueCollapsed, open })
  if (count === 0) return null

  /* A failed connection can act on nothing; an archived thread has no process
     to send through, but its queue is rows and stays editable — the server
     answers those three without an agent. */
  const closed = thread.phase.kind === "failed" || thread.phase.kind === "deleted"
  const canSend = !closed && !thread.archived
  const canEdit = !closed
  const running = thread.turnActive
  const sortable = canEdit && editable.length > 1
  const onDragEnd = ({ active, over }: DragEndEvent) => {
    if (!over || active.id === over.id) return
    const ids = editable.map((item) => item.id)
    const from = ids.indexOf(String(active.id))
    const to = ids.indexOf(String(over.id))
    if (from < 0 || to < 0) return
    const next = arrayMove(ids, from, to)
    setDragged({ from: thread.queue, ids: next })
    void actions.queueReorder(sessionId, next).catch(() => setDragged(null))
  }
  const sendMany = (ids: string[]) => {
    setBusy(true)
    void actions
      .queueSendNow(sessionId, ids.length > 0 ? ids : undefined)
      .then(() => setPicked(new Set()))
      .catch(() => {})
      .finally(() => setBusy(false))
  }
  return (
    <section aria-label="Pending updates">
      <header className="mb-2 flex items-center justify-between px-3">
        <h3 className="text-xs font-medium text-muted-foreground">
          Up next
        </h3>
        <div className="flex items-center gap-2">
          {/* Open or fold every row at once — the glyph alone, because this
              header already carries a count and "Send all" and stands over a
              composer that is often half a panel wide. Not drawn for a single
              row: there is nothing to do it to. */}
          {count > 1 && (
            <Button
              variant="ghost"
              size="icon-xs"
              className="text-muted-foreground"
              aria-expanded={expanded}
              aria-label={expanded ? "Fold every queued message" : "Open every queued message"}
              title={expanded ? "Fold every queued message" : "Open every queued message"}
              onClick={() => foldAll(!expanded)}
            >
              {expanded ? <ChevronsDownUpIcon /> : <ChevronsUpDownIcon />}
            </Button>
          )}
          {editable.length > 1 && (
            <Button
              variant="ghost"
              size="xs"
              className="text-primary hover:text-primary"
              disabled={!canSend}
              loading={busy}
              title={`${running ? "Stop the running turn and send" : "Send"} ${
                pickedIds.length > 0 ? "the selected messages" : "every queued message"
              } together as one`}
              onClick={() => sendMany(pickedIds)}
            >
              {pickedIds.length > 0 ? `Send ${pickedIds.length} selected` : "Send all"}
            </Button>
          )}
          <span className="text-xs tabular-nums text-muted-foreground">{tally}</span>
        </div>
      </header>
      <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={onDragEnd}>
        <SortableContext items={editable.map((item) => item.id)} strategy={verticalListSortingStrategy}>
          <ol className="flex min-w-0 flex-col gap-1">
            {items.map((item) => (
              <QueuedMessageRow
                key={item.id}
                item={item}
                next={item.id === editable[0]?.id}
                sessionId={sessionId}
                actions={actions}
                onEdit={onEdit}
                canSend={canSend && !item.steer}
                canEdit={canEdit && !item.steer}
                running={running}
                selected={picked.has(item.id)}
                onToggle={editable.length > 1 && !steers.includes(item) ? () => toggle(item.id) : undefined}
                sortable={sortable && !steers.includes(item)}
                opened={expanded}
              />
            ))}
          </ol>
        </SortableContext>
      </DndContext>
    </section>
  )
}

function QueuedMessageRow({
  item,
  next,
  sessionId,
  actions,
  onEdit,
  canSend,
  canEdit,
  running,
  selected,
  onToggle,
  sortable,
  opened,
}: {
  item: QueuedMessage
  /** The first row the turn's end will send — the first that is not a steer. */
  next: boolean
  sessionId: string
  actions: Actions
  onEdit: (text: string) => void
  canSend: boolean
  canEdit: boolean
  running: boolean
  selected: boolean
  /** Absent when there is nothing to pick between (one row, or a steer). */
  onToggle?: () => void
  /** Draws the grip. A steer never has one: it is already on the wire. */
  sortable: boolean
  /** The list's answer for this row's fold, from "Open all"/"Fold all".
      A row opens and closes on its own chevron too; this is what the header
      sets, and a new one overrides whatever the row was last left at. */
  opened: boolean
}) {
  /* Which action is running, so its own button wears the ring and spinner. */
  const [action, setBusy] = React.useState<"steer" | "send" | "edit" | "remove" | false>(false)
  const busy = action !== false
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: item.id,
    disabled: !sortable,
  })

  /* ── This row's fold ──
     The row's own chevron is the door, and the list's "Open all" is the other:
     `opened` is the option plus the header's override, so a row follows it
     until the reader clicks its own chevron, which is what `mine` holds. Held
     per row, not per list, because opening one message is the common case —
     you read the one you are about to change and leave the rest folded. */
  const [mine, setMine] = React.useState<{ list: boolean; open: boolean } | null>(null)
  /* The row's own answer belongs to the list answer it was made against: a
     new "Open all" or "Fold all", or the option changing, overrules whatever
     this row was left at. */
  const open = mine && mine.list === opened ? mine.open : opened
  /* A run reporting back is harness XML, not words anybody typed: drawn as the
     transcript's card would draw it, never as the raw block. */
  const task = React.useMemo(() => parseTaskNotification(item.text), [item.text])

  const run = (which: "steer" | "send" | "remove", op: Promise<unknown>) => {
    setBusy(which)
    void op.catch(() => {}).finally(() => setBusy(false))
  }
  /* Removed first, filled second, and the fill only on success: a message that
     is in the box *and* still in the queue is one that gets said twice. */
  const edit = () => {
    setBusy("edit")
    void actions
      .queueRemove(sessionId, item.id)
      .then(() => {
        /* Still drawn when the answer beats the `queue` event: taken off here,
           so the words fly back to the box either way. */
        takeoff("msg", node.current, item.text)
        onEdit(item.text)
      })
      .catch(() => {})
      .finally(() => setBusy(false))
  }

  /* ── The row's part in the thread's morphs (lib/morph.ts) ──
     It is where words sent into a running turn land, and where they leave
     from: when the queue drains (or Send now, or a steer is taken) the row
     goes and a user bubble with the same words mounts, so the row is taken off
     as it unmounts and the bubble lands it. A row that is simply removed takes
     off too and nothing lands it. */
  const node = React.useRef<HTMLLIElement | null>(null)
  const setRef = React.useCallback(
    (el: HTMLLIElement | null) => {
      node.current = el
      setNodeRef(el)
    },
    [setNodeRef]
  )
  React.useLayoutEffect(() => {
    const el = node.current
    const words = item.text
    land("msg", el, words)
    return () => takeoff("msg", el, words)
    // Mount and unmount only: the row's words do not change under it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const { steerRingGradient } = useLayoutOptionsContext()
  /* The undo window, counted down: the row is still the reader's until then. */
  const now = useNow(item.steerAt !== undefined)
  const steerIn = item.steerAt !== undefined ? Math.max(0, Math.ceil((item.steerAt - now) / 1000)) : null
  const steering = item.steer || steerIn !== null
  return (
    <li
      ref={setRef}
      style={{ transform: CSS.Transform.toString(transform), transition }}
      aria-busy={busy || undefined}
      data-open={open ? "" : undefined}
      className={cn(
        "group/queued relative flex min-w-0 flex-col gap-1 rounded-2xl border border-dashed bg-muted/50 p-2",
        "transition-colors hover:bg-muted",
        busy && "opacity-50",
        isDragging && "z-10 bg-muted"
      )}
    >
      {/* Every row is waiting on the agent — a steer for the next step
          boundary, a queued one for the turn's end — so each wears the smoke
          the composer wears while that turn runs. A steer, the one already on
          the wire, can wear it in the chart colours when the reader asked. */}
      <SmokeGlow
        colors={steering && steerRingGradient ? STEER_COLORS : undefined}
        puffs={2}
        className="-top-3 h-6"
      />
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-2 gap-y-1">
        <div className="flex min-w-0 items-center gap-2 px-1">
          {sortable && (
            <button
              type="button"
              className="shrink-0 cursor-grab touch-none text-muted-foreground hover:text-foreground active:cursor-grabbing"
              title="Drag to reorder"
              {...attributes}
              {...listeners}
            >
              <GripVerticalIcon className="size-3" />
            </button>
          )}
          {onToggle && (
            <Checkbox
              checked={selected}
              aria-label="Select to send"
              disabled={!canSend || busy}
              onCheckedChange={onToggle}
            />
          )}
          <span
            className={cn(
              "truncate text-xs font-medium",
              steering ? "text-primary" : next ? "text-foreground" : "text-muted-foreground"
            )}
            aria-label={
              steerIn !== null
                ? `Steering this turn in ${steerIn} seconds`
                : item.setting
                  ? "Setting change, shown at the next step"
                  : item.steer
                    ? "Steering this turn"
                    : next
                      ? "Up next"
                      : "Queued"
            }
          >
            {steerIn !== null
              ? `Steering in ${steerIn}s`
              : item.setting
                ? "Setting"
                : item.steer
                  ? "Steering"
                  : next
                    ? "Next"
                    : "Queued"}
          </span>
          {item.steer && !item.setting && <SentSteerWarning />}
          <span aria-hidden className="size-0.5 shrink-0 rounded-full bg-muted-foreground/40" />
          <Timestamp at={item.createdAt} className="shrink-0 text-xs text-muted-foreground" />
          {/* The fold. In the head, at the end of the words it opens, so the
              row reads "1:02 PM · Queued … ▸" — the message is the sentence,
              and this is what asks for the rest of it. */}
          <button
            type="button"
            aria-expanded={open}
            aria-label={open ? "Fold this message" : "Open this message"}
            title={open ? "Fold this message" : "Open this message"}
            className="-me-1 flex size-5 shrink-0 items-center justify-center rounded-md text-muted-foreground outline-none transition-colors hover:bg-background/60 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
            onClick={(event) => {
              event.stopPropagation()
              setMine({ list: opened, open: !open })
            }}
          >
            <ChevronRightIcon aria-hidden className={cn("size-3.5 transition-transform duration-200", open && "rotate-90")} />
          </button>
        </div>
        {!item.steer && (
          <div className="ms-auto flex flex-wrap items-center justify-end gap-1">
            {running && (
              <Button
                variant="ghost"
                size="xs"
                className="text-muted-foreground"
                disabled={!canSend || busy}
                loading={action === "steer"}
                title="Steer: send this into the running turn without stopping it"
                onClick={() => run("steer", actions.queueSteer(sessionId, item.id))}
              >
                <CornerDownRightIcon data-icon="inline-start" />
                {steerIn !== null ? "Steer now" : "Steer"}
              </Button>
            )}
            {steerIn === null && (
              <Button
                variant="ghost"
                size="xs"
                className="text-primary hover:text-primary"
                disabled={!canSend || busy}
                loading={action === "send"}
                title={running ? "Stop the running turn and send this now" : "Send this now"}
                onClick={() => run("send", actions.queueSendNow(sessionId, [item.id]))}
              >
                <SendHorizontalIcon data-icon="inline-start" />
                Send now
              </Button>
            )}
            <Button
              variant="ghost"
              size="xs"
              className="text-muted-foreground"
              disabled={!canEdit || busy}
              loading={action === "edit"}
              title="Take it back to the composer — this removes it from the queue"
              onClick={edit}
            >
              <PencilIcon data-icon="inline-start" />
              Edit
            </Button>
            <Button
              variant="ghost"
              size="xs"
              className="text-muted-foreground hover:text-destructive"
              disabled={!canEdit || busy}
              loading={action === "remove"}
              title="Remove from queue"
              onClick={() => run("remove", actions.queueRemove(sessionId, item.id))}
            >
              <XIcon data-icon="inline-start" />
              Remove
            </Button>
          </div>
        )}
      </div>
      {/* ── The message ──
          Folded, this is one clipped line of the words and the attachments are
          a count, because the row exists to tell you which message is waiting
          and the one after it has to stay in reach. Open, it is the whole
          thing, pictures included.

          The attachments come second: a message that is only pictures (no
          words) still has a line to clip, and `UserMessageText` on an empty
          string draws nothing — so the collapsed line would have been blank
          with the tiles hidden above it. A row with no text at all says how
          many pictures it is instead of clipping nothing. */}
      <Fold open swap={open}>
        <div
          dir={dominantTextDir(item.text)}
          className={cn("min-w-0 break-words px-1 text-sm text-muted-foreground", !open && !task && "truncate")}
        >
          {task ? (
            <QueuedTaskNotification task={task} open={open} />
          ) : open ? (
            <>
              {item.text.trim() === "" && item.attachments && item.attachments.length > 0 && (
                <p className="mb-1 truncate">{attachmentLine(item)}</p>
              )}
              {item.attachments && item.attachments.length > 0 && (
                <QueuedAttachments
                  attachments={item.attachments}
                  removable={canEdit && !busy}
                  onRemove={(id) =>
                    run(
                      "remove",
                      actions.queueUpdate(
                        sessionId,
                        item.id,
                        item.text,
                        (item.attachments ?? []).filter((ref) => ref.id !== id).map((ref) => ref.id)
                      )
                    )
                  }
                />
              )}
              <UserMessageText text={item.text} />
            </>
          ) : (
            <>
              <span className="block truncate">{item.text.trim() ? <UserMessageText text={item.text} /> : attachmentLine(item)}</span>
              {item.attachments && item.attachments.length > 0 && item.text.trim() && (
                <span className="sr-only">{attachmentLine(item)}</span>
              )}
            </>
          )}
        </div>
      </Fold>
    </li>
  )
}

/** A steer past its undo window is on the wire: the runtime has the words, so
    nothing here can take them back, and a Stop does not turn them into a
    message of their own — the runtime keeps them inside the stopped turn. */
function SentSteerWarning() {
  const text =
    "Sent to the agent, so it can't be undone. If the turn stops, it won't be sent again as a separate message: the runtime keeps it as part of the stopped turn."
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            role="img"
            tabIndex={0}
            aria-label={text}
            className="inline-flex shrink-0 text-warning"
          />
        }
      >
        <TriangleAlertIcon aria-hidden className="size-3.5" />
      </TooltipTrigger>
      <TooltipContent className="text-pretty">{text}</TooltipContent>
    </Tooltip>
  )
}

/** A queued `<task-notification>`: its status and summary on one line, with
    the counts under it. Unfolded, each failed step says why on a line of its
    own. The full result is the transcript card's to show. */
function QueuedTaskNotification({ task, open }: { task: TaskNotification; open: boolean }) {
  const failed = task.failures.length > 0 || task.status === "failed"
  const stats = [
    task.agentCount !== undefined && `${task.agentCount} agents`,
    failed && task.failures.length > 0 && `${task.failures.length} failed`,
    task.durationMs !== undefined && formatElapsed(task.durationMs),
  ].filter((entry): entry is string => typeof entry === "string")
  return (
    <div className="flex min-w-0 items-start gap-2">
      {failed ? (
        <TriangleAlertIcon aria-hidden className="mt-0.5 size-3.5 shrink-0 text-destructive" />
      ) : (
        <ListTodoIcon aria-hidden className="mt-0.5 size-3.5 shrink-0" />
      )}
      <div className="min-w-0">
        <p className={cn("font-medium", !open && "line-clamp-2", failed ? "text-destructive" : "text-foreground")}>
          {task.summary ?? "Background task finished"}
        </p>
        {stats.length > 0 && <p className="text-xs tabular-nums">{stats.join(" · ")}</p>}
        {open && task.failures.length > 0 && (
          <ul className="mt-1 space-y-1 text-xs">
            {task.failures.map((failure, index) => (
              <li key={index} className="min-w-0">
                <span className="font-mono text-destructive">{failure.label}</span>{" "}
                <span className="wrap-anywhere">{failure.message}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  )
}

/** Attachments stay inline with their pending prompt and can be removed independently.
    A picture is drawn as a thumbnail, the way the composer's chip and the sent
    bubble draw it — a queued screenshot named only "shot.png" is not what the
    reader is checking. Everything else stays a named badge. */
/** What a folded row says about what rides with it: "2 images", "1 file",
    "2 images and 1 file". The words of the message are the line; this is the
    count that would otherwise be three 56px tiles the fold has to hide. */
function attachmentLine(item: QueuedMessage) {
  const all = item.attachments ?? []
  const images = all.filter((ref) => ref.mimeType.startsWith("image/")).length
  const files = all.length - images
  const part = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`
  const said = [
    images > 0 && part(images, "image", "images"),
    files > 0 && part(files, "file", "files"),
  ].filter(Boolean)
  return said.length === 0 ? "" : said.join(" and ")
}

function QueuedAttachments({
  attachments,
  removable,
  onRemove,
}: {
  attachments: NonNullable<QueuedMessage["attachments"]>
  removable: boolean
  onRemove: (id: string) => void
}) {
  const images = attachments.filter((ref) => ref.mimeType.startsWith("image/"))
  const files = attachments.filter((ref) => !ref.mimeType.startsWith("image/"))
  return (
    <div className="mb-2 flex flex-col gap-1">
      {images.length > 0 && (
        <ul className="flex flex-wrap gap-1">
          {images.map((ref) => (
            <QueuedImage key={ref.id} image={ref} removable={removable} onRemove={onRemove} />
          ))}
        </ul>
      )}
      {files.length > 0 && (
        <ul className="flex flex-wrap gap-1">
          {files.map((ref) => (
            <Badge key={ref.id} variant="secondary" render={<li />}>
              <PaperclipIcon />
              <span className="max-w-32 truncate">{ref.name}</span>
              <span className="shrink-0 text-muted-foreground">{formatBytes(ref.size)}</span>
              {removable && (
                <button
                  type="button"
                  aria-label={`Remove ${ref.name}`}
                  className="-me-0.5 rounded-full p-0.5 hover:text-foreground"
                  onClick={() => onRemove(ref.id)}
                >
                  <XIcon />
                </button>
              )}
            </Badge>
          ))}
        </ul>
      )}
    </div>
  )
}

/** One queued picture: its own bytes, fetched by id like the sent bubble's tile
    (`useAttachmentUrl`), because the queue row carries references and no bytes. */
function QueuedImage({
  image,
  removable,
  onRemove,
}: {
  image: NonNullable<QueuedMessage["attachments"]>[number]
  removable: boolean
  onRemove: (id: string) => void
}) {
  const src = useAttachmentUrl(image.id)
  return (
    <li
      title={`${image.name} · ${formatBytes(image.size)}`}
      className="group/queued-image relative size-14 shrink-0 overflow-hidden rounded-xl border bg-muted"
    >
      {src ? (
        <img src={src} alt={image.name} className="size-full object-cover" />
      ) : (
        <div className="flex size-full items-center justify-center text-muted-foreground">
          <ImageIcon className="size-4" />
        </div>
      )}
      {removable && (
        <button
          type="button"
          aria-label={`Remove ${image.name}`}
          className="absolute top-1 right-1 flex size-5 items-center justify-center rounded-full bg-background/90 text-foreground opacity-0 transition-opacity group-hover/queued-image:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100"
          onClick={() => onRemove(image.id)}
        >
          <XIcon className="size-3" />
        </button>
      )}
    </li>
  )
}
