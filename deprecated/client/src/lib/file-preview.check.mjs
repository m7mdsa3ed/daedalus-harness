/* The runnable check behind a transcript file link's target: what path a named
   path opens as in the Preview panel (`projectPath`). Inside the project it is
   project-relative (what the project's file routes take), outside it is the
   absolute path the read-only `file-outside*` routes take — and an outside path
   only opens where the server offers `previewOutside`, since an older server
   could only fail.

     pnpm exec tsx --tsconfig tsconfig.app.json src/lib/file-preview.check.mjs   (from deprecated/client/)
*/
import assert from "node:assert"

import { projectPath } from "./file-preview.ts"

const scope = { projectId: "p1", root: "/work/app", worktree: undefined, allowOutside: true }

// Inside the project: project-relative, as the project's routes expect.
assert.equal(projectPath("src/index.ts", scope), "src/index.ts")
assert.equal(projectPath("/work/app/src/index.ts", scope), "src/index.ts")
assert.equal(projectPath("file:///work/app/src/index.ts", scope), "src/index.ts")
assert.equal(projectPath("src/../README.md", scope), "README.md")

// A path outside the project: absolute, the read-only outside routes' input.
assert.equal(projectPath("/etc/hosts", scope), "/etc/hosts")
assert.equal(projectPath("file:///etc/hosts", scope), "/etc/hosts")
assert.equal(projectPath("~/notes.md", scope), "~/notes.md")
// A relative path that climbs out names an absolute file resolved against the root.
assert.equal(projectPath("../sibling/x.ts", scope), "/work/sibling/x.ts")
assert.equal(projectPath("src/../../sibling/x.ts", scope), "/work/sibling/x.ts")

// No worktree: a relative path is against the project root.
assert.equal(projectPath("src/index.ts", scope).includes("worktree"), false)

// An isolated thread's relative path starts at its worktree.
const isolated = { ...scope, worktree: ".daedalus/worktrees/t1" }
assert.equal(projectPath("src/index.ts", isolated), ".daedalus/worktrees/t1/src/index.ts")
assert.equal(projectPath("/work/app/src/index.ts", isolated), "src/index.ts")
// An absolute path under the worktree stays inside the project.
assert.equal(projectPath("/work/app/.daedalus/worktrees/t1/src/index.ts", isolated), ".daedalus/worktrees/t1/src/index.ts")

// A server without the outside read (an older one): an outside path stays plain
// text rather than becoming a link that can only fail — and inside still works.
const old = { ...scope, allowOutside: false }
assert.equal(projectPath("/etc/hosts", old), null)
assert.equal(projectPath("~/notes.md", old), null)
assert.equal(projectPath("../sibling/x.ts", old), null)
assert.equal(projectPath("src/index.ts", old), "src/index.ts")

// The home project roots `~` at its own cwd, so it opens project-relative there.
const home = { projectId: "home", root: "/home/me", worktree: undefined, allowOutside: true }
assert.equal(projectPath("~/notes.md", home), "notes.md")
assert.equal(projectPath("~", home), null, "the home directory itself is not a file to open")

// No root to resolve against: an outside path that leaves the project cannot be
// named absolutely, so it is not offered.
assert.equal(projectPath("../x", { projectId: "p1", worktree: undefined, allowOutside: true }), null)
// And no thread in reach: nothing opens.
assert.equal(projectPath("src/index.ts", { ...scope, projectId: "" }) !== null, true)

console.log("file-preview.check.mjs passed")
