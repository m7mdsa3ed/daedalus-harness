# Subagents: hand over context, and pick effort and model per task (plan)

Status: **Phase 2, 3.2-3.5 without the role's own effort, and Phase 4 without `recap` are built (2026-12-27)**; 0, 1, 3.1, 3.6, 3.7, 5 and 6 are open. Code read and journal measured 2026-12-09.

This is a delivery plan, not a new design. Four plans already decide most of it and none of the
items below has shipped: `agent-speed.md` (B1, C3, D1, D3), `agent-tool-v2.md` (0.8, 0.12, 3.1),
`agents-mcp-v3.md` (Phase 0, Phase 3) and `step-models.md` (Phases 1-3). This file puts the items
that answer one complaint in one order, adds the two things none of them has (an effort on a
role, role assignments that exist by default), and settles the open questions that block them.
Where it settles one, it says which.

## The complaint

Workers are slow, they research what the caller already knows, siblings share nothing, and every
worker runs on the parent's model and effort whatever the task is.

## Baseline

`wf_events`, every `step_completed`/`step_failed` on this install, all time:

| Shape | Steps | Failed | Tool calls p50 | p90 | Output tokens avg | p90 |
|---|---|---|---|---|---|---|
| Steps of multi-step runs | 627 | 10 | 31 | 127 | 51k | 140k |
| One-step runs (subagent, ask) | 21 | 3 | 23 | 59 | 30k | 98k |

Two readings. A median worker makes 23-31 tool calls, so "start blind" is not a small cost. And
97% of delegated steps are workflow steps, so every option here must exist on a `steps` entry and
a script `agent()` call, not only on `prompt`.

Not measured yet (Phase 0): how many of those calls are reads and searches before the first
write, and the thinking share per step (`model_calls.thought_tokens`).

## What the code does today

| # | Fact | Where |
|---|---|---|
| 1 | A worker sees only `prompt`. There is no field for files or earlier findings. | `server/src/agents-mcp.ts:307`, `server/src/workflows/types.ts:119` |
| 2 | Siblings share nothing; only `agent_message` on the same child keeps a conversation. In a graph, `{{steps.x.output}}` hands an output on, and that is all. | `server/src/workflows/step.ts:362` |
| 3 | Effort falls back to the parent's. The `effort` field is a bare string: no description, no check. | `server/src/workflows/step.ts:258`, `server/src/agents-mcp.ts:317`, `server/src/workflows/graph.ts:82` |
| 4 | A role is a model and nothing else, and it is resolved in two places. | `server/src/registry.ts:1861`, `server/src/agents-mcp.ts:224`, `server/src/workflows/engine.ts:654` |
| 5 | `role` is one-step only: a graph step and a script call take a model id. | `server/src/workflows/graph.ts:81`, `server/src/workflows/sandbox.ts:258` |
| 6 | `role` is in the schema only when the thread assigned helper models; the default is none. | `server/src/agents-mcp.ts:321`, `client/src/lib/thread-defaults.ts:70` |
| 7 | An unattended thread still gets the suggestion trailers (follow-ups, Other agents, Project commands). Only `uiGroups` is blanked. | `server/src/sessions.ts:2402`, `server/src/personas.ts:437` |
| 8 | `AGENT.md` (97 KB) and `CLAUDE.md` (118 KB) are two regular files in git, both dirty, differing from line 15. Both say `CLAUDE.md` is the symlink. The loader reads both, 48k chars each, 80k total. | `agent/src/instructions.ts:47` |
| 9 | Step start was 8.5-14.5 s to the first model call (measured in `agent-speed.md`). | `server/src/prewarm.ts` |

## Ground rules

- **Hand over, do not share.** Context reaches a worker because the caller named it. Nothing is
  broadcast to siblings, so a wrong finding spreads only where it was passed.
- **Refuse, never drop** (v2). An unknown role, model or effort is an error naming the ones that
  exist, before anything spawns.
- **What ran is journaled.** The resolved model and effort go on `step_started`, so a replay and
  the run card read facts, not a role that was reassigned since.
- **No silent default change.** A worker with no role and no `effort` keeps the parent's effort.
- Each phase ships alone, leaves the tree green, and carries its test, its
  `docs/mcp-and-workflows.md` / `docs/model-roles.md` sentences and its `CHANGELOG.md` line.

