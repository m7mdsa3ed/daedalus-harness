/* ── Previewing a file the thread names ──
   A mention (`@src/app.ts`) or a `resource_link` the agent sent names a path
   the way the *server* resolved it (`server/src/mentions.ts`): relative to the
   thread's cwd, absolute, or `~/`. The Preview panel reads files through the
   project's own routes: project-relative for everything inside the project,
   and the read-only `file-outside*` routes for a file the agent named outside
   it. This is the one place a named path becomes one — or becomes nothing
   where no thread is in reach, or where the server lacks `previewOutside` and
   an outside path could only fail. */
import * as React from "react"

import { HOME_PROJECT_ID } from "@/lib/workspace/panels"

export interface FileScope {
  projectId: string
  /** The project's absolute cwd, to strip from an absolute path. */
  root?: string
  /** An isolated thread's worktree, project-relative — where its relative paths start. */
  worktree?: string
  /** Whether the server offers the read-only outside read (`previewOutside`).
      False on an older server, where an outside path stays plain text because
      the open could only fail. */
  allowOutside?: boolean
}

/** POSIX `normalize` for a relative path; null when it climbs past the root. */
function clean(path: string): string | null {
  const out: string[] = []
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue
    if (part === "..") {
      if (!out.length) return null
      out.pop()
    } else out.push(part)
  }
  return out.join("/")
}

/** A relative path resolved lexically against an absolute directory: what a
    path that climbs out with `..` actually names. `/` is the root. */
function resolveLexical(base: string, relative: string): string {
  const parts = base.split("/").filter(Boolean)
  for (const part of relative.split("/")) {
    if (part === "" || part === ".") continue
    if (part === "..") parts.pop()
    else parts.push(part)
  }
  return `/${parts.join("/")}`
}

/**
 * The path a named path opens as in the Preview panel, or null when there is
 * nothing to open. Inside the project it is project-relative; outside it is
 * the absolute path the read-only outside routes take.
 */
export function projectPath(raw: string, scope: FileScope): string | null {
  const path = raw.replace(/^file:\/\//, "")
  const decoded = raw.startsWith("file://") ? decodeURIComponent(path) : path
  if (decoded === "~" || decoded.startsWith("~/")) {
    // $HOME is the home project's root and no other's: on the home project a
    // `~/` path is project-relative; on any other it is the absolute outside
    // path `~` names, which only the outside routes can read.
    if (scope.projectId === HOME_PROJECT_ID) {
      const inside = decoded === "~" ? "" : clean(decoded.slice(2))
      if (inside) return inside
    }
    return scope.allowOutside && decoded.startsWith("~/") ? decoded : null
  }
  if (decoded.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(decoded)) {
    const root = scope.root?.replace(/\/+$/, "")
    if (root && decoded.startsWith(root + "/")) return clean(decoded.slice(root.length + 1)) || null
    return scope.allowOutside ? decoded : null
  }
  const rel = scope.worktree ? `${scope.worktree}/${decoded}` : decoded
  const inside = clean(rel)
  if (inside !== null) return inside
  // A relative path that climbs out of the project names an absolute file once
  // resolved against its root.
  if (!scope.allowOutside || !scope.root) return null
  return resolveLexical(scope.root.replace(/^file:\/\//, ""), rel)
}

/** Opens a project-relative path in the Preview panel; null where no thread is in reach. */
export interface FilePreviewValue {
  scope: FileScope
  open: (path: string) => void
}

export const FilePreviewContext = React.createContext<FilePreviewValue | null>(null)

/** How a file is drawn, by its extension. */
export type PreviewKind = "image" | "video" | "pdf" | "html" | "markdown" | "office" | "csv" | "text"

const KINDS: Record<string, PreviewKind> = {
  png: "image", jpg: "image", jpeg: "image", gif: "image", webp: "image",
  avif: "image", bmp: "image", ico: "image", svg: "image",
  mp4: "video", m4v: "video", mov: "video", webm: "video", ogv: "video",
  pdf: "pdf",
  html: "html", htm: "html",
  csv: "csv", tsv: "csv",
  docx: "office", xlsx: "office", pptx: "office",
  md: "markdown", markdown: "markdown", mdx: "markdown",
}

export function previewKind(path: string): PreviewKind {
  const ext = path.slice(path.lastIndexOf(".") + 1).toLowerCase()
  return KINDS[ext] ?? "text"
}
