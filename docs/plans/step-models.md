# Step models: pick a model per step, and change a child's model (plan)

Follows `docs/plans/agent-tool-v2.md`. The `agent` tool can already put a one-step subagent on a
named helper role (`engine.resolveRole`, `engine.ts`), and a graph step or script `agent()` call
can name an exact `model`. Three gaps remain:

1. **The orchestrating model cannot choose.** `agent_list` returns `models: string[]`
   (`listPairs`, `workflows/step.ts`) — ids with no description, price, context or efforts, so a
   model id in a step is a guess.
2. **Steps cannot take a role, and a wrong model is silent.** `WorkflowStepSchema.model`
   (`graph.ts`) and the sandbox's `agent()` opts (`sandbox.ts`) take an id only. An id the profile
   does not serve reaches `modelFor` (`sessions.ts`), which returns `""` — the step runs on the
   profile default and nobody is told.
3. **A child's config cannot be changed from the tool.** `agent_message` carries a prompt only;
   `continueRun` refuses a prompt for a workflow and has no way to say "re-run this step on a
   different model".

The goal: the orchestrator reads the catalog, writes a `model` or `role` per step from each
model's description and the step's task, mistakes are refused before anything spawns, and a
finished or failed child can be continued on another model.

## Ground rules

- **The orchestrator picks; the server checks.** No server-side routing in this plan (see
  "Deferred"). The pick is in the spec, so it is journaled and a replay is deterministic.
- **Refuse, never drop** (from v2). An unknown model or role is an `isError` sentence naming the
  ones that exist — never a silent fallback to the profile default.
- **One resolver.** Role → model resolution stays `modelRoleDefs` via one engine function, used
  by subagents, graph steps and script calls alike.
- **The person's choice still outranks the model.** An `ask_profiles` pin (`engine.ts`, "The
  person's choice for this thread outranks whatever the model passed") keeps winning; the run
  view says when it overrode a pick.
- **A pick on a started thread is staged, never taken mid-turn** (CLAUDE.md, profiles-and-config).
  Changing a child's model only happens on a child that is not running, through a respawn.
- Every phase updates `docs/mcp-and-workflows.md` and the rules file, and every commit carries its
  `CHANGELOG.md` line. No `API` bump; a `FEATURES` entry only where the client reads something new.

## Phase 1: show the catalog

| # | Change | Where |
|---|--------|-------|
| 1.1 | `AgentPair` gains `catalog: ModelCard[]` beside `models` (kept for `pickPair` and old readers). `ModelCard = { id, label, description?, contextWindow?, pricing?, efforts, modalities? }`, chat kind only, description cut to ~200 chars. | `workflows/step.ts` `listPairs` |
| 1.2 | The current pair also carries `roles: { id, label, description, model }[]` — the same `modelRoleDefs` resolution the spawn uses, so an unassigned role says `model: ""` (session model). | `listPairs` / `engine.pairs` |
| 1.3 | `agent_list` description says what the catalog is for: "pick a step's model by its description; prefer a role on your own pair". Optional `pair` filter so a call can ask for one pair's catalog when the full list is large. | `agents-mcp.ts` |

Risk: size. 15 pairs x 30 models is a large tool result. Mitigation: `catalog` only for installed
pairs, and the `pair` filter; measure on the dev database before choosing a cut.

Test: `server:test:task-agent` (pairs shape), a new case for the trimmed description.

## Phase 2: `role` on every step shape

| # | Change | Where |
|---|--------|-------|
| 2.1 | `WorkflowStepSchema.role` (own pair only), compiled into `agentOpts` like `model`. Top-level `role` on a `steps` call becomes the default for steps that name neither `model` nor `role` (today a top-level role on a graph is accepted only for the own pair). | `graph.ts`, `agents-mcp.ts` |
| 2.2 | `role` added to the sandbox's allowed `agent()` opts and passed through. | `sandbox.ts` (`ALLOWED` list, opts read near `model`/`effort`) |
| 2.3 | Resolution moves out of `engine.subagent` into the step's target resolution, so subagent, graph step and script call share it. `model` wins over `role`; a role with `profile`/`agent` naming another pair is refused (same sentence as today). | `engine.ts` `resolveRole` → `step.ts` `resolveTarget` |
| 2.4 | The resolved model is recorded on `step_started`, so a replay and the run card read what actually ran, not a role that may have been reassigned since. | `step.ts`, `journal.ts`, `fold.ts` |

Test: `server:test:workflow-graph` (role compiles, cross-pair role refused), `server:test:workflow-step`
(resolved model journaled), `server:test:workflow-sandbox` (opt accepted).

## Phase 3: refuse a model the profile does not serve

| # | Change | Where |
|---|--------|-------|
| 3.1 | Graph check: every step's `model` must be in its target profile's catalog (profile resolved the way `resolveTarget` does). Checked with cycles and unknown reads, before anything spawns. | `graph.ts` check pass |
| 3.2 | Script `agent()` with an unknown model throws `StepConfigError` naming the catalog, instead of spawning on `modelFor`'s `""`. | `step.ts` `spawnChild` / `resolveTarget` |
| 3.3 | Same for `effort` against the model's `reasoningEfforts` when the catalog lists any. | same |

Risk: a profile with an empty catalog (`modelFor` passes the id through on the own profile). Keep
that: no catalog, no check.

Test: `server:test:workflow-graph`, `server:test:workflow-step`.

## Phase 4: change a child's model through `agent_message`

