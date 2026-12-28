/*
 * The `harness` MCP server's tool catalog.
 *
 * One entry per tool, and one tool per `/api` route the client itself calls —
 * the harness MCP is a named, authenticated proxy to the harness's own REST
 * surface, so "everything the client can do" is this table and nothing else.
 *
 * This module is pure (zod and nothing else): the stdio child imports it to
 * register the tools, and `routes/harness.ts` is a single generic proxy, so
 * neither side spells a route twice. Adding a capability is one entry here plus
 * the route it names, and the route already exists because the browser uses it.
 *
 * Deliberately absent: the streaming reads (watch; replay is offered only as the windowed `threads_read`), the file,
 * terminal and git workspace routes, attachments and the OAuth callbacks — an
 * agent has its own filesystem and shell, those responses are unbounded or
 * browser-interactive, and none of them is "managing the harness".
 */
import { z } from "zod";

export type HarnessMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export interface HarnessTool {
  /** `group_verb` — the tool the model sees (`mcp__harness__profiles_create`). */
  name: string;
  title: string;
  description: string;
  method: HarnessMethod;
  /** A route path. `:name` segments are filled from `params`. */
  path: string;
  /** Path parameters; also what the child substitutes into `path`. */
  params?: z.ZodRawShape;
  /** Query-string parameters. */
  query?: z.ZodRawShape;
  /** The tool takes free-form body fields, passed as one `data` object and
      validated by the route's own schema — what the client's form posts. */
  data?: true;
  readOnly?: boolean;
  destructive?: boolean;
  idempotent?: boolean;
}

/** The library's five reusable-row resources, addressed by one set of tools. */
export const LIBRARY_RESOURCES = ["mcp-servers", "skills", "commands", "personas"] as const;

const id = { id: z.string().min(1).describe("The row's id.") };
const projectId = { projectId: z.string().min(1).describe("The project's id.") };
const resource = { resource: z.enum(LIBRARY_RESOURCES).describe("Which library kind.") };
const taskRef = { id: z.string().min(1).describe("The task's id; `tasks_get_by_key` resolves a `KEY-12` to one.") };

