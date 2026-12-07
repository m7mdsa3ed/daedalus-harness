import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { getProject } from "../projects.js";

/** How long a HEAD read may take before it is treated as no answer. The same
    order as `git.ts`'s own invocation timeout: this runs inside a sweep, and a
    repository on a stalled network mount must not hold the loop. */
const GIT_TIMEOUT_MS = 10_000;
const exec = promisify(execFile);

/**
 * This project's HEAD commit, or null when there is no answer.
 *
 * Not in `git.ts` because every read there goes through a module-private
 * `run`/`contextFor` pair that resolves a caller-supplied `repo` argument, and
 * this read has none to resolve: it is about the project's own directory.
 *
 * Null is an ordinary answer (a project that is not a repository, a repository
 * with no commits, a directory that has moved), and every caller treats it as
 * "cannot say nothing changed" rather than as a refusal.
 */
export async function projectHeadOid(projectId: string): Promise<string | null> {
  const project = await getProject(projectId);
  if (!project) return null;
  try {
    const { stdout } = await exec("git", ["--no-optional-locks", "rev-parse", "HEAD"], {
      cwd: project.cwd,
      timeout: GIT_TIMEOUT_MS,
      windowsHide: true,
    });
    return stdout.trim() || null;
  } catch {
    return null;
  }
}