## Phase 0: finish the baseline (read-only, S)

Fix five delegation prompts (a lookup, a review, a small edit, a three-step graph, a fan-out of
four) and record for each, from `wf_events` and `model_calls`: tool calls before the first write,
output tokens, `thought_tokens`, wall time, and seconds from `step_started` to the first call.
Every later phase re-runs the same five. No code.

## Phase 1: dead weight (server + repo, S)

| # | Change | Where |
|---|---|---|
| 1.1 | `suggestKinds: unattended ? [] : session.suggestKinds`, and skip `loadSuggestData` for an unattended thread. All three suggestion trailers go through `SUGGEST_REGISTRY`, so this drops the follow-ups, Other agents and Project commands blocks in one edit, for workflow steps and scheduled runs alike. This is `agent-speed.md` D1. | `server/src/sessions.ts:2396` |
| 1.2 | One rules file again. Facts first: `CLAUDE.md` holds the current text (PostgreSQL, 22 rule leads `AGENT.md` lacks); `AGENT.md` holds 12 leads `CLAUDE.md` lacks, at least three of them stale (SQLite, two on personas). Steps: a by-hand report of those 12 (reworded elsewhere, stale, or genuinely missing), the missing ones ported, the merged text saved as `AGENT.md`, `CLAUDE.md` made the symlink. **Needs the owner's sign-off before any file is replaced**: both files carry uncommitted edits. This is `agent-speed.md` D3 and its open question 3. | repo root |
| 1.3 | Loader guard: two instruction files sharing their first 2k characters are read once, the nearer one, and the prompt says so. | `agent/src/instructions.ts` |

