# Execution Resilience Plan: Subagents, Background Tasks, Pause/Resume & Workflows

## Overview

This plan addresses the structural gaps identified in the audit of subagents, background tasks, pause/resume, and workflows across `server/` and `client/`.

## Phase 1: Parentless Workflow Runs

- **Goal**: Allow `WorkflowEngine.start` to run without a parent `Session`, owned directly by a `Project`.
- **Files**:
  - `server/src/workflows/engine.ts`
  - `server/src/workflows/routes.ts` (currently throws `not implemented` at line 494/510)
  - `server/src/db/schema.ts` (ensure `wf_runs` supports nullable `sessionId` with `projectId`)
- **Tasks**:
  - Make `sessionId` optional in `WorkflowEngine.start` and `WorkflowEngine.launch` when `projectId` is provided.
  - Resolve project defaults (`profileId`, `agentId`, `modelId`, `personaId`) when no parent session exists.
  - Surface project-owned runs in the Automations / Project UI.

## Phase 2: Durable `backgroundActive`

- **Goal**: Preserve `backgroundActive` state across server restarts and hosted sandbox adoptions.
- **Files**:
  - `server/src/db/schema.ts` (`sessions` table)
  - `server/src/acp-bridge.ts`
  - `server/src/workflows/engine.ts`
  - `client/src/lib/thread/statuses.ts`
- **Tasks**:
  - Persist `backgroundActive` (or active background run/task markers) on the `sessions` row when toggled on/off.
  - Clear stale `backgroundActive` flags on boot if no matching live workflow run or adopted process owns them.
  - Keep `caught_up` and `SessionMeta.backgroundActive` in sync with the persisted state.

## Phase 3: Pause & Error-Hold Resilience

- **Goal**: Improve mid-turn pause coverage and allow recoverable error holds in workflows.
- **Files**:
  - `server/src/acp-bridge.ts`
  - `server/src/pause-hooks.ts`
  - `server/src/workflows/step.ts`
  - `client/src/components/composer/activity-line.tsx`
- **Tasks**:
  - Add an optional `holdOnErrorTimeoutMs` / escalation policy for workflow steps instead of unconditionally disabling `holdOnError`.
  - Evaluate ACP-level or process-signal pause fallbacks for runtimes that do not implement `_daedalus/session/pause` or `pauseVia: "acp-meta"`.
  - Ensure UI clearly communicates when a runtime does not support mid-turn pause.

## Phase 4: Subagent Resume & UI Polish

- **Goal**: Make subagent resumption transparent when incomplete steps are discarded and ensure strict transcript tree filtering.
- **Files**:
  - `server/src/agents-mcp.ts` (`agent_message`)
  - `server/src/subagent-update.ts`
  - `client/src/components/step-row.tsx`
  - `client/src/components/workflow-run.tsx`
- **Tasks**:
  - Return a structured notice in `agent_message` when resuming a child whose last incomplete tool step was discarded.
  - Audit all `thread.items` consumers in `client/src/` to ensure `parentId` items are consistently filtered out of top-level views.
