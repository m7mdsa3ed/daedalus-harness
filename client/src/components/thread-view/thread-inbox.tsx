/* ── The thread's inbox, drawn ──
   What the agent posted while it worked, newest first, with a box to ask it
   something. A reply sits under what it answers, so a question and its answer
   are read together however far apart they were posted. */
import * as React from "react"

import { Prose } from "@/components/prose"
import { Button } from "@/components/ui/button"
import { Textarea } from "@/components/ui/textarea"
import { reportError } from "@/lib/errors"
import { useAskThread, type ThreadInboxEntry } from "@/lib/queries/thread-inbox"
import { shortAge } from "@/lib/time"
import { cn } from "@/lib/utils"

const LABEL: Record<ThreadInboxEntry["kind"], string> = {
  decision: "Decision",
  finding: "Finding",
  milestone: "Milestone",
  blocker: "Blocked",
  answer: "Answer",
  question: "You asked",
}

function Entry({ entry, replies }: { entry: ThreadInboxEntry; replies: ThreadInboxEntry[] }) {
  return (
    <li className="min-w-0 py-2">
      <div className="flex items-baseline justify-between gap-2 text-xs text-muted-foreground">
        <span className={cn("font-medium", entry.kind === "blocker" && "text-warning")}>{LABEL[entry.kind]}</span>
        <time dateTime={new Date(entry.createdAt).toISOString()} title={new Date(entry.createdAt).toLocaleString()} className="tabular-nums">
          {shortAge(entry.createdAt)}
        </time>
      </div>
      {entry.kind === "question" ? (
        <p className="text-sm break-words whitespace-pre-wrap">{entry.text}</p>
      ) : (
        <Prose text={entry.text} className="text-sm" />
      )}
      {entry.kind === "question" && replies.length === 0 && (
        <p className="mt-1 text-xs text-muted-foreground">Waiting for the agent's next step</p>
      )}
      {replies.length > 0 && (
        <ul className="mt-1 border-l pl-3">
          {replies.map((reply) => (
            <Entry key={reply.id} entry={reply} replies={[]} />
          ))}
        </ul>
      )}
    </li>
  )
}

/** Each entry that starts something, newest first, with every reply below it in
    the order it was said. A reply to a reply joins the same group; one whose
    parent is past the feed's limit stands alone. */
function grouped(items: ThreadInboxEntry[]): { entry: ThreadInboxEntry; replies: ThreadInboxEntry[] }[] {
  const byId = new Map(items.map((item) => [item.id, item]))
  const rootOf = (item: ThreadInboxEntry): ThreadInboxEntry => {
    let at = item
    for (let parent = at.replyTo ? byId.get(at.replyTo) : undefined; parent; parent = at.replyTo ? byId.get(at.replyTo) : undefined) at = parent
    return at
  }
  const groups = new Map<string, { entry: ThreadInboxEntry; replies: ThreadInboxEntry[] }>()
  for (const item of items) {
    const root = rootOf(item)
    const group = groups.get(root.id) ?? { entry: root, replies: [] }
    if (item !== root) group.replies.push(item)
    groups.set(root.id, group)
  }
  return [...groups.values()].reverse()
}

export function ThreadInboxBody({ sessionId, items, canAsk }: { sessionId: string; items: ThreadInboxEntry[]; canAsk: boolean }) {
  const [text, setText] = React.useState("")
  const ask = useAskThread(sessionId)
  const groups = React.useMemo(() => grouped(items), [items])
  const send = () => {
    const question = text.trim()
    if (!question || ask.isPending) return
    ask.mutate(question, {
      onSuccess: () => setText((now) => (now.trim() === question ? "" : now)),
      onError: (err) => reportError(err, "Couldn't ask the agent"),
    })
  }
  return (
    <div className="flex flex-col gap-2">
      {canAsk && (
        <form
          className="flex flex-col gap-1.5"
          onSubmit={(event) => {
            event.preventDefault()
            send()
          }}
        >
          <Textarea
            aria-label="Ask the agent"
            placeholder="Ask without stopping the work"
            value={text}
            maxLength={4000}
            className="min-h-9 px-2.5 py-1.5"
            onChange={(event) => setText(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return
              event.preventDefault()
              send()
            }}
          />
          <Button type="submit" size="xs" className="self-end" disabled={!text.trim() || ask.isPending}>
            {ask.isPending ? "Asking" : "Ask"}
          </Button>
        </form>
      )}
      {groups.length > 0 ? (
        <ul className="max-h-96 divide-y overflow-y-auto overscroll-contain">
          {groups.map((group) => (
            <Entry key={group.entry.id} {...group} />
          ))}
        </ul>
      ) : (
        <p className="text-xs text-muted-foreground">Nothing posted yet</p>
      )}
    </div>
  )
}
