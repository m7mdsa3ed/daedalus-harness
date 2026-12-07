/* ── The git watcher: `git.head_moved` ──
 *
 * Raises `git.head_moved` (subject `project:<id>`) when a watched project's
 * own HEAD moves to a new commit: a commit, a pull, a checkout of another
 * commit. It used to be two watchers, the routine `git` trigger kind and the
 * signal events' own; this is the one left, and it raises an event rather than
 * firing anything: what to do about it (which branch, which paths) is the
 * receiving trigger's `when`, e.g. `event.branch == "main"`.
 *
 * Three rules:
 *
 * **Only projects that have a reason are watched.** A recursive `fs.watch` is
 * an inotify handle per directory. The set is every project a runnable signal's
 * active version has a `git.head_moved` trigger for, re-read every minute, so
 * an install with no such signal holds no handles (`workspace-watch.ts`
 * ref-counts the rest).
 *
 * **One window per burst, trailing edge, never reset.** A rebase or a pull
 * moves HEAD several times inside a second. The window opens on the first ref
 * write and closes `DEBOUNCE_MS` later whatever else arrives; resetting it per
 * event would let a continuous writer postpone it indefinitely.
 *
 * **A ref write is a hint; a new HEAD oid is the event.** `.git` is written for
 * many reasons that are not a commit (`git gc`, a `packed-refs` rewrite), so
 * HEAD is read when the window closes and only an oid different from the last
 * one is raised. Paths that changed in the window ride along as context.
 */
import { repositories, type GitRepo } from "../git.js";
import { watchProject, type WatchBatch } from "../workspace-watch.js";
import { projectHeadOid } from "./git-head.js";
import type { EngineEvent } from "./types.js";

const RECONCILE_MS = 60_000;
/** The burst window. Long enough to hold the writes of one `git commit`. */
const DEBOUNCE_MS = 1_500;
/** How long `git.repositories()` (a directory walk) is trusted for the branch name. */
const REPOS_TTL_MS = 60_000;
/** Paths carried in the payload; the event is context, not a changelog. */
const PAYLOAD_PATHS = 20;

/**
 * A `.git` write that may mean the project's branch moved. Deliberately narrow:
 * `ORIG_HEAD`, `FETCH_HEAD`, `index`, `logs/` and `refs/remotes/` are written by
 * reads and fetches that change no history in this tree.
 */
const REF_WRITE = /(?:^|\/)\.git\/(HEAD|packed-refs|refs\/heads\/.+?)(?<!\.lock)$/;
/** Anything inside a repository's private directory. Never a "path changed". */
const INSIDE_GIT = /(?:^|\/)\.git(?:\/|$)/;

/** What one window has collected for one project. */
interface Window {
  timer: ReturnType<typeof setTimeout>;
  paths: Set<string>;
  /** The watcher stopped enumerating (`WatchBatch.overflow`). */
  unknownPaths: boolean;
}

export interface GitWatchDeps {
  /** The projects that want the event now (re-asked every reconcile). */
  wanted(): Promise<Set<string>>;
  /** Raise one event into the engine. */
  raise(event: EngineEvent): void;
}

export class GitWatch {
  private readonly deps: GitWatchDeps;
  /** Unsubscribe per watched project. The key set IS the watched set. */
  private watching = new Map<string, () => void>();
  private heads = new Map<string, string | null>();
  private windows = new Map<string, Window>();
  private repos = new Map<string, { at: number; list: GitRepo[] }>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private stopped = false;

  constructor(deps: GitWatchDeps) {
    this.deps = deps;
  }

  /** Begin watching. Idempotent. Resolves once the first reconcile subscribed. */
  start(): Promise<void> {
    if (this.timer) return Promise.resolve();
    this.stopped = false;
    const first = this.reconcile();
    this.timer = setInterval(() => void this.reconcile(), RECONCILE_MS);
    this.timer.unref();
    return first;
  }