export const HARNESS_TOOLS: HarnessTool[] = [
  /* ── Agents (the runtimes) ─────────────────────────────────────────────── */
  {
    name: "agents_list",
    title: "List agents",
    description: "The coding runtimes this server knows: id, name, spawn command, and the flags that say how the harness treats each one.",
    method: "GET",
    path: "/api/agents",
  },
  {
    name: "agents_status",
    title: "Agent install status",
    description: "Whether each agent's binary is installed on this machine, and the version it reports. `refresh` re-measures past the cache.",
    method: "GET",
    path: "/api/agents/status",
    query: { refresh: z.enum(["1"]).optional().describe("Pass \"1\" to re-measure now.") },
  },
  {
    name: "agents_update",
    title: "Update an agent",
    description: "Edit the writable half of an agent row (name, command, args, env, install line, icon). Read agents_list first for the current shape.",
    method: "PUT",
    path: "/api/agents/:id",
    params: id,
    data: true,
  },
  {
    name: "agents_reset",
    title: "Reset an agent",
    description: "Put a built-in agent row back to the definition this release ships.",
    method: "POST",
    path: "/api/agents/:id/reset",
    params: id,
  },
  {
    name: "agents_registry",
    title: "Browse the ACP agent registry",
    description: "Agents listed in the ACP Agent Registry: id, name, description, and `via` — the distribution this server would install (binary, npx, uvx), or null with `unsupported` saying why.",
    method: "GET",
    path: "/api/acp-registry",
    query: { refresh: z.enum(["1"]).optional().describe("Pass \"1\" to re-read past the 10-minute cache.") },
    readOnly: true,
  },
  {
    name: "agents_add",
    title: "Add an agent from the ACP registry",
    description: "Register an agent listed in the ACP registry. Fields: registryId (the entry's id from agents_registry); install (true to also run its install command now). The server builds the command and install line itself.",
    method: "POST",
    path: "/api/agents",
    data: true,
  },
  {
    name: "agents_remove",
    title: "Remove an added agent",
    description: "Delete an agent row that was added (not a built-in), and the files a binary install unpacked.",
    method: "DELETE",
    path: "/api/agents/:id",
    params: id,
    destructive: true,
  },
  {
    name: "agents_install",
    title: "Install an agent",
    description: "Run the agent row's own install/update command on this machine and return its output.",
    method: "POST",
    path: "/api/agents/:id/install",
    params: id,
  },

  /* ── Local speech-to-text ──────────────────────────────────────────────── */
  {
    name: "local_speech_status",
    title: "Local speech models",
    description: "The speech-to-text models that run on the server itself: whether each is stopped, installing, starting or ready, how far it is, and why it last failed.",
    method: "GET",
    path: "/api/local-speech",
  },
  {
    name: "local_speech_start",
    title: "Start a local speech model",
    description: "Bring a local speech model up ahead of use. A recording starts its model by itself, so this only saves the wait. Answers at once; local_speech_status says how far it is.",
    method: "POST",
    path: "/api/local-speech/:id/start",
    params: id,
  },
  {
    name: "local_speech_stop",
    title: "Stop a local speech model",
    description: "Stop a local speech model and give its memory back. The next recording starts it again.",
    method: "POST",
    path: "/api/local-speech/:id/stop",
    params: id,
  },

  /* ── Profiles (providers) ──────────────────────────────────────────────── */
  {
    name: "profiles_list",
    title: "List profiles",
    description: "Every provider profile (credentials redacted to a boolean) plus each agent's virtual Default.",
    method: "GET",
    path: "/api/profiles",
  },
  {
    name: "profiles_create",
    title: "Create a profile",
    description:
      "Add a provider profile. Fields: name; agents (id -> per-agent override, at least one); baseUrl; apiKey; models[] (each {id,label,contextWindow?,maxOutputTokens?,reasoningEfforts?}); defaultModel; smallModel; logoUrl.",
    method: "POST",
    path: "/api/profiles",
    data: true,
  },
  {
    name: "profiles_update",
    title: "Update a profile",
    description: "Replace a profile's fields (send the whole shape, as the editor does). An empty apiKey keeps the stored one.",
    method: "PUT",
    path: "/api/profiles/:id",
    params: id,
    data: true,
  },
  {
    name: "profiles_delete",
    title: "Delete a profile",
    description: "Delete a stored profile. The virtual Default of an agent cannot be deleted.",
    method: "DELETE",
    path: "/api/profiles/:id",
    params: id,
    destructive: true,
  },
  {
    name: "profiles_duplicate",
    title: "Duplicate a profile",
    description: "Copy a stored profile, credentials included, under a fresh id (hidden until edited).",
    method: "POST",
    path: "/api/profiles/:id/duplicate",
    params: id,
  },
  {
    name: "profiles_set_flags",
    title: "Set profile flags",
    description: "Flip a profile's list switches: {hidden?, disabled?, smallModel?}.",
    method: "PATCH",
    path: "/api/profiles/:id",
    params: id,
    data: true,
  },
  {
    name: "profiles_add_models",
    title: "Add models to a profile",
    description: "Append model entries to a profile's catalog (same shape as profiles_create's models[]).",
    method: "POST",
    path: "/api/profiles/:id/models",
    params: id,
    data: true,
  },
  {
    name: "profiles_fetch_models",
    title: "Fetch a profile's models",
    description: "Read the provider's own /models list and return candidates to add.",
    method: "POST",
    path: "/api/profiles/:id/fetch-models",
    params: id,
    data: true,
  },
  {
    name: "profiles_test_model",
    title: "Test a model",
    description: "Send one test request through a profile's model and report what came back.",
    method: "POST",
    path: "/api/profiles/:id/test-model",
    params: id,
    data: true,
  },
  {
    name: "models_dev_search",
    title: "Search models.dev",
    description: "Look up a provider's models on models.dev, to fill a profile's catalog.",
    method: "GET",
    path: "/api/models-dev/search",
    query: { q: z.string().optional(), provider: z.string().optional(), limit: z.number().int().optional() },
  },

  /* ── Projects ──────────────────────────────────────────────────────────── */
  {
    name: "projects_list",
    title: "List projects",
    description: "Every project (id, name, working directory, defaults), optionally one space's.",
    method: "GET",
    path: "/api/projects",
    query: { spaceId: z.string().optional() },
  },
  {
    name: "project_templates_list",
    title: "List app templates",
    description:
      "The scaffolding templates a new project can start from (rust-server, node-server, go-server, desktop-client, mobile-client): id, name, target (server|client), kind, stack, description, the run and check commands.",
    method: "GET",
    path: "/api/project-templates",
  },
  {
    name: "projects_create",
    title: "Create a project",
    description:
      "Add a project. Fields: name, cwd (an absolute path), spaceIds? (one or more space ids), description?, logoUrl?, template? (an id from project_templates_list — it writes a runnable app into the new directory, which must be empty when one is named).",
    method: "POST",
    path: "/api/projects",
    data: true,
  },
  {
    name: "projects_update",
    title: "Update a project",
    description: "Replace a project's fields (send the whole shape).",
    method: "PUT",
    path: "/api/projects/:id",
    params: id,
    data: true,
  },
  {
    name: "projects_delete",
    title: "Delete a project",
    description: "Delete a project. Threads and signals that pointed at it are affected as the UI says.",
    method: "DELETE",
    path: "/api/projects/:id",
    params: id,
    destructive: true,
  },
  {
    name: "projects_set_defaults",
    title: "Set project defaults",
    description: "Set what a thread started in this project opens with: {profileId?, agentId?, model?, effort?, modeId?}.",
    method: "PATCH",
    path: "/api/projects/:id/defaults",
    params: id,
    data: true,
  },
  {
    name: "projects_stats",
    title: "Project stats",
    description: "A project's aggregate stats (threads, turns, tokens).",
    method: "GET",
    path: "/api/projects/:id/stats",
    params: id,
  },
  {
    name: "project_helpers_list",
    title: "List project helpers",
    description: "The named shell commands saved for a project.",
    method: "GET",
    path: "/api/projects/:id/helpers",
    params: id,
  },
  {
    name: "project_helpers_create",
    title: "Add a project helper",
    description: "Save a helper command for a project ({name, command, cwd?, env?}).",
    method: "POST",
    path: "/api/projects/:id/helpers",
    params: id,
    data: true,
  },
  {
    name: "project_helpers_update",
    title: "Update a project helper",
    description: "Edit a saved helper.",
    method: "PUT",
    path: "/api/projects/:id/helpers/:helperId",
    params: { ...id, helperId: z.string().min(1) },
    data: true,
  },
  {
    name: "project_helpers_delete",
    title: "Delete a project helper",
    description: "Remove a saved helper.",
    method: "DELETE",
    path: "/api/projects/:id/helpers/:helperId",
    params: { ...id, helperId: z.string().min(1) },
    destructive: true,
  },

  /* ── Spaces ────────────────────────────────────────────────────────────── */
  {
    name: "spaces_list",
    title: "List spaces",
    description: "The spaces projects are filed under.",
    method: "GET",
    path: "/api/spaces",
  },
  {
    name: "spaces_create",
    title: "Create a space",
    description: "Add a space ({name, ...}).",
    method: "POST",
    path: "/api/spaces",
    data: true,
  },
  {
    name: "spaces_update",
    title: "Update a space",
    description: "Edit a space.",
    method: "PUT",
    path: "/api/spaces/:id",
    params: id,
    data: true,
  },
  {
    name: "spaces_delete",
    title: "Delete a space",
    description: "Delete a space. Refused while a project lives only in it; projects also in another space just leave this one.",
    method: "DELETE",
    path: "/api/spaces/:id",
    params: id,
    destructive: true,
  },

  /* ── The library: MCP servers, skills, commands, personas, model prompts ── */
  {
    name: "library_list",
    title: "List a library kind",
    description: "Every row of one library kind. `mcp-servers` also carries each row's auth state.",
    method: "GET",
    path: "/api/:resource",
    params: resource,
  },
  {
    name: "library_create",
    title: "Add a library row",
    description:
      "Create a row: an MCP server ({type:\"stdio\"|\"http\"|\"builtin\", name, group?, ...}; servers of one `group` are listed together), a skill ({source:\"external\", name, path, description?} for a directory that already exists on the server, or {source:\"managed\", name, description, content, files?} to author one here), a command ({name, description, content, argumentHint?}), a persona ({name, prompt, description?, sortOrder?}), or a model prompt.",
    method: "POST",
    path: "/api/:resource",
    params: resource,
    data: true,
  },
  {
    name: "library_update",
    title: "Update a library row",
    description: "Replace a library row's fields.",
    method: "PUT",
    path: "/api/:resource/:id",
    params: { ...resource, ...id },
    data: true,
  },
  {
    name: "library_delete",
    title: "Delete a library row",
    description: "Delete a library row. Links to it go with it.",
    method: "DELETE",
    path: "/api/:resource/:id",
    params: { ...resource, ...id },
    destructive: true,
  },
  {
    name: "mcp_builtin_inject",
    title: "Add a harness built-in server",
    description: "Put one of the harness's own MCP servers in the library (idempotent).",
    method: "POST",
    path: "/api/mcp-servers/builtin/:kind",
    params: { kind: z.enum(["web-search", "knowledge", "workflow", "agents", "harness", "browser", "plan", "inbox"]) },
  },
  {
    name: "mcp_registry_search",
    title: "Browse the MCP registry",
    description: "Search the MCP registry for servers to add.",
    method: "GET",
    path: "/api/mcp-registry",
    query: { q: z.string().optional(), cursor: z.string().optional() },
  },

  /* ── Rules ─────────────────────────────────────────────────────────────── */
  {
    name: "rules_list",
    title: "List global rules",
    description: "The global rules block, folded into every spawn at spawn.",
    method: "GET",
    path: "/api/rules",
  },
  {
    name: "rules_project_list",
    title: "List a project's rules",
    description: "The rules block for one project.",
    method: "GET",
    path: "/api/rules/project/:projectId",
    params: projectId,
  },
  {
    name: "rules_create",
    title: "Create a rules block",
    description: "Add a rules block ({name, content, projectId?}) — global when no project is named.",
    method: "POST",
    path: "/api/rules",
    data: true,
  },
  {
    name: "rules_update",
    title: "Update a rules block",
    description: "Edit a rules block.",
    method: "PUT",
    path: "/api/rules/:id",
    params: id,
    data: true,
  },
  {
    name: "rules_delete",
    title: "Delete a rules block",
    description: "Remove a rules block.",
    method: "DELETE",
    path: "/api/rules/:id",
    params: id,
    destructive: true,
  },

  /* ── Themes ────────────────────────────────────────────────────────────── */
  {
    name: "themes_list",
    title: "List themes",
    description: "The custom themes on this server.",
    method: "GET",
    path: "/api/themes",
  },
  {
    name: "themes_create",
    title: "Create a theme",
    description: "Add a theme row.",
    method: "POST",
    path: "/api/themes",
    data: true,
  },
  {
    name: "themes_update",
    title: "Update a theme",
    description: "Edit a theme row.",
    method: "PUT",
    path: "/api/themes/:id",
    params: id,
    data: true,
  },
  {
    name: "themes_delete",
    title: "Delete a theme",
    description: "Remove a theme row.",
    method: "DELETE",
    path: "/api/themes/:id",
    params: id,
    destructive: true,
  },

  /* ── Knowledge ─────────────────────────────────────────────────────────── */
  {
    name: "knowledge_list",
    title: "List all knowledge",
    description: "Every knowledge entry across every project.",
    method: "GET",
    path: "/api/knowledge",
  },
  {
    name: "knowledge_project_list",
    title: "List a project's knowledge",
    description: "The knowledge entries of one project.",
    method: "GET",
    path: "/api/projects/:projectId/knowledge",
    params: projectId,
  },
  {
    name: "knowledge_create",
    title: "Add knowledge",
    description: "Add a knowledge entry to a project ({title, content, ...}).",
    method: "POST",
    path: "/api/projects/:projectId/knowledge",
    params: projectId,
    data: true,
  },
  {
    name: "knowledge_delete",
    title: "Delete knowledge",
    description: "Remove one project knowledge entry.",
    method: "DELETE",
    path: "/api/projects/:projectId/knowledge/:entryId",
    params: { ...projectId, entryId: z.string().min(1) },
    destructive: true,
  },

  /* ── Boards, columns, sprints, lists, views ────────────────────────────── */
  {
    name: "boards_list",
    title: "List boards",
    description: "Every board with its columns, lists, sprints and saved views — the workspace in one call.",
    method: "GET",
    path: "/api/boards",
  },
  {
    name: "boards_create",
    title: "Create a board",
    description: "Add a board ({name, key?, columns?}).",
    method: "POST",
    path: "/api/boards",
    data: true,
  },
  {
    name: "boards_update",
    title: "Update a board",
    description: "Edit a board (name, key, ...).",
    method: "PATCH",
    path: "/api/boards/:id",
    params: id,
    data: true,
  },
  {
    name: "boards_delete",
    title: "Delete a board",
    description: "Delete a board with its columns and tasks; the last board stays.",
    method: "DELETE",
    path: "/api/boards/:id",
    params: id,
    destructive: true,
  },
  {
    name: "statuses_list",
    title: "List a board's columns",
    description: "The columns (statuses) of one board.",
    method: "GET",
    path: "/api/boards/:id/statuses",
    params: id,
  },
  {
    name: "statuses_create",
    title: "Add a column",
    description: "Add a status/column to a board ({name, category?}) where category is todo | in_progress | done.",
    method: "POST",
    path: "/api/boards/:id/statuses",
    params: id,
    data: true,
  },
  {
    name: "statuses_update",
    title: "Update a column",
    description: "Edit a column (name, category, color, ...).",
    method: "PATCH",
    path: "/api/statuses/:id",
    params: id,
    data: true,
  },
  {
    name: "statuses_delete",
    title: "Delete a column",
    description: "Delete a column; its tasks go to `moveTo`, or the board's first remaining column.",
    method: "DELETE",
    path: "/api/statuses/:id",
    params: id,
    query: { moveTo: z.string().optional() },
    destructive: true,
  },
  {
    name: "statuses_reorder",
    title: "Reorder columns",
    description: "Set a board's column order ({ids: [...]}).",
    method: "POST",
    path: "/api/boards/:id/statuses/reorder",
    params: id,
    data: true,
  },
  {
    name: "sprints_create",
    title: "Create a sprint",
    description: "Add a sprint to a board ({name, startAt?, endAt?}).",
    method: "POST",
    path: "/api/boards/:id/sprints",
    params: id,
    data: true,
  },
  {
    name: "sprints_update",
    title: "Update a sprint",
    description: "Edit a sprint.",
    method: "PATCH",
    path: "/api/sprints/:id",
    params: id,
    data: true,
  },
  {
    name: "sprints_start",
    title: "Start a sprint",
    description: "Move a sprint to active.",
    method: "POST",
    path: "/api/sprints/:id/start",
    params: id,
  },
  {
    name: "sprints_complete",
    title: "Complete a sprint",
    description: "Close a sprint; its open tasks go to `moveTo`.",
    method: "POST",
    path: "/api/sprints/:id/complete",
    params: id,
    data: true,
  },
  {
    name: "sprints_delete",
    title: "Delete a sprint",
    description: "Remove a sprint.",
    method: "DELETE",
    path: "/api/sprints/:id",
    params: id,
    destructive: true,
  },
  {
    name: "board_lists_create",
    title: "Add a board list",
    description: "Add a grouping list/folder to a board ({name, ...}).",
    method: "POST",
    path: "/api/boards/:id/lists",
    params: id,
    data: true,
  },
  {
    name: "board_lists_update",
    title: "Update a board list",
    description: "Edit a board list.",
    method: "PATCH",
    path: "/api/lists/:id",
    params: id,
    data: true,
  },
  {
    name: "board_lists_delete",
    title: "Delete a board list",
    description: "Remove a list; its tasks are unlisted, not deleted.",
    method: "DELETE",
    path: "/api/lists/:id",
    params: id,
    destructive: true,
  },
  {
    name: "board_lists_reorder",
    title: "Reorder board lists",
    description: "Set a board's list order ({ids: [...]}).",
    method: "POST",
    path: "/api/boards/:id/lists/reorder",
    params: id,
    data: true,
  },
  {
    name: "views_create",
    title: "Save a board view",
    description: "Add a saved view to a board ({name, kind, config}).",
    method: "POST",
    path: "/api/boards/:id/views",
    params: id,
    data: true,
  },
  {
    name: "views_update",
    title: "Update a board view",
    description: "Edit a saved view.",
    method: "PATCH",
    path: "/api/views/:id",
    params: id,
    data: true,
  },
  {
    name: "views_delete",
    title: "Delete a board view",
    description: "Remove a saved view.",
    method: "DELETE",
    path: "/api/views/:id",
    params: id,
    destructive: true,
  },

  /* ── Tasks ─────────────────────────────────────────────────────────────── */
  {
    name: "tasks_list",
    title: "List tasks",
    description: "Tasks, optionally one board's. A task's human key is `<board key>-<number>`.",
    method: "GET",
    path: "/api/tasks",
    query: { board: z.string().optional() },
  },
  {
    name: "tasks_get",
    title: "Get a task",
    description: "One task with its comments, activity, links and subtasks.",
    method: "GET",
    path: "/api/tasks/:id",
    params: taskRef,
  },
  {
    name: "tasks_get_by_key",
    title: "Get a task by key",
    description: "One task by its board key, e.g. `KEY-12`.",
    method: "GET",
    path: "/api/tasks/by-key/:key",
    params: { key: z.string().min(1).describe("`KEY-12`.") },
  },
  {
    name: "tasks_create",
    title: "Create a task",
    description:
      "Add a task. Fields: title (required); description; boardId; statusId (a column); type (task|bug|story|epic); priority (lowest|low|medium|high|urgent); labels[]; assignees[]; parentId; sprintId; startAt, dueAt, estimate, timeEstimate; checklist[]; note.",
    method: "POST",
    path: "/api/tasks",
    data: true,
  },
  {
    name: "tasks_update",
    title: "Update a task",
    description: "Change a task's fields, by id.",
    method: "PATCH",
    path: "/api/tasks/:id",
    params: taskRef,
    data: true,
  },
  {
    name: "tasks_delete",
    title: "Delete a task",
    description: "Delete a task with its comments, activity and links; its subtasks are detached.",
    method: "DELETE",
    path: "/api/tasks/:id",
    params: taskRef,
    destructive: true,
  },
  {
    name: "tasks_bulk",
    title: "Bulk-update tasks",
    description: "Apply one patch to many tasks ({ids: [...], patch: {statusId?, priority?, assignees?, sprintId?, archived?, ...}}).",
    method: "POST",
    path: "/api/tasks/bulk",
    data: true,
  },
  {
    name: "tasks_reorder",
    title: "Reorder a board",
    description: "Commit a board's column-by-column order ({entries: [{id, statusId, order, boardId?}], board}).",
    method: "POST",
    path: "/api/tasks/reorder",
    data: true,
  },
  {
    name: "tasks_comment",
    title: "Comment on a task",
    description: "Add a comment ({body}) to a task, by id. Your name is added for you.",
    method: "POST",
    path: "/api/tasks/:id/comments",
    params: taskRef,
    data: true,
  },
  {
    name: "comments_update",
    title: "Edit a comment",
    description: "Change a comment's body.",
    method: "PATCH",
    path: "/api/comments/:id",
    params: id,
    data: true,
  },
  {
    name: "comments_delete",
    title: "Delete a comment",
    description: "Remove a comment.",
    method: "DELETE",
    path: "/api/comments/:id",
    params: id,
    destructive: true,
  },
  {
    name: "tasks_link",
    title: "Link two tasks",
    description: "Link a task to another ({toId, kind: blocks|relates|duplicates}).",
    method: "POST",
    path: "/api/tasks/:id/links",
    params: taskRef,
    data: true,
  },
  {
    name: "links_delete",
    title: "Delete a task link",
    description: "Remove a link between two tasks.",
    method: "DELETE",
    path: "/api/links/:id",
    params: id,
    destructive: true,
  },

  /* ── Signals ───────────────────────────────────────────────────────────── */
  {
    name: "signals_list",
    title: "List signals",
    description: "The signals: durable, per-subject, event-driven flows (a graph of steps started by manual, event, schedule, poll or webhook triggers). Each row: id, slug, status (draft | active | paused | dry_run | draining), live version and run counts by status.",
    method: "GET",
    path: "/api/signals",
    readOnly: true,
  },
  {
    name: "signals_get",
    title: "Get a signal",
    description: "One signal by id or slug: its draft definition, settings, links, versions, trigger state and validation issues.",
    method: "GET",
    path: "/api/signals/:id",
    params: id,
    readOnly: true,
  },
  {
    name: "signals_node_types",
    title: "Signal step types",
    description: "Every step type a signal definition may use, with its fields, ports and a guide; the expression functions; and the registered events. Read this before writing a definition.",
    method: "GET",
    path: "/api/signals/node-types",
    readOnly: true,
  },
  {
    name: "signals_create",
    title: "Create a signal",
    description: "Add a signal as a draft: {slug, name, description?, projectId, profileId, agentId (what its Agent turn steps spawn threads on), model?, effort?, autonomy?, mcpServerIds?, skillIds?, commandIds?, definition?: {nodes, edges, triggers, interrupts?, on?}, settings?}. Read signals_node_types for the step shapes.",
    method: "POST",
    path: "/api/signals",
    data: true,
  },
  {
    name: "signals_update",
    title: "Update a signal",
    description: "Edit a signal: any create field, and `draft` (the definition). Runs read the published version, not the draft.",
    method: "PATCH",
    path: "/api/signals/:id",
    params: id,
    data: true,
  },
  {
    name: "signals_propose",
    title: "Apply edits to a signal draft",
    description: "Apply edit ops (add_node, update_node, remove_node, connect, disconnect, add_trigger, ... set_options) to a definition without saving: {definition, settings?, ops}. Answers the edited definition and its issues; save it with signals_update.",
    method: "POST",
    path: "/api/signals/edits/apply",
    data: true,
  },
  {
    name: "signals_publish",
    title: "Publish a signal",
    description: "Publish the draft as a new version: {note?, status?, migrate?}. Refused (422) while the draft has errors.",
    method: "POST",
    path: "/api/signals/:id/publish",
    params: id,
    data: true,
  },
  {
    name: "signals_status",
    title: "Set a signal's status",
    description: "{status: draft | active | paused | dry_run | draining}. dry_run runs for real with every write denied; active needs a published version.",
    method: "POST",
    path: "/api/signals/:id/status",
    params: id,
    data: true,
  },
  {
    name: "signals_delete",
    title: "Delete a signal",
    description: "Delete a signal, by id or slug, with its versions, runs and history. Refused (409) while it has live runs or another signal runs it as a subflow, unless `force` is \"1\": then its live runs are cancelled first. A signal's own Agent turn needs `force` to delete it, because that run is live; the turn itself carries on.",
    method: "DELETE",
    path: "/api/signals/:id",
    params: id,
    query: { force: z.enum(["1"]).optional().describe("Pass \"1\" to delete it even with live runs or a signal that runs it.") },
    destructive: true,
  },
  {
    name: "signals_trigger_secret",
    title: "Set a webhook trigger's credential",
    description: "Mint or replace a webhook trigger's credential: {kind: token | hmac, secret?}. Without `secret` a new one is generated and returned once; an hmac trigger may be given the secret its sender generated (ClickUp), which is not echoed. Answers the trigger's path, /sg/<slug>/<triggerId>. Replacing it breaks the sender's old one.",
    method: "POST",
    path: "/api/signals/:id/triggers/:triggerId/secret",
    params: { ...id, triggerId: z.string().min(1).describe("The webhook trigger's id.") },
    data: true,
    destructive: true,
  },
  {
    name: "signals_start",
    title: "Start a signal run",
    description: "Start a run of the published version: {subject: {type, id}, input?, entry?, dryRun?}.",
    method: "POST",
    path: "/api/signals/:id/start",
    params: id,
    data: true,
  },
  {
    name: "signals_simulate",
    title: "Simulate a signal",
    description: "Run the draft (or {definition}) on a fake clock: {subject?, input?, state?, startAt?, script?, startEvent?, entry?, maxDays?}. Every outside effect returns dummy data unless script.nodes[<nodeId>] says otherwise: {results} (what a calling step is answered, last repeating; what a waiting step - Wait for event, Ask a person - resumes with, in order), {error}, or {visits: [{input: {state, last, event}, port, output, afterMinutes}]} to set what a step reads on its n-th visit or replace it with a port and output. Each step in the answer carries its input and output. Nothing real happens.",
    method: "POST",
    path: "/api/signals/:id/simulate",
    params: id,
    data: true,
  },
  {
    name: "signals_simulations",
    title: "List a signal's saved simulations",
    description: "The signal's saved simulation scenarios, oldest first: {id, name, description, input, setup, overrides}. Run one with signals_simulation_run.",
    method: "GET",
    path: "/api/signals/:id/simulations",
    params: id,
    readOnly: true,
  },
  {
    name: "signals_simulation_create",
    title: "Save a simulation scenario",
    description: "Save a scenario the builder's Simulate panel can pick: {name, description?, input?, setup?, overrides?}. `setup` is how the run starts: {startAt? (ISO; set it for anything with hours or a cadence), subject?, state?, entry?, startEvent? ({name, payload} through the draft's event triggers), maxDays?, events? ([{at, event}])}. `overrides` is keyed by node id (`slug/nodeId` for a subflow's step), each {results: [...]}, {error} or {visits: [...]} as signals_simulate's script.nodes.",
    method: "POST",
    path: "/api/signals/:id/simulations",
    params: id,
    data: true,
  },
  {
    name: "signals_simulation_run",
    title: "Run a saved simulation scenario",
    description: "Run one saved scenario against the draft (or {definition, settings}) on the fake clock and answer the run: its steps with each one's input, output and port, tool calls, notifications and the final status. Nothing real happens.",
    method: "POST",
    path: "/api/signals/:id/simulations/:simId/run",
    params: { ...id, simId: z.string().min(1).describe("The scenario's id (from signals_simulations).") },
    data: true,
  },
  {
    name: "signals_simulation_generate",
    title: "Draft a simulation scenario with AI",
    description: "Have the builder's helper model draft one scenario from the draft (or {definition, settings}) and an optional {brief} of what it should test, then save it. Overrides for steps the draft does not have are dropped. Answers the saved scenario.",
    method: "POST",
    path: "/api/signals/:id/simulations/generate",
    params: id,
    data: true,
  },
  {
    name: "signals_simulation_update",
    title: "Update a saved simulation scenario",
    description: "Change a saved scenario: any of {name, description, input, setup, overrides}. A field left out is kept; `overrides` and `setup` replace the whole value (setup: null clears it).",
    method: "PATCH",
    path: "/api/signals/:id/simulations/:simId",
    params: { ...id, simId: z.string().min(1).describe("The scenario's id (from signals_simulations).") },
    data: true,
  },
  {
    name: "signals_simulation_delete",
    title: "Delete a saved simulation scenario",
    description: "Delete one saved scenario of the signal. Runs and the draft are untouched.",
    method: "DELETE",
    path: "/api/signals/:id/simulations/:simId",
    params: { ...id, simId: z.string().min(1).describe("The scenario's id (from signals_simulations).") },
    destructive: true,
  },
  {
    name: "signals_runs",
    title: "List signal runs",
    description: "Runs across signals, newest activity first. Filter by signalId, status (comma list) or subject id.",
    method: "GET",
    path: "/api/signals/runs",
    query: {
      signalId: z.string().optional(),
      status: z.string().optional().describe("Comma-separated: running,waiting,completed,failed,cancelled."),
      subject: z.string().optional(),
      limit: z.number().int().optional(),
    },
    readOnly: true,
  },
  {
    name: "signals_run",
    title: "Get a signal run",
    description: "One run: its state, wait, timeline, scheduled jobs, the threads its Agent turn steps used, and its asks.",
    method: "GET",
    path: "/api/signals/runs/:runId",
    params: { runId: z.string().min(1) },
    readOnly: true,
  },
  {
    name: "signals_cancel",
    title: "Cancel a signal run",
    description: "Cancel a run: {reason?}.",
    method: "POST",
    path: "/api/signals/runs/:runId/cancel",
    params: { runId: z.string().min(1) },
    data: true,
    destructive: true,
  },
  {
    name: "signals_emit",
    title: "Raise a signal event",
    description: "Raise an event: {name, subject?: {type, id}, key?, payload?}. Platform names (turn., thread., ask., ...) are refused.",
    method: "POST",
    path: "/api/signals/events",
    data: true,
  },
  {
    name: "signals_asks",
    title: "List signal asks",
    description: "Approvals and forms signals are waiting on a person for. status: open (default), done, cancelled, all.",
    method: "GET",
    path: "/api/signals/asks",
    query: { status: z.string().optional() },
    readOnly: true,
  },
  {
    name: "signals_answer",
    title: "Answer a signal ask",
    description: "Answer an ask: {outcome, values?}. The waiting run continues on the outcome's port.",
    method: "POST",
    path: "/api/signals/asks/:askId/answer",
    params: { askId: z.string().min(1) },
    data: true,
  },

  /* ── Threads ───────────────────────────────────────────────────────────── */
  {
    name: "threads_list",
    title: "List threads",
    description: "The threads on this server (id, title, project, agent, profile, activity).",
    method: "GET",
    path: "/api/sessions",
  },
  {
    name: "threads_create",
    title: "Create a thread",
    description: "Start a new thread. Read threads_list / a project's defaults for the shape (projectId, agentId, profileId, model, title, ...).",
    method: "POST",
    path: "/api/sessions",
    data: true,
  },
  {
    name: "threads_update",
    title: "Rename, pin, tag or close a thread",
    description: "Edit a thread's row ({title}, {pinned}, {hidden}, {tags} the stored tag ids, or {closed} true/false). Deleted/hidden/closed tags derive from their timestamps; read threads_tags_list for the vocabulary.",
    method: "PATCH",
    path: "/api/sessions/:id",
    params: id,
    data: true,
  },
  {
    name: "threads_tags_list",
    title: "List thread tags",
    description: "The tag vocabulary (builtin deleted/hidden/closed/done/signal/github/bugsnag plus custom tags), each with title, description and icon.",
    method: "GET",
    path: "/api/thread-tags",
    readOnly: true,
  },
  {
    name: "threads_tags_create",
    title: "Create a thread tag",
    description: "Add a custom tag ({title, description?, icon?}).",
    method: "POST",
    path: "/api/thread-tags",
    data: true,
  },
  {
    name: "threads_tags_update",
    title: "Update a thread tag",
    description: "Edit a tag's words ({title?, description?, icon?}). A builtin cannot be deleted, but its words stay editable.",
    method: "PUT",
    path: "/api/thread-tags/:id",
    params: id,
    data: true,
  },
  {
    name: "threads_tags_delete",
    title: "Delete a thread tag",
    description: "Delete a custom tag. Builtins refuse; assignments naming it are left dangling and ignored.",
    method: "DELETE",
    path: "/api/thread-tags/:id",
    params: id,
    destructive: true,
  },
  {
    name: "threads_delete",
    title: "Delete a thread",
    description: "Delete a thread and retire its process.",
    method: "DELETE",
    path: "/api/sessions/:id",
    params: id,
    destructive: true,
  },
  {
    name: "threads_config",
    title: "Change a thread's model/effort",
    description: "Apply a config change to a thread ({model?, effort?, ...}); the server answers whether it stayed live or respawned.",
    method: "POST",
    path: "/api/sessions/:id/config",
    params: id,
    data: true,
  },
  {
    name: "threads_read",
    title: "Read a thread's transcript",
    description: "Read a thread's journaled history as the replay frames (attached, session updates, caught_up). Pass `window` (turns, newest first; keep it small, 1-3) or the reply is the whole thread. Page older turns with the `before` cursor of threads_read_earlier.",
    method: "GET",
    path: "/api/sessions/:id/replay",
    params: id,
    query: { window: z.number().int().min(1).optional().describe("How many of the newest turns to return."), cursor: z.number().int().min(0).optional().describe("Only events after this seq.") },
    readOnly: true,
  },
  {
    name: "threads_read_earlier",
    title: "Read earlier turns of a thread",
    description: "One page of history before the seq `before` (the `from` of a threads_read window).",
    method: "GET",
    path: "/api/sessions/:id/earlier",
    params: id,
    query: { before: z.number().int().min(0).describe("Return events older than this seq.") },
    readOnly: true,
  },
  {
    name: "threads_message",
    title: "Message a thread",
    description: "Say something to a thread's agent ({text}), as a person typing there would. A running turn takes it in at its next step, an idle thread starts a turn. Answers once it is sent, not once it is answered: read the thread for that.",
    method: "POST",
    path: "/api/sessions/:id/message",
    params: id,
    data: true,
  },
  {
    name: "threads_stop",
    title: "Stop a thread's turn",
    description: "Cancel the turn a thread's agent is running. What it did so far stays. Answers {stopped: false} when nothing was running.",
    method: "POST",
    path: "/api/sessions/:id/stop",
    params: id,
  },
  {
    name: "threads_pending_list",
    title: "List pending questions",
    description: "Every permission request and elicitation waiting on a person, across all threads.",
    method: "GET",
    path: "/api/pending",
  },
  {
    name: "threads_pending_answer",
    title: "Answer a pending request",
    description: "Answer a permission request or elicitation that is waiting ({response}). First answer wins.",
    method: "POST",
    path: "/api/sessions/:id/pending/:requestId",
    params: { ...id, requestId: z.string().min(1) },
    data: true,
  },

  /* ── Raw data ──────────────────────────────────────────────────────────── */
  {
    name: "sql_schema",
    title: "Describe the database tables",
    description: "The Postgres tables and their columns (name, type, not null). Pass `table` for one. Read this before sql_query.",
    method: "GET",
    path: "/api/sql/schema",
    query: { table: z.string().optional().describe("Only this table.") },
    readOnly: true,
  },
  {
    name: "sql_query",
    title: "Run a read-only SQL query",
    description: "Run one SELECT/WITH statement ({sql, limit?}); rows come back as arrays beside `fields`, capped at `limit` (default 100, max 1000). Read-only transaction, 10s timeout; writes fail. Includes secrets such as provider keys: select only what you need.",
    method: "POST",
    path: "/api/sql/query",
    data: true,
    readOnly: true,
  },

  /* ── Web-search backends ───────────────────────────────────────────────────
     The stored backends the built-in `web-search` MCP server answers through
     (`search-providers.ts`) — what Settings › Web search edits. These are the
     routes the settings page calls, so an agent managing them and a person
     managing them are the same write, with the same validation and the same
     rules about which row is the default.

     A key is write-only here as it is in the form: no row ever returns one, so
     `search_providers_list` says `hasKey`, and an update that leaves `apiKey`
     out (or blank) keeps the stored one. */
  {
    name: "search_providers_kinds",
    title: "Web-search provider kinds",
    description:
      "The backend kinds that can be configured, each with its label, whether it needs an API key, and `searchIsLocal` — false for Firecrawl, whose Local build forwards /v2/search to Firecrawl Cloud. Read this before search_providers_create.",
    method: "GET",
    path: "/api/search-providers/kinds",
    readOnly: true,
  },
  {
    name: "search_providers_list",
    title: "List web-search backends",
    description:
      "The stored web-search backends the harness's own web search and fetch tools answer through: id, name, kind, baseUrl, maxResults, isDefault and `hasKey` (the key itself is never returned). The `isDefault` row is the one every thread spawns with.",
    method: "GET",
    path: "/api/search-providers",
    readOnly: true,
  },
  {
    name: "search_providers_create",
    title: "Add a web-search backend",
    description:
      "Add a backend. Fields: name, kind (from search_providers_kinds), apiKey, baseUrl (empty uses the kind's own host), maxResults (0 = ten), isDefault, and — for kind `custom` only — searchModel and fetchModel. The first row saved becomes the default whatever it asks. A web-search server with no backend configured is not advertised to threads at all.",
    method: "POST",
    path: "/api/search-providers",
    data: true,
  },
  {
    name: "search_providers_update",
    title: "Edit a web-search backend",
    description:
      "Edit a backend by id. Read search_providers_list first: every field is required by the route, and a blank apiKey keeps the stored key. Setting isDefault takes the default from the row that holds it.",
    method: "PUT",
    path: "/api/search-providers/:id",
    params: id,
    data: true,
  },
  {
    name: "search_providers_delete",
    title: "Remove a web-search backend",
    description:
      "Delete a backend by id. If it was the default the oldest survivor takes over, so a thread never spawns against rows with no default among them.",
    method: "DELETE",
    path: "/api/search-providers/:id",
    params: id,
    destructive: true,
  },
  {
    name: "search_providers_check",
    title: "Test a web-search backend",
    description:
      "Run one real search through a saved backend, using its stored key and settings as they are (not a draft). Pass `query` or the server picks one. Answers `{hits, error}`: a provider that ran and refused comes back with `error` in its own words and no hits.",
    method: "POST",
    path: "/api/search-providers/:id/check",
    params: id,
    data: true,
  },

  /* ── Readouts ──────────────────────────────────────────────────────────── */
  {
    name: "perf_devices",
    title: "List devices that can be performance-tested",
    description: "Connected devices whose owner turned on Performance testing, with their build (a debug build's times are not the app's), and the tests that can be run on them.",
    method: "GET",
    path: "/api/perf/devices",
    readOnly: true,
  },
  {
    name: "perf_run",
    title: "Run a performance test on a device",
    description: "Play tests on a device's screen, on sample data: {deviceId, tests?: (scroll|stream|panels|switch|type|split)[]}, all of them when tests is left out. Answers at once with the run's id; read it with perf_result.",
    method: "POST",
    path: "/api/perf/runs",
    data: true,
  },
  {
    name: "perf_result",
    title: "Read a performance test",
    description: "A run and, once it ended, its report: per phase the screen's frames, how many were missed, and p50/p95/p99/max for the interval, draw and present times in ms, with the worst frames.",
    method: "GET",
    path: "/api/perf/runs/:id",
    params: { id: z.string().min(1).describe("The run's id.") },
    query: { wait: z.string().optional().describe("Seconds to wait for it to end, up to 60.") },
    readOnly: true,
  },
  {
    name: "quota_get",
    title: "Subscription quota",
    description: "What is left of each plan an agent is spending.",
    method: "GET",
    path: "/api/quota",
  },
  {
    name: "websearch_usage",
    title: "Web-search usage",
    description: "Recent calls made through the harness's web-search server.",
    method: "GET",
    path: "/api/websearch/usage",
    query: { limit: z.number().int().optional() },
  },
];

