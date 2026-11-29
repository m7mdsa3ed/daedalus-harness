/* -- Where you are, said once in the title bar --
   The panel in front, as a trail: a thread's project over its title, a page's
   section over its name (the same `usePageHeading` a page tab is named by, so
   the two cannot disagree). The panel in front is read the way the sidebar
   reads it -- the dock's published active chat, else the URL the dock writes
   for the focused panel -- and a routeless panel (a terminal, a preview) says
   nothing, because the URL still names whatever was in front before it and
   its tab already carries the name. */
import { GitBranch } from "lucide-react"
import { useLocation, useNavigate } from "react-router"

import { usePageHeading } from "@/components/routes"
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from "@/components/ui/breadcrumb"
import { Button } from "@/components/ui/button"
import { useAllProjects } from "@/lib/queries/catalog"
import { navigateTo, projectPath, routedThreadId, threadPath } from "@/lib/router"
import type { SessionMeta } from "@/lib/settings"
import { useSessionMeta } from "@/lib/store"
import { useActiveChat, useRouteless } from "@/lib/workspace/open-threads"

const FOCUS_RING = "rounded-sm outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"

export function ActiveCrumbs({ forkedFrom }: { forkedFrom: SessionMeta | undefined }) {
  const location = useLocation()
  const navigate = useNavigate()
  const activeChat = useActiveChat()
  const routeless = useRouteless()
  const headingFor = usePageHeading()
  const projects = useAllProjects()
  const chatId = activeChat ?? (routeless ? null : routedThreadId(location.pathname, location.search))
  const meta = useSessionMeta(chatId ?? "")

  const project = chatId ? projects.find((candidate) => candidate.id === meta?.projectId) : undefined
  const heading = chatId || routeless ? null : headingFor(location.pathname + location.search)
  const title = chatId ? meta?.title || "Untitled thread" : heading?.title
  if (!title) return null
  const crumb = chatId ? undefined : heading?.crumb
  // The shell resolves the branch for the routed thread; draw it only beside that thread.
  const branch = chatId && forkedFrom && meta?.forkedFromSessionId === forkedFrom.id ? forkedFrom : undefined

  return (
    <div className="flex min-w-0 items-center gap-2">
      <Breadcrumb aria-label="Panel in front" className="min-w-0">
        {/* Keyed on the place, so a change of panel fades the trail in rather
            than swapping its words under the reader. */}
        <BreadcrumbList
          key={chatId ?? location.pathname}
          className="flex-nowrap gap-1.5 duration-(--dur) animate-in fade-in-0 motion-reduce:animate-none sm:gap-1.5"
        >
          {project && (
            <>
              <BreadcrumbItem className="min-w-0 shrink-[2]">
                <BreadcrumbLink
                  render={<button type="button" onClick={() => void navigate(projectPath(project.id))} />}
                  title={`Open ${project.name}`}
                  className={`min-w-0 truncate ${FOCUS_RING}`}
                >
                  {project.name}
                </BreadcrumbLink>
              </BreadcrumbItem>
              <BreadcrumbSeparator />
            </>
          )}
          {crumb && (
            <>
              <BreadcrumbItem className="min-w-0 shrink-[2]">
                <span className="truncate">{crumb}</span>
              </BreadcrumbItem>
              <BreadcrumbSeparator />
            </>
          )}
          <BreadcrumbItem className="min-w-0">
            <BreadcrumbPage className="truncate font-medium" title={title}>
              {title}
            </BreadcrumbPage>
          </BreadcrumbItem>
        </BreadcrumbList>
      </Breadcrumb>
      {/* A branch says where it came from, once, beside the title that names
          it. Clicking goes to the parent thread as it is now. */}
      {branch && (
        <Button
          variant="outline"
          size="xs"
          title={`Open ${branch.title}`}
          className="hidden min-w-0 shrink-0 text-muted-foreground lg:inline-flex"
          onClick={() => navigateTo(threadPath(branch.id), { pick: true })}
        >
          <GitBranch />
          <span className="max-w-36 truncate">{branch.title}</span>
        </Button>
      )}
    </div>
  )
}
