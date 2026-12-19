/* ── Workspace filesystem client ──
   One typed wrapper per route in `server/src/workspace-fs.ts`. Nothing here
   invents a path: what the server returns is project-relative and is handed
   straight back, so the client never learns an absolute server path and cannot
   accidentally start sending one.

   Failures throw `ApiError` like every other call in the app, which is what
   `lib/errors` already knows how to describe. The status worth naming is 409
   (the file changed under an editor) — callers branch on it rather than on
   message text. */
import { api, ApiError } from "@/lib/settings"
import { serverForProject } from "@/lib/server-map"

export interface WorkspaceEntry {
  name: string
  /** Project-relative, POSIX-separated. "" is the project root. */
  path: string
  type: "dir" | "file"
  size?: number
  link?: boolean
  ignored?: boolean
  hidden?: boolean
}

export interface WorkspaceStat {
  path: string
  type: "dir" | "file"
  size: number
  /** Opaque; hand it back on write to detect a change made behind your back. */
  version: string
  binary: boolean
  tooLarge: boolean
}

export interface WorkspaceFile extends WorkspaceStat {
  /** Absent when `binary` or `tooLarge` — there is nothing safe to show. */
  content?: string
}

/** True when a write was refused because the file moved on underneath it. */
export const isConflict = (err: unknown): boolean =>
  err instanceof ApiError && err.status === 409

function server(projectId: string) {
  // The project's own server — every route here is about one project.
  const settings = serverForProject(projectId)
  if (!settings) throw new ApiError({ status: 0, path: "/api", serverMessage: "not connected" })
  return settings
}

const q = (params: Record<string, string | undefined>) => {
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) if (value !== undefined) search.set(key, value)
  const text = search.toString()
  return text ? `?${text}` : ""
}

export interface WorkspaceSearch {
  entries: WorkspaceEntry[]
  /** More matched than were sent, or the walk hit its budget. */
  truncated: boolean
}

/** Fuzzy path search across the whole project — what the composer's `@` menu
    reads. An empty query answers with the project root's own listing. */
export function searchFiles(
  projectId: string,
  query: string,
  options: { limit?: number; signal?: AbortSignal } = {}
): Promise<WorkspaceSearch> {
  return api<WorkspaceSearch>(
    server(projectId),
    `/api/projects/${encodeURIComponent(projectId)}/files/search${q({
      q: query,
      limit: options.limit ? String(options.limit) : undefined,
    })}`,
    { signal: options.signal }
  )
}

/** One line a content search matched. */
export interface WorkspaceContentMatch {
  path: string
  /** 1-based. */
  line: number
  text: string
}

export interface WorkspaceContentSearch {
  matches: WorkspaceContentMatch[]
  truncated: boolean
}

/** Lines containing a term, across the project. A different question from
    `searchFiles` — "where is it written" rather than "where is it called" —
    so it is a different route and reads bytes. */
export function grepFiles(
  projectId: string,
  query: string,
  options: { limit?: number; signal?: AbortSignal } = {}
): Promise<WorkspaceContentSearch> {
  return api<WorkspaceContentSearch>(
    server(projectId),
    `/api/projects/${encodeURIComponent(projectId)}/files/grep${q({
      q: query,
      limit: options.limit ? String(options.limit) : undefined,
    })}`,
    { signal: options.signal }
  )
}

/** True when a path is absolute, `~/`, or a Windows drive path — i.e. one the
    project's routes cannot take, because they resolve nothing but relative.
    The read-only `file-outside*` routes take those instead. */
export const isOutsidePath = (path: string): boolean => !isProjectRelative(path)

export function readFile(
  projectId: string,
  path: string,
  signal?: AbortSignal
): Promise<WorkspaceFile> {
  const base = `/api/projects/${encodeURIComponent(projectId)}`
  return api<WorkspaceFile>(
    server(projectId),
    isOutsidePath(path) ? `${base}/file-outside${q({ path })}` : `${base}/file${q({ path })}`,
    { signal }
  )
}

export function writeFile(
  projectId: string,
  path: string,
  content: string,
  options: { expectedVersion?: string; force?: boolean } = {}
): Promise<WorkspaceStat> {
  return api<WorkspaceStat>(
    server(projectId),
    `/api/projects/${encodeURIComponent(projectId)}/file${q({ path })}`,
    { method: "PUT", body: JSON.stringify({ content, ...options }) }
  )
}

/**
 * A file's raw bytes as an object URL, for the editor's image preview.
 *
 * Not an `<img src>` pointing at the route: an image element cannot carry an
 * Authorization header, and the alternative is the bearer token in a URL that
 * ends up in history and in any proxy's logs — the same reason the watch
 * stream is `fetch` and not `EventSource`. So the bytes are fetched with the
 * header and handed to the DOM as a blob. The caller owns the URL and must
 * revoke it; an object URL lives until the document is discarded.
 */