Tests: `server:test:openui-trailer` (a child's spawn carries no `suggest-*` trailer),
`agent:test:instructions` (the duplicate is read once).

Not here: splitting the 118 KB file into an index plus `docs/`. After 1.2 the Daedalus agent still
reads only the first 48k characters of it. That is the owner's document; proposed separately.

## Phase 2: one role resolver, `role` on every shape (server, M)

This is v2 0.8 and `step-models.md` Phase 2, unchanged.

| # | Change | Where |
|---|---|---|
| 2.1 | Role resolution moves into `resolveTarget`, used by the one-step call, graph steps and script calls. `agents-mcp.ts` keeps `ROLES` only for the description text. | `server/src/workflows/step.ts:228`, `server/src/workflows/engine.ts:654`, `server/src/agents-mcp.ts:224` |
| 2.2 | `role` on `WorkflowStepSchema`, in the sandbox's `AGENT_OPTIONS`, and on `AgentSpec`. A top-level `role` is the default for steps that name neither `model` nor `role`. | `server/src/workflows/graph.ts:81`, `server/src/workflows/sandbox.ts:258`, `server/src/workflows/types.ts:119` |
| 2.3 | A role naming another pair, or an unknown role, is refused in the graph check, before a spawn. | `server/src/workflows/graph.ts` |
| 2.4 | `keyFields` keys on `spec.role` (the name), and `step_started` records the resolved `model`. A role reassigned between a run and its resume does not invalidate a journaled answer. | `server/src/workflows/types.ts:151`, `server/src/workflows/step.ts` |

Tests: `server:test:workflow-graph`, `server:test:workflow-step`, `server:test:workflow-sandbox`.

## Phase 3: effort that follows the task (server + client, M)

| # | Change | Where |
|---|---|---|
| 3.1 | **A role carries an effort.** A `helper_models` row becomes `{role, model, effort?}` (`""`/absent = inherit). It is `jsonb`, so only the `$type` changes: no `db:push`. `SubagentRoleDef` gains `effort`. | `server/src/db/schema.ts:1099`, `server/src/registry.ts:1861`, `server/src/protocol.ts:363`, `server/src/backup.ts:495`, `server/src/sessions.ts` |
| 3.2 | **Precedence**, in `resolveTarget`: explicit `effort` > the role's effort > the parent's (same pair only) > none. | `server/src/workflows/step.ts:258` |
| 3.3 | **A checked field** (v2 0.12, `step-models.md` 3.3): an effort the target model's `reasoningEfforts` does not list is refused with the list. A profile with no catalog, or a model listing none, passes it through as today. | `server/src/workflows/step.ts`, `server/src/workflows/graph.ts` |
| 3.4 | **The field says what to pick** (`agent-speed.md` B1): `effort` gets a description generated per thread with the session model's values, and `STEP_RULES` gets one line per kind of step: `low` for mechanical or written-down work and for verification that runs commands, `medium` for implementation against a fixed contract, `high` only for design or debugging with no known answer. | `server/src/agents-mcp.ts:317`, `server/src/workflows/manual.ts` |
| 3.5 | `step_started` records the resolved `effort`, and the run card shows model and effort per step. | `server/src/workflows/step.ts`, `server/src/workflows/fold.ts`, client run card |
| 3.6 | The Helper models menu gets an effort control per row, listing the assigned model's own efforts, behind a `FEATURES` entry (`roleEffort`). | `client/src/components/config-menu.tsx:625`, `client/src/lib/settings.ts:1103`, `client/src/lib/draft-sessions.ts:63`, `server/src/compat.ts` |
| 3.7 | Parity for the standalone runtime: `DAEDALUS_AGENT_MODEL_ROLES` carries the effort and the agent's own `task` applies it. To verify first: whether the materialised subagent files a `subagentModelsVia` runtime reads can hold an effort; if not, they keep the model only. | `server/src/registry.ts:1907`, `agent/src` |

Tests: `server:test:workflow-step` (precedence, refusal), `server:test:workflow-graph`,
`server:test:agent-env` (the env carries the effort), `server:test:backup`,
`agent:test:subagents`; `pnpm exec tsc --noEmit` (server), `pnpm exec tsc -b` (client).

## Phase 4: context handoff (server, M)

This is v2 3.1 with its open question 2 settled.

| # | Change | Where |
|---|---|---|
| 4.1 | `context: {files?: string[], fromRuns?: string[], recap?: boolean}` on `prompt`, on a `steps` entry and as a script `agent()` option. One object, no union. | `server/src/agents-mcp.ts:301`, `server/src/workflows/graph.ts`, `server/src/workflows/sandbox.ts:258`, `server/src/workflows/types.ts:119` |
| 4.2 | **Assembled once at launch** into a preamble ahead of the brief and stored with the step's prompt, so a replay, a retry and a continue read the same text. `context` joins `keyFields`. | `server/src/workflows/step.ts:362`, `server/src/workflows/engine.ts` |
| 4.3 | **`files` are inlined when small** (settles v2 open question 2; v2 proposed paths only). Proposed caps in `ENGINE_LIMITS`: 12 files, 12 KB each, 48 KB together. A larger file is listed as path and size under "read this first". The preamble states the launch time and "re-read only if you change it". Paths resolve inside the step's cwd (project or worktree) through the guard the files routes already use; a path outside, or a binary, is refused. | `server/src/workflows/step.ts`, `server/src/workflows/types.ts` |
| 4.4 | **`fromRuns`** takes ids of this thread's runs only (`statusFor`, so another thread's id is "no such run") and hands over each run's output, capped at 4 KB with a pointer to the full one. | `server/src/workflows/engine.ts` |
| 4.5 | **`recap`** is the parent's recap as v2 describes it (`mentions/thread-recap.ts`); off unless asked. | as v2 3.1 |
| 4.6 | **A standing worker head**, three lines on every step that was given context: the material above was read by the caller at launch and is not to be re-verified; cite `file:line`; stop when the question is answered. | `server/src/workflows/step.ts:362` |
| 4.7 | The `prompt` description stops telling the caller to retype everything and names `context`; the manual gets one paragraph. | `server/src/agents-mcp.ts:307`, `server/src/workflows/manual.ts` |

Tests: `server:test:workflow-engine` (the preamble is in the journaled prompt; a foreign run id is
refused), `server:test:workflow-step` (caps, the over-cap listing, the path guard),
`server:test:workflow-graph`, `server:test:workflow-sandbox`.

Why inline: paths-only saves the search and still costs the reads, and the reads are what the
baseline counts. Why capped: the preamble is paid by every step that names it.

## Phase 5: a choice the model can actually make (server + client, S-M)

Fact 6 is why "different models per task" rarely happens: no assigned roles, no `role` field.

