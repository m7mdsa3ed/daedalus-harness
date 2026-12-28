/**
 * The wire contract between a client build and a server build.
 *
 * Both halves compile this file in — the client through the `@daedalus/compat`
 * alias, like `delivery.ts` — so each build freezes the values it was cut
 * with, and a client and a server from different commits can compare them at
 * runtime. One file is what keeps the two sides from disagreeing about the
 * same number.
 *
 * - `API` moves on a **breaking** wire change only (a route or field removed or
 *   reshaped, an event whose meaning changed). Expand, migrate, contract: the
 *   client learns to read both shapes first, then the server bumps `API`, and a
 *   later release drops the old reader and raises `MIN_SERVER_API`.
 * - An **additive** change (a new route, an optional field, a new event kind)
 *   is a `FEATURES` entry, never a bump. The client gates on the name.
 * - Semver (`meta.ts`) is for people and the changelog; nothing compares it.
 *
 * A server older than this file sends no `api` at all, and that reads as 0.
 */

/** The wire contract this build speaks.
    2: `/api/routines/*` and the `/api/scheduled` alias are removed (routines
    became signals); the `automations` invalidate hint is no longer sent. */
export const API = 2;

/** The oldest server this client build still drives. Raising it is a release
    note: it is the moment an outdated server stops being usable. */
export const MIN_SERVER_API = 0;

/** The oldest client this server build still serves. Clients block
    themselves; the server says the number and refuses nothing. */
export const MIN_CLIENT_API = 0;

/** What this server can do beyond the API baseline. Everything that existed
    when versioning began is the baseline and is not listed. */