/* ── Reading the catalog ───────────────────────────────────────────────────
   What a caller of the two-tool shape (`harness_help` / `harness_run`) needs:
   the stdio MCP child and the harness's own assistant (`assistant.ts`) both
   answer help from these and turn a flat `args` into a request with
   `buildRequest`, so neither keeps a copy of the routing. */

/** The two tools' descriptions, said the same way by every caller. */
export const HARNESS_HELP_DESCRIPTION =
  "The operations this server can perform on the harness (projects, profiles, agents, the task board, the library, rules, signals, threads, and readouts). Call with no arguments to list them all, `search` to filter by name or description, or `tool` to get one operation's exact fields. Then run it with harness_run.";
export const HARNESS_RUN_DESCRIPTION =
  "Run one operation named by harness_help. Put every field the operation takes directly in `args` — path parameters, query parameters and the JSON body together; the server routes each to the right place. Call harness_help with `tool` first if you are unsure of the fields.";

/** A zod field's own description, if it carried one. */
const described = (schema: unknown): string => (schema as { description?: string }).description ?? "";
export const paramNames = (t: HarnessTool): string[] => Object.keys(t.params ?? {});
export const queryNames = (t: HarnessTool): string[] => Object.keys(t.query ?? {});
/** Every named field the caller passes, whatever slot it lands in. */
export const allNames = (t: HarnessTool): string[] => [...paramNames(t), ...queryNames(t)];

