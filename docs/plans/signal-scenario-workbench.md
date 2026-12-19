# Plan: the scenario workbench in the Simulate panel

Status: **phase 1 is half built, phase 4's server half is built, the rest is plan.** Done: `expect` in the scenario setup (strict), `matches`, `checkScenario`, `checks` on the run route, feature `signalScenarioChecks`, and the shipped SDR scenarios carry expectations that `template-scenarios.test.ts` runs through `checkScenario` (`docs/signals.md` "Simulation and scenarios"). Not done: `scenarioWarnings`, strict parsing of the rest of the setup, the client's Expectations fold and Checks list, and everything in phases 2-5. Source of the features: the Mawared workflow engine
(`social-live-agent/ai-agent-server/src/workflows/scenario.ts`, `simulate.ts`, and
`ai-agent-web/src/components/workflows/{SimulatePanel,ScenarioSimulation,ScenarioSteps,sim-results}.tsx`,
`scenario-workspace.ts`, `scenario-steps.ts`, `sim-scenarios.ts`). Design: `docs/signals.md`
"Simulation and scenarios".

## Where we are

A scenario today is `signal_simulations`: `name`, `description`, `input`, `overrides` (the script's
`nodes`: `results` / `error` / `visits` per step) and `setup` (`startAt`, `subject`, `state`,
`entry`, `startEvent`, `maxDays`, `events`), run by `POST /api/signals/:id/simulations/:simId/run`
(`scenarioRun` in `signals/scenarios.ts` turns it into a `SimulationInput`). The panel edits it as
forms (`scenario.ts` pure half, `ScenarioEditor.tsx`) behind the `signalStepScripts` feature.

What the workflow engine's scenario has and this does not:

| Feature | Workflow engine | Here |
|---|---|---|
| Expectations and checks | `expect` (status, outcome, result, state, visits, skips, per-step port/output/visits, tools, messages, notifications); a run answers `checks: [{ label, ok, expected, actual }]` | none: a scenario only drives a run |
| Runs alongside | `others: [{ subject, input?, payload?, state?, at? }]` | none |
| Outside-world mocks | `mocks.tools`: rules `{ tool, match: <subset of args>, result \| results \| error }`, first match wins | `script.tools` by `server.tool`, no argument matching |
| Strict format | `z.strictObject` everywhere; an unknown key is a 400 with its path; save returns `warnings` for a step that does not exist | `z.object` (unknown keys dropped silently) |
| Shipped scenarios | per workflow slug, read-only in the picker, each run in CI against its own `expect` | templates carry `scenarios` and install copies them in as editable saved rows; `template-scenarios.test.ts` runs them with hand-written asserts, not `expect` |
| Import / export | JSON file in and out, server refusal shown with its path | none |
| Drive step by step | `drive.answers`: the run halts at the first unanswered effect and returns `question` | none |
| Suggest | `POST /:id/simulate/suggest`: a model drafts the start input, the event payload or the answer to a question | `POST .../simulations/generate` drafts a whole scenario only |
| Workbench UI | picker, steps rows, per-visit editor, *Use as input* / *Pin this output*, *Load steps from...*, folds, canvas badges | the form editor in `ScenarioEditor.tsx` |

## Principles

- **One format, one parser.** `scenarioSetupSchema` is already the strict-able source; extend it
  rather than adding a second shape. `setup` is a `jsonb` column, so `others`, `mocks` and `expect`
  live inside it: **no `db:push`** (which takes no backup) is needed for phases 1-3.
- **Additive, gated, never a bump.** Each phase is a `FEATURES` entry read with `useFeature`
  (`signalScenarioChecks`, `signalScenarioDrive`, `signalScenarioShipped`). A client without it keeps
  the current editor; a server without it ignores the keys it does not know (never errors).
- **Reuse the engine.** `simulate()` already runs the real runtime; `others`, `drive` and `mocks` are
  adapters around the same `RuntimeAdapters`, as in the workflow engine.

## Phases

### 1. Checks and a strict format (server first, smallest useful slice)

Server:
- `signals/scenarios.ts`: add `expect` to `scenarioSetupSchema` (`status`, `outcome`, `result`,
  `state`, `visits`, `skips`, `steps`, `tools`, `messages`, `notifications`), `matches()` (subset match,
  dotted keys, `"*"`), and `checkScenario(scenario, result, tz): ScenarioCheck[]`. Port from
  `scenario.ts` lines ~244-260 and ~398-464; drop `calls` / `numbers` (phone-specific) and map
  `messages` to our agent turns (`SimulationResult.turns`).
- Make the format strict: `z.strictObject`, and `scenarioProblems(zodError)` returning
  `[{ path, message }]`. The routes answer 400 `{ error, details }` (the shape the client already
  parses). This is a behaviour change for saved rows with stray keys: **read leniently, write
  strictly** (parse old rows with `.loose()`, validate on save).