export const FEATURES = [
  /** `_daedalus/model_call` updates, `session_config.callsVia`,
      `GET /api/sessions/:id/calls` and `GET /api/usage/calls`. */
  "modelCalls",
  /** `@kind:ref` mentions: `POST /api/mentions/context` expands a message's
      typed references into a `<context>` block (`mentions/expand.ts`). */
  "mentionKinds",
  /** The one `agent` MCP server replaces `ask_agent` and the `workflow` server:
      every way of handing work to another worker is one `agent` tool, and a
      run's kind travels in its answer rather than in which tool was called.
      The client's subagent reader tells the two families apart by the MCP
      server prefix (`mcp__agents__agent`), which a server from before this
      never sent — its launch tool was `ask_agent` — so an old journal cannot be
      misread either. This name is what a later reader gates on instead of that
      inference. */
  "agentTool",
  /** Logging an agent in from the app: `AgentStatus.login`/`authenticated`,
      `POST /api/agents/:id/login` (a setup terminal) and
      `POST /api/agents/:id/authenticate` (NDJSON, device code). */
  "agentLogin",
  /** Warming a draft's agent: `POST /api/prewarm` and
      `DELETE /api/prewarm/:id` (`routes/prewarm.ts`, `prewarm.ts`). With this
      name the client may ask for a draft's agent to be started early, behind
      the keystrokes, so its first message resumes at `session/new` instead of
      paying the whole cold start. **The draft still creates no row and sends no
      prompt** — nothing is journaled and no token is spent — and both routes
      answer `{ ok }` whatever happens, so a client that cannot warm (a hosted
      sandbox answers `false`) sends exactly as it always did. */
  "draftPrewarm",
  /** A new thread's first message may pick its persona (`classify/persona.ts`,
      in `POST /api/sessions`), said as an ordinary `Persona` config notice, and
      `ProjectDefaults.classifyPersona` turns it off per project. */
  "personaClassify",
  /** `GET /api/decision/persona/prompt`: the body the persona classifier sends
      its decision model, for Settings › AI to show. */
  "personaPrompt",
  /** A new thread's first message is classified on one pipeline
      (`classify/pipeline.ts`): the persona and, out of the profile's
      `ModelDef.routable` models, the model it spawns on, in one decision call,
      said as `Persona`/`Model` notices. `POST /api/classify` and
      `DELETE /api/classify/:id` ask it ahead of the send, on a pause in typing,
      and `POST /api/sessions` reads that answer (`handPicked` names the picks
      the reader made); `GET/PUT /api/decision/model` are the model question's
      thresholds, `GET /api/decision/prompt` both questions' bodies, and
      `ProjectDefaults.classifyModel` turns routing off per project. */
  "classifyAhead",
  /** The pipeline's third question (`classify/project.ts`): `POST
      /api/classify` answers a `key`, and `GET /api/classify/:id/project?key=`
      reads the project the draft's words read as belonging to — a suggestion
      the composer draws as a chip and the send never applies.
      `GET/PUT /api/decision/project` are its thresholds; `handPicked` may name
      `project`, and `config.classifyProject: false` turns it off. */
  "projectSuggest",
  /** `GET/PUT /api/decision/routing`: each first-message question (`persona`,
      `model`, `project`) may name its own decision model — null is auto, the
      decision lane's — and `combine` says whether questions on the same model
      share one call (default) or are asked one per call. */
  "decisionRouting",
  /** `AgentStatus.auth`: the agent's own answer to ACP `auth/status` (an
      `AuthState` and the accounts it holds, display only), read by the status
      probe when `initialize` advertises `agentCapabilities.auth.status`. The
      CLI reading stays the fallback and `authenticated` is still said. */
  "agentAuthStatus",
  /** `POST /api/sessions/importable` takes `archived` (`exclude` by default,
      `include` or `only`) and each row says `archived` where the runtime
      advertises `sessionCapabilities.archive`; `SessionListing.archive` says
      whether it did. Trashing a thread sends the runtime `session/archive`
      for its session, best effort, and restoring sends `session/unarchive`. */
  "sessionArchive",
  /** `subagent_update.cwd` and `.additionalDirectories` on the wire: where the
      runtime placed a child (the RFD's own keys; the draft `SubagentSpawned`
      type declares the same two for old journals and the older-adapter
      translation). Absent means the child inherits its parent's. */
  "subagentCwd",
  /** The browser panel: `GET /api/browser/status`, `GET/POST
      /api/projects/:id/browser/tabs`, `DELETE …/browser/tabs/:tabId` and the
      `/browser` viewer socket (`browser-protocol.ts`). Present does not mean a
      Chrome is installed; the status route says that. */
  "browserPanel",
  /** `builtin:browser` (chrome-devtools-mcp on the project's Chrome, through
      the `/cdp` relay since `browserCdp`; the harness's own tools before) and
      the live-only `browser_activity` thread event that opens a thread's
      browser panel. */
  "browserMcp",
  /** The server-wide `/events` socket (`server-events.ts`, `ServerEvent` in
      protocol.ts): a `hello` snapshot of every listed thread's status, then
      absolute `thread_status`/`thread_gone` frames and `invalidate` hints
      for the list, the pending inbox, the git summary and
      workflow runs. A client without this name keeps its polls. */
  "serverEvents",
  /** `_session/goal`: `session_config.goalActions`, the `goal` command and event, `caught_up.goal`. */
  "sessionGoal",
  /** `prompt.steerDelayMs`: a steer's undo window is the sender's (0..60s,
      0 steers at once) instead of always `STEER_UNDO_MS`. */
  "steerDelay",
  /** `GET /api/acp-registry`, `POST /api/agents {registryId, install?}` and
      `DELETE /api/agents/:id`: browsing the ACP Agent Registry and adding or
      removing a runtime it lists (`acp-registry.ts`). */
  "acpRegistry",
  /** `POST /api/sessions/:id/steps`: the person launches the `agent` tool's
      one-step run from a click (a suggested ask's "Ask now"), with the
      loopback's `/steps` body and the thread's `askProfiles` applied. */
  "directAsk",
  /** `steerDelayMs` on `POST /api/sessions/:id/config`: a staged change a
      running turn can take steers itself in after that window, said as
      `staged_config.steerAt` / `caught_up.stagedSteerAt`. */
  "stagedSteer",
  /** The `/cdp/<key>/<sessionId>` relay to the project's Chrome
      (browser-cdp.ts), for chrome-devtools-mcp: activity on the panel, input
      in the tab queue, `Input.*` refused while the thread is paused. */
  "browserCdp",
  /** The `/browser-host?projectId=&token=` socket (browser-hosts.ts): a
      desktop app claims a project's browser for its native view, and the
      `/cdp` relay sends agents there while the claim holds. */
  "browserNative",
  /** `{t:"claim", state:"held"|"waiting", sessions?}` on the host socket and
      the host's `{t:"take"}`: a claim made while an agent is mid-turn on the
      project's browser waits for that turn instead of moving the agent. */
  "browserClaimDefer",
  /** `/events?browserHost=1`: a desktop app says it can host a project's
      browser, and while one is connected the `/cdp` relay opens the thread's
      panel (`browser_activity` with `tabId: null`) and waits briefly for its
      claim before launching the server's headless Chrome. */
  "browserHostWait",
  /** Stored web-search backends: `GET/POST /api/search-providers`,
      `PUT/DELETE /api/search-providers/:id`, `…/:id/check` and
      `/api/search-providers/kinds`, plus `searchProviders` in a backup
      bundle. Before this a server had one backend in `data/config.json`; the
      MCP tools, their names and their env contract are unchanged, so a client
      without this name simply has no page to configure them on. */
  "searchProviders",
  /** The transcription side lane: `kind: "transcription"` / wire
      `openai-transcriptions` or `gemini-interactions` on a profile's models, the lane's choice on
      `GET/PUT/DELETE /api/transcription`, and its call `POST /api/transcribe`
      (raw audio body, `?language=`, `?profileId=&model=` for a candidate)
      plus `POST /api/transcribe/check`. A client without it keeps the
      browser's own recogniser as the only voice note. */
  "transcription",
  /** The Signals engine (`signals/`): `/api/signals/*` (definitions, runs,
      asks, events, resources, notifications), the `/sg/<signal>/<trigger>`
      webhook door, the `signals_*` harness ops and the `signals` invalidate
      hint. A client without it shows no Signals page. */
  "signals",
  /** The harness raises its own events into Signals (`thread.*`,
      `pending.asked`, `git.head_moved`, `board.*`)
      and threads an Agent turn step spawns get the `builtin:signals` MCP server
      (`emit_event`, `plan_job`). */
  "signalEvents",
  /** The Signals builder: `GET /api/signals/node-types` and `/catalog`,
      `POST /api/signals/edits/apply`, `/:id/simulate` and templates. */
  "signalBuilder",
  /** Saved simulation scenarios per signal: `GET/POST /api/signals/:id/simulations`,
      `PATCH/DELETE …/simulations/:simId` and `POST …/simulations/generate` (an AI-drafted
      one), plus `signalSimulations` in a backup bundle. Without it the Simulate panel
      has no scenario picker. */
  "signalSimulations",
  /** A scenario scripts each step and its own start: `setup` on a saved scenario
      (`startAt`, `subject`, `state`, `entry`, `startEvent`, `maxDays`, `events`),
      `state` on `POST /api/signals/:id/simulate`, `visits` (a step's input, or a
      port and output it leaves with instead of running) and answers for waiting
      steps in `script.nodes`, `input`/`scripted` on each simulated step, and
      `POST …/simulations/:simId/run`. Templates list `scenarios` and `requires`.
      Without it the Simulate panel keeps its JSON overrides box. */
  "signalStepScripts",
  /** A signal's definition carries `sections` and a step a `section`: named parts the
      builder frames on the canvas, groups in the outline and focuses. A server without
      it drops them on save, so the Sections editor and a step's Section pick are not
      drawn; a definition that has them is still read. */
  "signalSections",
  /** A saved scenario may say what must come out of its run: `setup.expect` (strict, so an
      unknown key is a 400) and `POST /api/signals/:id/simulations/:simId/run` answers
      `checks: [{ label, ok, expected?, actual? }]` beside the run when it has one. A client
      without it shows the run alone; a server without it drops `expect` on save. */
  "signalScenarioChecks",
  /** A simulation can be walked (signals/simulate.ts `drive`): `POST /api/signals/:id/simulate`
      takes `drive: { answers, steps?, skipSteps? }` and `scenario: { input, setup, overrides }` and
      answers `question` / `answered` / `answers` (and `checks` for a scenario run that ended);
      `POST …/simulate/save-walk` saves a walk as a scenario and says whether it `reproduces`;
      `POST/GET/DELETE …/simulate/live[/:jobId]` runs the effect a walk stopped at for real as a
      job; `POST …/simulate/suggest` drafts the start input, the start event's payload or an answer.
      Without it the Simulate panel runs whole scenarios only. */
  "signalSimulationWalk",
  /** A real run becomes a scenario: `POST /api/signals/runs/:runId/scenario { name, description?,
      expect? }` pins its effect steps to what they gave, saves it to the signal's scenarios and
      answers `{ simulation, notes, checks, reproduces }`. The `started` timeline entry carries the
      start `event` for it. Without it the run page offers no "Save as scenario". */
  "signalScenarioFromRun",
  /** Simulation runs are kept: `POST /api/signals/:id/simulate` takes `save: { scenarioId?, scenarioName? }`
      and answers `runId` beside the result; `GET /api/signals/:id/simulation-runs` lists them
      newest first (no results), `.../:runId` answers one with its whole result and `DELETE`
      removes it. The newest 30 per signal are kept. Without it the Runs panel has no
      Simulations filter and a run is gone when the panel is. */
  "signalSimulationRuns",
  /** The voice assistant (docs/plans/voice-assistant.md): the `assistant`
      helper on `/api/helpers/assistant/sessions`, its lane on
      `GET/PUT/DELETE /api/assistant-model`, and the approval door every
      helper turn now has, `POST /api/helper-sessions/:sid/approve`, answering
      the transient `data-approval` parts a gated tool call streams, and the
      client round trip `POST /api/helper-sessions/:sid/tool-result` answering
      the transient `data-client-call` parts a client-side tool streams. */
  "assistant",
  /** Thread tags (docs/thread-tags.md): the `thread_tags` vocabulary on
      `GET/POST /api/thread-tags` + `PUT/DELETE /api/thread-tags/:id`,
      `tagIds` (stored + derived) and `closedAt` on every session row,
      `tags`/`closed` on `PATCH /api/sessions/:id`, the `closed` set on
      `GET /api/sessions/page`, and `threadTags` in a backup bundle. Without
      it a client keeps drawing `deletedAt`/`hiddenAt` directly and has no
      tag surface at all. */
  "threadTags",
  /** The `shells` thread event and `caught_up.shells`: the shell commands
      the agent left running in the background, each with its newest output
      (`BackgroundShell`). Without it a client only knows `background`. */
  "backgroundShells",
  /** A started thread's row carries `configChoices` — its own agent selectors
      as the agent last confirmed them, the same map `sessions.config_choices`
      persists and a revive replays. A menu with no live process to ask reads
      them off the row rather than borrowing another thread's last pick from
      the shared option store. Absent on an older server, which falls back to
      the shared set as before. */
  "sessionConfigChoices",
  /** A file the transcript names **outside** the project opens in the Preview
      panel: `GET /api/projects/:id/file-outside`, `/file-outside-stat` and
      `/file-outside-raw`, which take an absolute (or `~/`) path and are
      **read-only** — nothing outside the project is writable through the
      project's routes. Without this name an outside path stays plain text,
      because the open could only fail. */
  "previewOutside",
  /** A thread's plan on the task board (`plan-board.ts`): `GET/PUT
      /api/sessions/:id/plan`, `…/plan/step` and `…/plan/notes`, the `plan`
      built-in MCP server (`builtin:plan`: `plan_get`, `plan_set`, `plan_step`,
      `plan_note`) and `ChecklistItem.status` (`in_progress`) on a task. Without
      this name a task's checklist is two-state and a thread has no plan to draw. */
  "planBoard",
  /** Sub-steps, one level: `ChecklistItem.parentId` on a task and
      `todos[].steps` on a thread's plan (`plan_step` takes `sub`). */
  "planSubsteps",
  /** A settable journal retention window: `GET/PUT
      /api/settings/journal-retention` (days, -1 disables the sweep) and the
      Settings › Retention section. Without this name the sweep still runs on
      the deployment's `sessionJournalRetentionDays`, and no page offers to
      change it. */
  "journalRetention",
  /** App scaffolding templates (`project-templates.ts`):
      `GET /api/project-templates` and `POST /api/projects` taking a `template`
      id to write into the new project's directory. Without this name the
      new-project form draws no template picker and creates a plain directory. */
  "projectTemplates",
  /** `GET /api/image?url=`: a picture from another site as a `data:` URL, for a
      client that draws on a canvas and so has to read its bytes. */
  "imageProxy",
  /** A thread's own inbox (`thread-inbox.ts`): `GET/POST
      /api/sessions/:id/inbox`, the `inbox` built-in MCP server
      (`builtin:inbox`: `inbox_post`) and the notification source `inbox`.
      Without this name Settings does not offer to add the server. */
  "threadInbox",
  /** A thread opens on its newest part: `window=1` on `/ws` and on
      `GET /api/sessions/:id/replay` answers a fresh attach with the end of the
      log and `attached.window`, and `GET /api/sessions/:id/earlier?before=` is
      the page before it, reaching back to `through=` when that is named
      (`session-window.ts`). A client that does not ask is
      sent the whole log, as before. */
  "threadWindow",
  /** The `background_command` thread command: a person moves the command of a
      running tool call to the background. Without this name the button is not
      drawn, whatever the agent marks its calls with. */
  "backgroundCommand",
  /** `GET /api/usage/timeline`: the model-call ledger's sums per hour or day and
      group. Without this name a client has `/api/usage/calls` totals only. */
  "usageTimeline",
  /** `?under=` on `GET /api/projects/:id/files/search`, `…/files/grep` and
      `…/watch`: start at a folder of the project, which is how a panel beside
      an isolated thread searches and follows that thread's checkout. A server
      without this name ignores it and answers for the whole project. */
  "folderScope",
  /** `GET /api/projects/:id/file-download?path=`: a file of any kind and size
      up to 256 MB, a folder as a zip, and with `&rev=` a file as a commit had
      it. Without this name the client offers no download. */
  "fileDownload",
  /** `android` on `GET /api/push/config`: the Firebase app the Android client
      registers with, when `fcm.android` is configured. Absent, it registers
      nothing and says so in Settings. */
  "androidPush",
  /** `liveCard` on `GET /api/push/config` and `live: true` on `POST /api/push/register`: this phone is sent the live card
      (`live-card.ts`), what is at work now, for One UI's Now Bar. Without this
      name the key is ignored and only alerts come. */
  "liveCard",
  /** Performance tests on a connected device (`perf-tests.ts`): a device opts in
      with `/events?perf=1&device=`, is sent `perf_run`, and answers on
      `/api/perf/runs/:id/report`. Without this name the setting is not drawn. */
  "perfTests",
  /** `/events` says `catalog` when a project, profile or agent row is written and
      `agentOptions` when what an agent offers may have changed, and an options
      answer lists the models its sweep did not reach (`unswept`). Without this
      name a client re-reads those lists on its own clock. */
  "catalogEvents",
  /** `ProjectDefaults.helperModels` is stored: the roles a new thread in the
      project starts with. Without this name the key is dropped on the way in. */
  "projectHelperModels",
  /** `queued` on a session row and on `/events` statuses: how many messages wait
      in the thread's queue, held steers included. Absent reads as none. */
  "threadQueued",
  /** A command that has held its turn for a minute is put to the decision model,
      and a yes is said as the live `background_suggestion` thread event, or as a
      notification when nobody watches. `GET/PUT /api/decision/long-commands`
      (`{enabled, afterMs}`) is its switch and how long that minute is; without this name the setting is not drawn. */
  "longCommandAdvice",
  /** `GET/PUT /api/decision/images` (`{enabled}`, off by default): a first
      message's images are made small and shown to a decision model whose row and
      wire both read them, and one with few words or none is then asked about.
      A decision choice says `images: true` when its model is such a one, and
      `fetch-models` answers the decision models OpenRouter and Google list,
      with their kind, wire and modalities. */
  "decisionImages",
  /** `group` on an added MCP server: the heading it is listed under. Absent on a
      save keeps the stored one, "" clears it. Without this name it is dropped. */
  "mcpGroups",
  /** Speaking with the assistant live: model kind `realtime` (wires `gemini-live`,
      `openai-realtime`), the lane's choice on `GET/PUT/DELETE /api/assistant-live`,
      its voice on `GET/PUT /api/assistant-live/voice`, and the `/assistant-live`
      socket (`helpers/assistant-live.ts`). Without this name, or with no model on
      the lane, the assistant records, transcribes and answers in text. */
  "assistantLive",
  /** `POST /api/sessions/:id/message` and `/stop`: a thread is spoken to and
      stopped with no socket on it. */
  "threadMessage",
  /** Where a thread's agent is in a browser is state: `caught_up.browser` and the
      absolute `browser_tab` event, on a child's parent too. With it, a `/ws`
      socket may say `browserHost=1`: this device can host the project's browser,
      and the `/cdp` relay asks a thread's own such peer for a claim instead of
      waiting on a desktop app that does not have the thread open. A viewer socket
      is told `desktop` when an app holds the browser. */
  "threadBrowser",
  /** Speech-to-text models that run on the server itself: the virtual profile
      `builtin:local-speech` among the transcription lane's candidates, started by
      the first recording. `GET /api/local-speech` says what each is doing, and
      `POST /api/local-speech/:id/start` and `/stop` do it by hand. */
  "localSpeech",
] as const;

export type Feature = (typeof FEATURES)[number];