| # | Change | Where |
|---|--------|-------|
| 4.1 | `agent_message` gains `model`, `effort`, `role` (one-step runs) and `steps: { [name]: { model?, effort?, role? } }` (workflow runs; for a script, keyed by label). Flat schema, refused on the wrong run kind. | `agents-mcp.ts`, `route-schemas.ts` `ContinueBody` |
| 4.2 | One-step: `continueAsk` merges the override into `askOptions`; the resume path passes it to `reviveChild` (today it passes a model only for a retry fallback), which already respawns on a model change (`session/load`, conversation kept). The run's spec records the new options so a later continue repeats them. | `engine.ts` `continueAsk`, `step.ts` resume branch |
| 4.3 | Workflow: `continueRun` stores the overrides on the relaunched spec; a step that re-runs (failed, stopped, new) takes its override, a completed step replays untouched. An override naming a completed step is refused ("that step finished; it will not run again"). | `engine.ts` `continueRun` / `start({resumeFromRunId})` |
| 4.4 | A running run still refuses (409), unchanged — no mid-turn swap. | — |

Risk: replay determinism. Overrides live on the new run's spec, never on the old journal, so
the old run reads as it ran.

Test: `server:test:workflow-routes` (body validation), `server:test:workflow-engine` (override
reaches only re-run steps), `server:test:task-agent` (one-step continue respawns on the new model).

## Phase 4b: reconfigure a RUNNING step instead of cancelling it

The failure this is for, in an orchestrator's own words: "Effort can't be changed on a step that's
already running ... so I'll cancel both runs and start them again on low effort with the same
briefs." Cancel-and-relaunch throws away the child's conversation, its tool calls and its tokens,
and makes the new run a different run. The thread machinery already does better for a person:
a pick on a running thread is staged, and `approveStaged` (`sessions.ts`) steers it into the turn
through `steerStaged` → `applyConfigLive` wherever the runtime has `AgentDef.liveConfig` — no
respawn, conversation intact. A run's children are ordinary threads; the tool just has no door.

| # | Change | Where |
|---|--------|-------|
| 4b.1 | `agent_control` gains `action: "configure"` with `model`, `effort`, `role` and an optional `step` (a step name / script label; absent = every running and pending step of the run). `agent_control` is the verb for a run that is going; `agent_message` keeps refusing a running run. | `agents-mcp.ts` |
| 4b.2 | `POST /runs/:id/configure` → `engine.configureRun(parent, id, patch, step?)`. Validates against the catalog (Phase 3), resolves a role (Phase 2), refuses a model change on an ask pinned by the person (effort still allowed). | `workflows/routes.ts`, `engine.ts` |
| 4b.3 | **Running steps:** for each live child, `applyConfig(child, next, {defer: true})` then `approveStaged(child.id)` — the same two calls Apply now makes. What the runtime took live is taken at the next step boundary; the answer says per step `steered` or `pending`. | `engine.ts` → `SessionManager` |
| 4b.4 | **Pending (not yet spawned) steps:** the patch is journaled as a `step_config` event and folded into the run's override map, which `resolveTarget` reads — so a step that starts later spawns on it, and a restart or replay honours it. | `journal.ts`, `fold.ts`, `step.ts` `resolveTarget` |
| 4b.5 | **A runtime without `liveConfig`** (the patch stays staged after 4b.3): opt-in `restart: true` does respawn-and-continue *inside the step* — interrupt the turn, `reviveChild` on the new model/effort (`session/load`, conversation kept), prompt "Continue where you left off". The step runner treats this as a reconfigure, not a failure: no retry consumed, no `StepCancelled`, one `step_started` with the same attempt. Without `restart`, the change waits for the step's next turn (a retry or a continue) and the answer says so. | `step.ts` (`converse` abort reason, attempt bookkeeping) |
| 4b.6 | Each change is said on the child's transcript by the existing `noteConfig` row, so the person sees "Effort: high → low" on the step, not a silent swap. | — (existing) |

Risks:

- **Mid-turn semantics.** A steered model change lands at a step boundary, not mid-request — the
  same guarantee a person's Apply now has. The tool description says "takes effect at the step's
  next model call", never "now".
- **Interrupt vs cancel in 4b.5.** The abort must be distinguishable from a user cancel and a
  timeout, or the step's retry/timeout accounting breaks. One abort reason, checked in one place.
- **Fan-out.** A `forEach` step's items are separate children; `step` names the step and the patch
  goes to every item of it.

Test: `server:test:workflow-engine` (configure reaches live and pending steps, journaled),
`server:test:workflow-step` (restart-continue keeps the attempt and the conversation),
`server:test:workflow-routes` (refusals: pinned ask, unknown model, finished run).

## Phase 5: the manual

Rewrite, not append: `STEP_RULES` and `SCRIPT_RULES` (`workflows/manual.ts`) and the `agent` tool
description get one paragraph — read `agent_list`'s catalog, match the step's task to a model's
description (cheap/fast models for search, summaries and mechanical edits; the strongest for
design and review), prefer a role on your own pair, and know that a pin set by the person wins.
It also says: to change a step that is running, use `agent_control configure` — never cancel and
relaunch the same brief.
`docs/mcp-and-workflows.md` and the rules file get the same sentence.

## Open question

"Change the thread config" may also mean **the calling thread itself**. If wanted: an
`agent_config` tool (own thread only) that stages `model`/`effort` through `applyConfig` with
`defer`, taking effect when the next turn starts (`flushStagedNow` at `prompt`) — never under the
running turn. It is a separate phase because it changes the caller, not a child, and the harness
MCP already reaches the same route for any thread, which is too broad to advertise to agents.

## Deferred

**`model: "auto"`** — the server reads the step prompt and the catalog descriptions with a
`small`-role call and picks. Costs a model call per step and makes a run depend on a classifier;
worth it only once Phases 1-3 show orchestrators picking badly. If built, the pick is journaled
on `step_started` (2.4) so a replay never re-asks.