export async function readFileObjectUrl(
  projectId: string,
  path: string,
  signal?: AbortSignal
): Promise<string> {
  const settings = server(projectId)
  const route = isOutsidePath(path) ? "file-outside-raw" : "file-raw"
  const response = await fetch(
    new URL(
      `/api/projects/${encodeURIComponent(projectId)}/${route}${q({ path })}`,
      settings.url
    ),
    { headers: { authorization: `Bearer ${settings.token}` }, signal }
  )
  if (!response.ok) {
    const body = await response.text().catch(() => "")
    let message = body.trim() || undefined
    try {
      const parsed = JSON.parse(body) as { error?: unknown }
      if (typeof parsed.error === "string") message = parsed.error
    } catch {
      /* not JSON — the raw text is the message */
    }
    throw new ApiError({ status: response.status, path, serverMessage: message })
  }
  return URL.createObjectURL(await response.blob())
}

/* ── Path helpers ──────────────────────────────────────────────────────────── */

/** True for a path that belongs to the project. A search query may name a
    `~/`, absolute or Windows path — the composer's `@` menu completes those, but
    a project-scoped surface (the IDE's file finder) cannot open them, so it
    filters them out rather than offering a row that errors on click. */
export const isProjectRelative = (path: string): boolean =>
  !path.startsWith("/") && !path.startsWith("~") && !/^[a-zA-Z]:[\\/]/.test(path)

export const basename = (path: string): string => path.split("/").pop() ?? path

/** The directory a path is in; `""` for something at the project root. */
export const dirname = (path: string): string => {
  const cut = path.lastIndexOf("/")
  return cut < 0 ? "" : path.slice(0, cut)
}

export const joinPath = (dir: string, name: string): string => (dir ? `${dir}/${name}` : name)

/* ── The IDE's file system ──
   The rest of this file is what the file explorer (`components/workspace/
   file-explorer.tsx`) needs and the transcript's file chips never did: a stat,
   a listing, bytes, and the three directory writes. Same routes, same rules —
   project-relative paths in, project-relative paths out. */

export interface WorkspaceListing {
  path: string
  entries: WorkspaceEntry[]
  truncated: boolean
}

export function statFile(projectId: string, path: string, signal?: AbortSignal): Promise<WorkspaceStat> {
  const base = `/api/projects/${encodeURIComponent(projectId)}`
  return api<WorkspaceStat>(
    server(projectId),
    isOutsidePath(path) ? `${base}/file-outside-stat${q({ path })}` : `${base}/file-stat${q({ path })}`,
    { signal }
  )
}

export interface ListOptions {
  /** Dotfiles. Off by default, and the explorer's own toggle. */
  hidden?: boolean
  /** Everything `.gitignore` covers — `node_modules`, build output. */
  ignored?: boolean
  signal?: AbortSignal
}

/** One directory's entries. What is hidden is the *caller's* choice and is
    always stated, so the explorer's eye toggle is the only exclude list there
    is — a second, silent one in here is how `.env` becomes unopenable. */
export function listTree(
  projectId: string,
  path: string,
  options: ListOptions = {}
): Promise<WorkspaceListing> {
  return api<WorkspaceListing>(
    server(projectId),
    `/api/projects/${encodeURIComponent(projectId)}/tree${q({
      path,
      hidden: options.hidden ? "1" : undefined,
      ignored: options.ignored ? "1" : undefined,
    })}`,
    { signal: options.signal }
  )
}

/** The raw bytes — what a binary or an oversized file has instead of `content`. */
export async function readFileBytes(
  projectId: string,
  path: string,
  signal?: AbortSignal
): Promise<Uint8Array> {
  const settings = server(projectId)
  const route = isOutsidePath(path) ? "file-outside-raw" : "file-raw"
  const response = await fetch(
    new URL(`/api/projects/${encodeURIComponent(projectId)}/${route}${q({ path })}`, settings.url),
    { headers: { authorization: `Bearer ${settings.token}` }, signal }
  )
  if (!response.ok) {
    const body = await response.text().catch(() => "")
    let message = body.trim() || undefined
    try {
      const parsed = JSON.parse(body) as { error?: unknown }
      if (typeof parsed.error === "string") message = parsed.error
    } catch {
      /* not JSON — the raw text is the message */
    }
    throw new ApiError({ status: response.status, path, serverMessage: message })
  }
  return new Uint8Array(await response.arrayBuffer())
}

export function createEntry(projectId: string, path: string, type: "dir" | "file"): Promise<WorkspaceEntry> {
  return api<WorkspaceEntry>(server(projectId), `/api/projects/${encodeURIComponent(projectId)}/files`, {
    method: "POST",
    body: JSON.stringify({ path, type }),
  })
}

export function renameEntry(projectId: string, from: string, to: string): Promise<WorkspaceEntry> {
  return api<WorkspaceEntry>(server(projectId), `/api/projects/${encodeURIComponent(projectId)}/files`, {
    method: "PATCH",
    body: JSON.stringify({ from, to }),
  })
}

export function deleteEntry(projectId: string, path: string): Promise<{ path: string }> {
  return api<{ path: string }>(server(projectId), `/api/projects/${encodeURIComponent(projectId)}/files`, {
    method: "DELETE",
    body: JSON.stringify({ path }),
  })
}