  /** Release every watcher and window. Before `stopWatching()` at shutdown, so nothing resubscribes behind it. */
  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const window of this.windows.values()) clearTimeout(window.timer);
    this.windows.clear();
    for (const off of this.watching.values()) off();
    this.watching.clear();
    this.heads.clear();
    this.repos.clear();
  }

  /** Watched project ids. For tests and for reasoning about the handle count. */
  watchedProjects(): string[] {
    return [...this.watching.keys()];
  }

  /** Bring the watched set in line with what the signals want. */
  async reconcile(): Promise<void> {
    if (this.stopped) return;
    let wanted: Set<string>;
    try {
      wanted = await this.deps.wanted();
    } catch (err) {
      console.error("[signals] git watch reconcile failed", describe(err));
      return;
    }
    for (const [projectId, off] of [...this.watching]) {
      if (wanted.has(projectId)) continue;
      off();
      this.forget(projectId);
    }
    for (const projectId of wanted) {
      if (this.watching.has(projectId) || this.stopped) continue;
      try {
        this.heads.set(projectId, await projectHeadOid(projectId));
        const off = await watchProject(
          projectId,
          (batch) => this.onBatch(batch),
          /* Torn down under us (an fs.watch error, the project gone). The next
             reconcile picks it back up if it is still wanted; retrying here
             against a watcher that just failed is a hot loop. */
          () => this.forget(projectId),
        );
        this.watching.set(projectId, off);
      } catch (err) {
        console.warn(`[signals] cannot watch project ${projectId}: ${describe(err)}`);
      }
    }
  }

  private forget(projectId: string): void {
    this.watching.delete(projectId);
    this.heads.delete(projectId);
    this.repos.delete(projectId);
    const window = this.windows.get(projectId);
    if (window) clearTimeout(window.timer);
    this.windows.delete(projectId);
  }

  /** A batch opens (or feeds) the project's window when a ref was written; worktree paths only ride along. */
  private onBatch(batch: WatchBatch): void {
    if (this.stopped) return;
    let refWritten = batch.overflow;
    const paths: string[] = [];
    for (const event of batch.events) {
      if (REF_WRITE.test(event.path)) refWritten = true;
      else if (!INSIDE_GIT.test(event.path)) paths.push(event.path);
    }
    let window = this.windows.get(batch.projectId);
    if (!window) {
      if (!refWritten) return;
      const projectId = batch.projectId;
      window = { timer: setTimeout(() => void this.close(projectId).catch((err) => console.error("[signals] git head read failed", describe(err))), DEBOUNCE_MS), paths: new Set(), unknownPaths: false };
      window.timer.unref();
      this.windows.set(projectId, window);
    }
    for (const path of paths) window.paths.add(path);
    window.unknownPaths ||= batch.overflow;
  }

  /** The window closed: raise `git.head_moved` when HEAD is on a new commit. */
  private async close(projectId: string): Promise<void> {
    const window = this.windows.get(projectId);
    this.windows.delete(projectId);
    if (!window || this.stopped) return;
    const head = await projectHeadOid(projectId);
    const previous = this.heads.get(projectId) ?? null;
    if (!head || head === previous) return;
    this.heads.set(projectId, head);
    const branch = (await this.repositories(projectId).catch(() => [])).find((r) => r.path === "")?.branch ?? null;
    const paths = [...window.paths].slice(0, PAYLOAD_PATHS);
    this.deps.raise({
      name: "git.head_moved",
      subject: { type: "project", id: projectId },
      payload: { projectId, repo: "", branch, head, previous, paths, pathsTruncated: window.unknownPaths || window.paths.size > PAYLOAD_PATHS, at: new Date().toISOString() },
    });
  }

  /** `git.repositories()`, cached (see `REPOS_TTL_MS`). */
  private async repositories(projectId: string): Promise<GitRepo[]> {
    const hit = this.repos.get(projectId);
    if (hit && Date.now() - hit.at < REPOS_TTL_MS) return hit.list;
    const list = await repositories(projectId);
    this.repos.set(projectId, { at: Date.now(), list });
    return list;
  }
}

const describe = (error: unknown): string => (error instanceof Error ? error.message : String(error));
