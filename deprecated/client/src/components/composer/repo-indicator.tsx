/* ── Which branch the work lands on ──
 *
 * It stands **beside the project**, as the second segment of the path ("place
 * → checkout"), because that is what it is: the directory and the branch are
 * the two halves of where the work lands, and the composer reads left to right
 * as one location. Two call sites draw it there — the scope row
 * (`DraftScopeRow`, where the project is a picker) and the card layout's
 * project read-out (`composer.tsx`). Its words are kept at every width because
 * a branch is a name, and a name has no bubble form. It brings its own
 * separator (`sep`), so a project with no repository leaves no dangling
 * chevron.
 *
 * It is a glance and no more — committing, pushing and switching are the
 * Source Control panel's, one click away at the popover's foot, so the composer
 * holds no second copy of them.
 *
 * A project is a directory, not a repository (`server/src/git.ts`), so the
 * popover lists every checkout `git/repos` answers, each with its uncommitted
 * line counts and a mark when it is a linked worktree. The row this thread
 * works in (its own worktree, else the project's checkout) is highlighted, and
 * the trigger names it.
 */
import * as React from "react"
import { useState } from "react"
import { FolderGit2Icon, GitBranchIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Panel, PanelTrigger } from "@/components/ui/panel"
import {
  OpenInInspector,
  READING_MARK,
  READING_TRIGGER,
  READING_TRIGGER_ALWAYS,
  ReadingFace,
  ReadingPopoverContent,
} from "@/components/composer/indicator"
import { DiffCount } from "@/components/composer/changes-indicator"
import { useProjectRepos } from "@/lib/queries/surfaces"
import type { SessionMeta } from "@/lib/settings"
import { cn } from "@/lib/utils"

type Repos = NonNullable<ReturnType<typeof useProjectRepos>["data"]>

/** The checkouts a project has, the thread's own highlighted — the branch
    popover's body and the Details panel's Changes section. */
export function RepoRows({
  repos,
  own,
  quiet = false,
}: {
  repos: Repos
  own: Repos[number] | null | undefined
  /** No frame round the thread's own checkout — in a column that is only that. */
  quiet?: boolean
}) {
  return (
    <ul className="flex flex-col gap-1 text-xs">
      {repos.map((repo) => {
        const current = repo === own
        const changes = repo.changes
        const dirty = !!changes && changes.files > 0
        return (
          <li
            key={repo.path}
            aria-current={current ? "true" : undefined}
            title={`${repo.path || "Project"}${repo.worktree ? " (worktree)" : ""}${
              dirty ? ` — ${changes.files} file${changes.files === 1 ? "" : "s"} changed` : ""
            }${current ? " — this thread" : ""}`}
            className={cn(
              "-mx-1.5 flex min-w-0 items-center gap-2 rounded-sm px-1.5 py-0.5",
              current && !(quiet && repos.length === 1) && "bg-primary/10 text-foreground ring-1 ring-primary/30"
            )}
          >
            {repo.worktree ? (
              <FolderGit2Icon
                aria-label="Worktree"
                className={cn("size-3.5 shrink-0", current ? "text-primary" : "text-muted-foreground")}
              />
            ) : (
              <GitBranchIcon
                aria-hidden
                className={cn("size-3.5 shrink-0", current ? "text-primary" : "text-muted-foreground")}
              />
            )}
            <span className={cn("min-w-0 truncate font-mono", current && "font-semibold")}>
              {repo.branch ?? "detached"}
            </span>
            <span className="ml-auto flex shrink-0 items-center gap-2">
              {dirty && <DiffCount added={changes.additions} removed={changes.deletions} />}
              {repos.length > 1 && (
                <span className="max-w-28 truncate text-muted-foreground">{repo.name}</span>
              )}
            </span>
          </li>
        )
      })}
    </ul>
  )
}

/** Which checkout a thread works in: its own worktree, else the project's. */
export function ownRepoOf(repos: Repos, meta: SessionMeta) {
  const ownPath = meta.worktree?.path ?? ""
  return repos.find((r) => r.path === ownPath) ?? (meta.worktree ? null : repos[0])
}

export function RepoIndicator({ meta, sep }: { meta: SessionMeta; sep?: React.ReactNode }) {
  const [open, setOpen] = useState(false)
  const { data, refetch } = useProjectRepos(meta.projectId)
  const repos = data ?? []
  if (repos.length === 0) return null

  /* A thread isolated in a worktree works there; every other thread works in
     the project's own checkout, which is the `""` row when there is one. */
  const own = ownRepoOf(repos, meta)
  const label = own ? (own.branch ?? "detached") : (meta.worktree?.branch ?? "detached")

  return (
    <>
      {sep}
      <Panel
        open={open}
        onOpenChange={(next) => {
          setOpen(next)
          // Line counts move every turn; the cached list is a checkout behind.
          if (next) void refetch()
        }}
      >
        <PanelTrigger
          render={
            <Button
              variant="ghost"
              size="icon-xs"
              /* The same h-6 control as the project beside it, its words kept
                 at every width: a branch is a name, and a name has no bubble
                 form. */
              className={cn(
                READING_TRIGGER,
                READING_TRIGGER_ALWAYS,
                "flex h-6 items-center text-muted-foreground hover:text-foreground"
              )}
              title={repos.length > 1 ? `${repos.length} repositories` : `On ${label}`}
              aria-label={`Branch — ${label}`}
            >
              <ReadingFace
                always
                icon={<GitBranchIcon className={cn(READING_MARK, "text-step-tool")} />}
                label={label}
                labelClass="max-w-40"
              />
            </Button>
          }
        />
        <ReadingPopoverContent
          heading={repos.length > 1 ? "Branches" : "Branch"}
          meta={repos.length > 1 ? repos.length : undefined}
          action={
            <OpenInInspector tab="changes" label="Open Source Control" onOpen={() => setOpen(false)} />
          }
        >
          <RepoRows repos={repos} own={own} />
        </ReadingPopoverContent>
      </Panel>
    </>
  )
}