- `scenarioWarnings(scenario, { definition, subflows })`: a step key naming no step, a pinned port the
  step does not have (with the visit's `input.config` laid over), an unknown trigger. Returned beside
  the saved row as `warnings`, never refusing the save.
- `POST .../simulations/:simId/run` and `POST /:id/simulate` with a `scenario` body answer
  `{ ...result, checks }`.

Client:
- `scenario.ts`: types for `expect` and `ScenarioCheck`; `tidySetup` keeps `expect`.
- `ScenarioEditor.tsx`: an **Expectations** fold (status / outcome pick from the draft's End steps;
  per-step rows reuse the step list) and a **Checks** list under the result (pass/fail chips, expected
  versus actual).

Tests: `test/signals/scenario-checks.test.ts` (matching rules, each expectation kind, strict-format
paths, warnings); extend `scenario.check.mjs`.

### 2. Runs alongside, mocks, shipped scenarios

Server:
- `others`: `SimulationInput.others?: OtherRun[]`, started in list order through the same trigger or
  entry (port `simulate.ts` "others" handling; `SimulationResult.others`, `SimulationStep.other`).
- `mocks.tools`: rules with `match` in `SimulationScript.tools` resolution (first match wins; the
  existing `server.tool` map stays as the fallback). `mocks.replies` / `ai` stay the existing lists.
- Shipped scenarios: templates already carry `scenarios` (`SignalTemplate.scenarios`), and install
  copies them into `signal_simulations`. Keep that, and give them `expect`: `template-scenarios.test.ts`
  then asserts through `checkScenario` instead of its hand-written checks, so a template scenario is
  the regression test and the example in one. Decision for phase 2: also list a template's scenarios
  **read-only** for an installed signal (`id: "shipped:<slug of name>"`, 409 on edit/delete, *Save as
  copy* to change one) so they stay current with the template instead of drifting in the copy, as
  the workflow engine does. Skip that and phase 2 is only the `expect` upgrade.

Client:
- Folds for **Runs alongside** and **Outside world** (tool rules with a match editor).
- The picker marks template rows read-only if that decision is taken; *Save as copy* is then the only write.

### 3. Import / export and the workspace state

Client only (the server routes from phase 1 are enough):
- `scenario-workspace.ts` equivalent (`useScenarioWorkspace`): entries `shipped | saved | new`, dirty
  tracking, revert, rename, save as copy, delete; export to a `.json` file and import one (the 400's
  `details` shown with their paths, warnings beside the save).
- Replace the ad-hoc state in `SimulatePanel.tsx` with it; the panel shell stays.

### 4. Drive step by step and suggest

**Server: done.** `SimulationInput.drive` (`signals/simulate.ts`: kinds `step`, `tool`, `http`, `ai`,
`classify`, `reply`, `person`, `event`, `operation`; step questions with `steps`, `skipSteps`, `diverged`),
`scenario` on `POST /:id/simulate`, `POST /:id/simulate/save-walk` (`signals/walk.ts`), the live jobs
`POST|GET|DELETE /:id/simulate/live` (`signals/simLive.ts`), `POST /:id/simulate/suggest` (helper
`simulation-answer`), and beyond the plan a real run saved as a scenario,
`POST /api/signals/runs/:runId/scenario` (`signals/fromRun.ts`). Features `signalSimulationWalk` and
`signalScenarioFromRun`; tests `walk.test.ts` and `from-run.test.ts`; design in `docs/signals.md`
"Simulation and scenarios". The client half below is not built.

Server (as planned):
- `SimulationInput.drive?: { answers: DriveAnswer[] }`: each outside effect takes the next answer or
  halts the run with `question: { kind, node, request }` (replayed from the start with all answers, so
  undo is dropping one). Effects to cover: `tool`, `http`, `ai.classify`, `agent.run` (reply), `ask`,
  `wait.event`. Port from `simulate.ts` 126-250 and 420-610; drop the call kinds.
- `POST /api/signals/:id/simulate/suggest { target: "input" | "event" | "answer", ... }`: one
  `generateText` call on the lane the Simulate helper already uses (`signals/simulate` generate route
  is the prior art for the model and prompt plumbing), answering `{ value, reason }` or `{ error, reason }`.

Client:
- **Drive** mode: the run stops on a card; the panel shows the request and the answer editor, with
  *Suggest* filling it; *Undo* drops the last answer.
- *Suggest* beside the start input and the start event payload.

### 5. Steps workbench and canvas badges

Client only:
- `ScenarioSteps`: one row per step of the draft and of the signals it runs (`slug/stepId`), saying
  whether its input is set and whether its output is pinned; opens the per-visit editor (already in
  `ScenarioEditor`); after a run, *Use as input* and *Pin this output* copy what the step received or
  gave back into the scenario; *Load steps from...* merges another scenario's `overrides`.
- `WorkflowCanvas` `cardBadges` (map of step id to a small chip): a "simulated input" / "pinned
  output" badge on each affected card, and the Simulation section in `NodeInspector` editing the same
  entry. The card size does not change for the badge.

## Server changes in one list

`signals/scenarios.ts` (schema, `matches`, `checkScenario`, `scenarioProblems`, `scenarioWarnings`),
`signals/simulate.ts` (`others`, `mocks`, `drive`), `routes/signals.ts` (run/simulate answers
`checks` and `warnings`, 400 `details`, shipped listing, `simulate/suggest`), `signals/templates*.ts`
(scenarios gain `expect`), `compat.ts` (three features), `docs/signals.md`, tests above. No schema change.

## Client panels in one list

`ScenarioEditor` (Expectations, Runs alongside, Outside world folds; Checks result), a new
`ScenarioPicker` (workspace state, import/export, read-only template rows), `ScenarioSteps` (rows, per-visit editor reuse,
*Use as input* / *Pin*), `DrivePanel` (question, answer editor, Suggest, Undo), canvas `cardBadges`
and the inspector's Simulation section.

## Risks and decisions to take before phase 1

- **Strict format versus saved rows.** Making the schema strict could reject rows saved earlier. The
  plan reads leniently and writes strictly; confirm that is acceptable.
- **`messages` checks.** The workflow engine counts channel messages. Ours is agent turns and thread
  spawns; decide what an expectation on them means before porting (proposal: `turns: count | { count }`).
- **Shipped scenarios are content.** Converting the existing template scenarios to `expect` is the bulk
  of phase 2; start with the SDR templates, whose behaviour `template-scenarios.test.ts` already pins.
- **Drive replays from the start.** It is exact only for deterministic steps; the engine's seeded
  `ctx.random()` already makes `select` reproducible, but a step reading the wall clock would diverge.