| # | Change | Where |
|---|---|---|
| 5.1 | Role assignments exist by default. Read first where a draft's `defaults.helperModels` comes from (`client/src/lib/actions/draft.ts:296`); the project row has no such column today. Proposed: `projects.default_helper_models`, written through `PATCH /api/projects/:id/defaults` like the pair. **A schema push, which takes no backup.** | `server/src/db/schema.ts`, `server/src/projects.ts`, client defaults |
| 5.2 | `agent_list` shows a catalog (`step-models.md` Phase 1): per model its label, a short description, context, price and efforts, and the own pair's roles with their model and effort. | `server/src/workflows/step.ts:169`, `server/src/agents-mcp.ts` |
| 5.3 | The tool text says: prefer a role on your own pair; name a `model` only from the catalog. | `server/src/agents-mcp.ts`, `server/src/workflows/manual.ts` |

Tests: `server:test:task-agent` (pairs shape), `server:test:workflow-routes`.

## Phase 6: step start (engine, M, measure first)

`agent-speed.md` C3 as written: split the 8.5-14.5 s into spawn, `initialize` and MCP connect
(Phase 0 has the number), then warm a step's process when its dependencies are running, claimed
only on a byte-identical spec. If MCP connect dominates, connect the servers in parallel instead.

## Delivery order

| Phase | Size | Depends on | Answers |
|---|---|---|---|
| 0 | S | none | the before number |
| 1 | S | owner sign-off for 1.2 | prompt weight, noise |
| 2 | M | none | model per task, on steps too |
| 3 | M | 2 | effort per task |
| 4 | M | none (4.4's cap is v3 1.5's number) | re-research, shared context |
| 5 | S-M | 2, 3 | the model can choose |
| 6 | M | 0 | start latency |

2 and 4 are independent and can go side by side. **Done means**: the five Phase 0 prompts re-run
with fewer tool calls before the first write, a lower thinking share on the mechanical ones, and
no `suggest-*` fence in any child reply.

## Risks

- **A stale snapshot.** An inlined file the parent edits after launch is wrong in the child.
  Mitigation: the preamble states the launch time, and a writer step should be handed paths over
  the cap rule's "read this first" rather than contents it will change.
- **A low effort that costs a redo.** A shallow answer the parent repeats is slower than `medium`.
  Mitigation: inheritance stays the default, and Phase 0's prompts are re-run after Phase 3.
- **A wrong finding handed on.** `fromRuns` passes a report as fact. Mitigation: it is explicit
  per call, and the head asks for `file:line`, which makes a claim checkable.
- **Role effort values differ per model.** A role moved to another model may hold an effort that
  model lacks. Mitigation: 3.3 refuses at launch with the list, and the picker clears the effort
  when the model changes.
- **`db:push` in 5.1** takes no backup. Back up first, and declare nothing it would drop.

## Decisions taken here

| Question | From | Answer |
|---|---|---|
| Default effort for a step that names none | `agent-speed.md` Q1 | Keep the parent's. Roles lower it. |
| File contents or paths | `agent-tool-v2.md` Q2 | Inline under the caps, paths above them. |
| Shared notes for siblings | new | No. Explicit `fromRuns` only. |
| Fork the parent's conversation into a child | new | No. It hands a child the parent's whole context on the same pair only. |
| Role effort now or wait for worker types | `agents-mcp-v3.md` Phase 3 | Now. A type later sets the same fields as defaults. |

## Open questions

1. **1.2**: may the merged rules text replace `AGENT.md` and `CLAUDE.md` become the symlink, after
   the report on the 12 leads?
2. **Effort default**: confirm inheritance stays, or should an unattended step default to `low`?
3. **4.3 caps**: 12 files, 12 KB, 48 KB are proposals; Phase 0's numbers may move them.
4. **5.1**: a project-level default for role assignments, or seed every new thread from the
   install's last pick?

## Not in this plan

Coalesced notifications and bounded results (`agents-mcp-v3.md` 1.1, 1.5), worker types (Phase
3), messaging a running child (2.1), forking a child (2.4), the manual's description diet (Phase
7), and the thinking cap (`agent-speed.md` B3). Each speeds a run up; none is about what a worker
knows or what it runs on.
