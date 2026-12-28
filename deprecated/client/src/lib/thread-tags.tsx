/* ── Thread tags, drawn ──
   The vocabulary a thread is flagged with (server `thread-tags.ts`): builtins
   the server ships — `deleted`/`hidden`/`closed` derived from the row's
   timestamps, `done`, `signal`, `github`, `bugsnag` — beside the person's
   own. Every tag carries a title, a description and an icon name; this
   module is the one place an icon name becomes a glyph, so a tag stays data
   on every surface (row chip, menu, picker, Settings).

   The hook reads the vocabulary whole (`GET /api/thread-tags`), gated on the
   `threadTags` feature: a server without it answers no vocabulary, and the
   derived three still read off `deletedAt`/`hiddenAt`/`closedAt` through
   `effectiveTagIds` below, so filtering never depends on the fetch landing. */
import * as React from "react"
import {
  Archive,
  Bug,
  CheckCircle2,
  EyeOff,
  GitPullRequest,
  Tag,
  Trash2,
  Zap,
  type LucideIcon,
} from "lucide-react"
import { useApiQuery } from "@/lib/queries/helpers"
import { threadTagsKey } from "@/lib/queries/keys"
import { useServer } from "@/lib/server-context"
import { useFeature } from "@/lib/queries/surfaces"
import type { SessionMeta, ThreadTag } from "@/lib/settings"
import { cn } from "@/lib/utils"

/** The icon a tag name draws. Unknown names fall back to the generic tag —
    a custom tag whose icon the client has never seen still draws. */
export const TAG_ICONS: Record<string, LucideIcon> = {
  trash: Trash2,
  "eye-off": EyeOff,
  archive: Archive,
  check: CheckCircle2,
  zap: Zap,
  /* Lucide has no brand glyphs; a pull request is what a GitHub thread most
     often is, and it reads as source-control at a glance. */
  github: GitPullRequest,
  bug: Bug,
  tag: Tag,
}

export const tagIcon = (name: string | undefined): LucideIcon => TAG_ICONS[name ?? "tag"] ?? Tag

/** The builtins' words when the vocabulary has not loaded (or the server
    predates it): the same titles the server seeds, so a chip never flashes
    a raw id. `deleted`/`hidden`/`closed` are derived regardless. */
const FALLBACK_TAGS: Record<string, ThreadTag> = {
  deleted: { id: "deleted", title: "Deleted", description: "", icon: "trash", builtin: true },
  hidden: { id: "hidden", title: "Hidden", description: "", icon: "eye-off", builtin: true },
  closed: { id: "closed", title: "Closed", description: "", icon: "archive", builtin: true },
  done: { id: "done", title: "Done", description: "", icon: "check", builtin: true },
  signal: { id: "signal", title: "Signal", description: "", icon: "zap", builtin: true },
  github: { id: "github", title: "GitHub", description: "", icon: "github", builtin: true },
  bugsnag: { id: "bugsnag", title: "Bugsnag", description: "", icon: "bug", builtin: true },
}

/** The whole vocabulary, seeded-builtins-first, or `[]` under a server
    without the feature (the caller then reads the derived three only). */
export function useThreadTags(): ThreadTag[] {
  const settings = useServer()
  const enabled = useFeature("threadTags")
  const { data } = useApiQuery<ThreadTag[]>(threadTagsKey(settings), "/api/thread-tags", {
    staleTime: 60_000,
    enabled,
  })
  return React.useMemo(() => (Array.isArray(data) ? data : []), [data])
}

/** A tag by id from a vocabulary, with the seeded fallback for a builtin the
    list has not answered yet. A custom id no row answers for is `undefined`
    — dangling assignments draw nothing, the server's bargain. */
export function tagById(tags: readonly ThreadTag[], id: string): ThreadTag | undefined {
  return tags.find((t) => t.id === id) ?? FALLBACK_TAGS[id]
}

/** The tags a thread carries, resolved — derived builtins included even
    under a server that predates stored tags, so `deleted` is readable off
    `deletedAt` alone. */
export function effectiveTags(session: SessionMeta, tags: readonly ThreadTag[]): ThreadTag[] {
  const ids = new Set(session.tagIds ?? [])
  if (session.deletedAt) ids.add("deleted")
  if (session.hiddenAt) ids.add("hidden")
  if (session.closedAt) ids.add("closed")
  return [...ids].flatMap((id) => {
    const tag = tagById(tags, id)
    return tag ? [tag] : []
  })
}

/** Whether a thread carries a tag — the server's `hasTag`, for a client that
    only needs the fact (a filter, a menu's check). */
export function hasTag(session: SessionMeta, id: string): boolean {
  if ((session.tagIds ?? []).includes(id)) return true
  if (id === "deleted") return !!session.deletedAt
  if (id === "hidden") return !!session.hiddenAt
  if (id === "closed") return !!session.closedAt
  return false
}

/** One tag, drawn: its icon and title, the description as the tooltip. The
    row chip and the header share it so a tag reads the same everywhere.
    `compact` draws the icon alone, for a row with no room for the word: the
    title is then the tooltip and what a screen reader hears. */
export function TagChip({ tag, compact, className }: { tag: ThreadTag; compact?: boolean; className?: string }) {
  const Icon = tagIcon(tag.icon)
  return (
    <span
      title={compact ? tag.title : tag.description || tag.title}
      className={cn(
        "inline-flex shrink-0 items-center gap-1 rounded-full bg-muted py-0.5 text-[11px] font-medium text-muted-foreground",
        compact ? "px-1" : "px-1.5",
        className
      )}
    >
      <Icon aria-hidden className={cn("size-3 shrink-0", compact && "my-0.5")} />
      <span className={compact ? "sr-only" : "min-w-0 truncate"}>{tag.title}</span>
    </span>
  )
}