export const findHarnessTool = (name: string): HarnessTool | undefined => HARNESS_TOOLS.find((t) => t.name === name);

/** One operation's entry: how to call it, and what to pass where. */
export function harnessToolDetail(t: HarnessTool) {
  return {
    name: t.name,
    title: t.title,
    description: t.description,
    method: t.method,
    path: t.path,
    pathParams: Object.fromEntries(Object.entries(t.params ?? {}).map(([k, v]) => [k, described(v)])),
    queryParams: Object.fromEntries(Object.entries(t.query ?? {}).map(([k, v]) => [k, described(v)])),
    body: t.data ? "Free-form: pass body fields directly in `args` alongside the rest (see the description above)." : "none",
  };
}

/** `harness_help`'s answer: one operation's detail, or the filtered list. */
export function harnessHelp(input: { tool?: string; search?: string }): unknown {
  if (input.tool) {
    const found = findHarnessTool(input.tool);
    if (!found) throw new Error(`unknown operation "${input.tool}" — call harness_help for the list`);
    return harnessToolDetail(found);
  }
  const needle = input.search?.toLowerCase();
  const tools = HARNESS_TOOLS.filter(
    (t) => !needle || t.name.toLowerCase().includes(needle) || t.description.toLowerCase().includes(needle),
  ).map((t) => ({ name: t.name, method: t.method, description: t.description, args: allNames(t) }));
  return { count: tools.length, of: HARNESS_TOOLS.length, tools };
}

/** A route request: the path (with its query string), the method, and the JSON
    body for anything but a GET. */
export interface HarnessRequest {
  path: string;
  method: HarnessMethod;
  body?: string;
}

/** `args` is one flat object; the catalog says which keys are path, which are
    query, and the rest are the body. */
export function buildHarnessRequest(t: HarnessTool, args: Record<string, unknown> = {}): HarnessRequest {
  const params = new Set(paramNames(t));
  const queries = new Set(queryNames(t));
  let path = t.path;
  for (const key of params) path = path.replace(`:${key}`, encodeURIComponent(String(args[key] ?? "")));
  const search = new URLSearchParams();
  for (const key of queries) {
    const value = args[key];
    if (value !== undefined && value !== null) search.set(key, String(value));
  }
  let body: string | undefined;
  if (t.method !== "GET") {
    const fields: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(args)) {
      if (!params.has(key) && !queries.has(key)) fields[key] = value;
    }
    body = JSON.stringify(fields);
  }
  return { path: `${path}${search.size ? `?${search}` : ""}`, method: t.method, ...(body !== undefined ? { body } : {}) };
}
