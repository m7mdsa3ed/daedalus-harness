/* ── Which branch the work lands on ──
 *
 * A reading in the composer footer's cluster: the branch is a fact about where
 * this thread's work is going, glanced at constantly. It is a glance and no
 * more — committing, pushing and switching are the Source Control panel's, one
 * click away at the popover's foot, so the composer holds no second copy of
 * them.
 *
 * A project is a directory, not a repository (`server/src/git.ts`), so the
 * popover lists every checkout `git/repos` answers, each with its uncommitted
 * line counts and a mark when it is a linked worktree. The row this thread
 * works in (its own worktree, else the project's checkout) is highlighted, and
 * the trigger names it.
 */
import { useState } from "react"
import { FolderGit2Icon, GitBranchIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Panel, PanelTrigger } from "@/components/ui/panel"
import {
  OpenInInspector,
  READING_MARK,
  READING_TRIGGER,
  ReadingFace,
  ReadingPopoverContent,
} from "@/components/composer/indicator"
import { DiffCount } from "@/components/composer/changes-indicator"
import { useProjectRepos } from "@/lib/queries/surfaces"
import type { SessionMeta } from "@/lib/settings"
import { cn } from "@/lib/utils"

export function RepoIndicator({ meta }: { meta: SessionMeta }) {
  const [open, setOpen] = useState(false)
  const { data, refetch } = useProjectRepos(meta.projectId)
  const repos = data ?? []
  if (repos.length === 0) return null

  /* A thread isolated in a worktree works there; every other thread works in
     the project's own checkout, which is the `""` row when there is one. */
  const ownPath = meta.worktree?.path ?? ""
  const own = repos.find((r) => r.path === ownPath) ?? (meta.worktree ? null : repos[0])
  const label = own ? (own.branch ?? "detached") : (meta.worktree?.branch ?? "detached")

  return (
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
            data-reading="changes"
            className={cn(READING_TRIGGER, "text-muted-foreground hover:text-foreground")}
            title={repos.length > 1 ? `${repos.length} repositories` : `On ${label}`}
            aria-label={`Branch — ${label}`}
          >
            {/* A name has no bubble form: a branch abbreviated to a digit says
                nothing, so a narrow panel draws the bare mark. */}
            <ReadingFace icon={<GitBranchIcon className={READING_MARK} />} label={label} />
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
                  current && "bg-primary/10 text-foreground ring-1 ring-primary/30"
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
      </ReadingPopoverContent>
    </Panel>
  )
}
