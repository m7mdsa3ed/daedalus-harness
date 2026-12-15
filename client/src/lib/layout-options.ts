/* ── Layout options ──
    How the app is *displayed* — not what it contains, and not anything the
    agent needs to know. Two scopes share the one store: the transcript's, and
    the interface's (the sidebar and the dock's tabs; which key is whose is
    `layout-settings.tsx`'s groups, not a prefix). They were three
    stores (this one, `ui.sidebarLayout`, `ui.sidebarView`) and the sidebar's
    sort and filter were the only reading preference that could not be searched,
    reset or found next to its siblings. The storage key is still
    `ui.viewOptions`, so nobody's saved switches are lost to a rename.
    Whether the sidebar is *open* is not an option but a state, and stays in
    `sidebar-layout.ts`: a toggle must not re-render every transcript row.

    The transcript half: how a transcript is displayed. Local to this device and **global**: one set of reading
    settings for every thread, persisted in localStorage, so a switch you flip
    once is how you read from then on. They were per-session once, which meant
    the same switch had to be found and flipped again in every thread — reading
    preferences are a property of the reader, not of the conversation.

    Adding an option:
      1. add the field to `LayoutOptions` and a value to `LAYOUT_DEFAULTS` — the
         interface is what types `layout-settings.tsx`, so a typo is a build
         error rather than a switch that does nothing. A choice of more than two
         also lists its values in `CHOICES`, which is what `pick` validates by;
      2. add an item to the right group in `GROUPS` in `layout-settings.tsx`
         (declarative — the page renders itself; a group's `scope` says which
         tab of Settings › Appearance draws it). A switch and a choice are the
         same kind of item, in one ordered list, and an option that only
         modifies another goes in that one's `children` — dimmed under a switch
         that is off. Which group is the design decision (the file's header
         lists them, one question each); an option that fits none of them is
         probably not a layout option;
      3. read it where the transcript renders, through `LayoutOptionsContext`
         (`useLayoutOptionsContext`), not by threading props. Deep components —
         diffs, tool panes — are the reason the context exists.

    Step 3 has one trap, and it has caught two of these already. Read the value
    during **render**. An option handed to a `useState` initialiser is read once
    and every later change is silently discarded, so the switch appears dead on
    everything already on screen and works only on rows that mount afterwards —
    which reads as "sometimes". If an option must seed component state, the
    component has to re-sync when the option itself changes; `StepRow`'s
    `openSetting` prop in `thread-items/rows.tsx` is the worked example, including
    why it watches the option rather than the derived value.

    CSS-only options are the cheap path and don't have that problem: set a data
    attribute on the transcript column (`data-density`, `data-wrap` on
    MessageScrollerContent) and write the rule in index.css. */
import { createContext, useContext, useSyncExternalStore } from "react"

import { createLocalStore } from "./local-store"
import { isStreamSpeed, type StreamSpeed } from "./stream-pace"
import { isBatchBurst, type BatchBurst } from "./tool-batches"
import type { StreamEffect } from "./stream-words"

/** When a folded subagent shows its latest steps under its row. A mode, not a
    count: the count is the tool run's own peek (`PEEK`), so a worker and a run
    read alike, and the question the reader actually has is *when* — a finished
    worker's line and report are its reading, the way a finished run's
    counting line is. */
export const SUBAGENT_PEEKS = ["off", "live", "always"] as const
export type SubagentPeek = (typeof SUBAGENT_PEEKS)[number]

export function isSubagentPeek(value: unknown): value is SubagentPeek {
  return SUBAGENT_PEEKS.some((peek) => peek === value)
}

/** How much of a thought drawn as a step is shown under its line, before it is
    opened (`thoughtStep`). A count, not a mode: the step shape already folds the
    reasoning behind a click, and the question is only how many lines of it are
    worth standing in the transcript unopened — the block shape answers the same
    question with its own fold, three lines of it. */
export const THOUGHT_PEEKS = ["off", "one", "three"] as const
export type ThoughtPeek = (typeof THOUGHT_PEEKS)[number]

export function isThoughtPeek(value: unknown): value is ThoughtPeek {
  return THOUGHT_PEEKS.some((peek) => peek === value)
}

/** The app shell's arrangement: which frame lays out the sidebar, the header
    and the dock (`lib/shell-layouts.ts` is the registry and holds the copy).
    The first is the default. */
/** How the composer is drawn: the two-row card, one slim bar with the
 *  controls beside the text, the text alone with controls on focus, a shell
 *  prompt, a detached capsule, the card with the scope strip kept over it on a
 *  started thread, or the card with the thread's readings in a line under it. */
export const COMPOSER_LAYOUTS = ["card", "strip"] as const
export type ComposerLayout = (typeof COMPOSER_LAYOUTS)[number]

/** What the composer wears while a turn runs. */
export const COMPOSER_RUN_EFFECTS = [
  "smoke",
  "orbit",
  "aurora",
  "spectrum",
  "embers",
  "sonar",
  "none",
] as const
export type ComposerRunEffect = (typeof COMPOSER_RUN_EFFECTS)[number]

/** Where the chosen effect is drawn while a turn runs: on the composer card,
 *  on a layer at the bottom of the screen, or both. orbit/sonar are card
 *  shapes and have no screen form, so screen falls back to the card for
 *  them (see SCREEN_RUN_EFFECTS in composer/run-effect.tsx). */
export const RUN_SCOPES = ["composer", "screen", "both"] as const
export type RunScope = (typeof RUN_SCOPES)[number]

/* Per-layout settings. Each key belongs to one layout and is named for it. */
export const COMPOSER_DENSITIES = ["compact", "default", "roomy"] as const
export type ComposerDensity = (typeof COMPOSER_DENSITIES)[number]
export const COMPOSER_CORNERS = ["square", "default", "round"] as const
export type ComposerCorner = (typeof COMPOSER_CORNERS)[number]
export const COMPOSER_TOOLS_AT = ["start", "end"] as const
export type ComposerToolsAt = (typeof COMPOSER_TOOLS_AT)[number]
export const COMPOSER_SEND_LABELS = ["auto", "always", "never"] as const
export type ComposerSendLabel = (typeof COMPOSER_SEND_LABELS)[number]
export const COMPOSER_ELEVATIONS = ["flat", "raised", "lifted"] as const
export type ComposerElevation = (typeof COMPOSER_ELEVATIONS)[number]
export const STRIP_ALIGNS = ["split", "start", "end"] as const
export type StripAlign = (typeof STRIP_ALIGNS)[number]
/** Strip: above the card (the scope row, tucked behind it) or below it (a
 *  quiet line under the box). */
export const STRIP_POSITIONS = ["above", "below"] as const
export type StripPosition = (typeof STRIP_POSITIONS)[number]

/** What a live answer's newest words look like as they land. */
export const STREAM_EFFECTS = [
  "sweep",
  "fade",
  "typewriter",
  "shimmer",
  "rise",
  "blur",
  "glow",
  "highlight",
  "wave",
  "none",
] as const

export const SHELL_LAYOUT_IDS = ["classic", "rail", "stage"] as const
export type ShellLayout = (typeof SHELL_LAYOUT_IDS)[number]

/* Each frame's own settings. A key belongs to one layout and is named for it
   (`classic*`, `rail*`, `stage*`); Settings draws them under the
   Layout picker only while that layout is the one picked. */
/** The rail's width: its column and the marks in it scale together. */
export const RAIL_SIZES = ["compact", "default", "large"] as const
export type RailSize = (typeof RAIL_SIZES)[number]
/** How wide Stage's navigator drawer opens. */
export const STAGE_NAV_WIDTHS = ["narrow", "default", "wide"] as const
export type StageNavWidth = (typeof STAGE_NAV_WIDTHS)[number]

/** The sidebar's arrangement, and how its list is read. Each tuple's first
    entry is its default; `CHOICES` is what stored values are checked against. */
export const SIDEBAR_VARIANTS = ["sidebar", "inset"] as const
export type SidebarVariant = (typeof SIDEBAR_VARIANTS)[number]
export const SIDEBAR_SORTS = ["recent", "created", "title", "project"] as const
export type SidebarSort = (typeof SIDEBAR_SORTS)[number]
/* `hidden` is deliberately not one of these: hiding a thread is not a way to
   read the list, it is a thing the list can be told to stop doing.
   `sidebarShowHidden` is that switch, and it adds the Hidden group under the
   list rather than swapping the list for it. */
export const SIDEBAR_FILTERS = ["all", "running", "waiting", "unread", "closed", "trash"] as const
export type SidebarFilter = (typeof SIDEBAR_FILTERS)[number]
/** Only threads with a turn inside the window. "Any" is no filter. */
export const SIDEBAR_WITHIN = ["any", "day", "week", "month"] as const
export type SidebarWithin = (typeof SIDEBAR_WITHIN)[number]
/** Which of a thread's sub threads (asks, workflow steps) are drawn under it.
    `active` keeps the ones that are running, waiting on you or failed — and the
    one you are looking at — so a finished fan-out stops taking rows. */
export const SIDEBAR_SUBS = ["all", "active", "off"] as const
export type SidebarSubs = (typeof SIDEBAR_SUBS)[number]
/** What a plain click on a place (a sidebar row, ⌘K, a link) does to the tabs.
    Every mode but `replace` first brings forward a tab already showing it.
    Then: `ask` (default) asks whether a *thread* takes the tab in front or a
    new one, with a "Remember" that picks `replace` or `newTab` for good;
    `switch` replaces the tab in front without asking; `replace` always
    replaces, even when another tab shows it; `newTab` opens at the end of
    the strip. A pinned tab is never replaced whichever is picked. */
export const TAB_NAVIGATIONS = ["ask", "switch", "replace", "newTab"] as const
export type TabNavigation = (typeof TAB_NAVIGATIONS)[number]
export const WITHIN_MS: Record<Exclude<SidebarWithin, "any">, number> = {
  day: 864e5,
  week: 7 * 864e5,
  month: 30 * 864e5,
}

export interface LayoutOptions {
  /** Wall-clock time beside each message and step. */
  showTimestamps: boolean
  /** Fold runs of consecutive tool calls into one expandable block
   *  (`groupToolRuns`). The thinking around the calls rides inside when it is
   *  drawn as a step (`thoughtStep`); the answer ends a run and is drawn where
   *  it arrived. */
  groupTools: boolean
  /** Prose the agent wrote between two calls of one stretch rides inside their
   *  group, in its place, instead of ending it (`groupToolRuns`). Off — the
   *  default — every sentence between two calls is a row of its own and a group
   *  on each side. The answer — prose nothing follows — is never folded either
   *  way. */
  groupNotes: boolean
  /** Fold consecutive steps that are the same step — four reads, three
   *  searches, a run of calls to one MCP server — into one row you can open
   *  (`groupSimilarRuns`), and leave every other step its own row. The lighter
   *  half of `groupTools`, which already does this inside each of its groups,
   *  so at the top level this is read only while that is off. Inside a script
   *  it is read either way (`foldScriptCalls`). */
  groupSimilar: boolean
  /** Keep the group the agent is still working in open. Off, it folds like a
   *  finished one and peeks its last few steps under the counting line. */
  openRunningGroup: boolean
  /** Fold the calls one model response sent together — the ones that ran side
   *  by side — into a marked group of their own inside the run, its mixed kinds
   *  folded by kind inside it (`groupToolRuns`). Off, the calls are plain rows
   *  of the run and nothing marks them. */
  parallelGroups: boolean
  /** Fold a run of consecutive `!` commands into one line you can open. */
  groupShellCommands: boolean
  /** Open every `!` command's output by default. Off, the row folds like a
   *  Bash step and a click opens it. */
  expandShellCommands: boolean
  /** The `!` commands you ran, and what they printed. Off, the rows are hidden —
      the command still ran and the journal still holds it, only the row is
      silent. This is the switch `answersOnly` deliberately does not cover: a
      `!` line is the reader's own act, not the agent's work. */
  showShellCommands: boolean
  /** Tighter vertical rhythm in the transcript. */
  compactDensity: boolean
  /** Pin to the newest content while the agent is streaming. */
  autoScroll: boolean
  /** Open a reasoning row while it streams. It folds once the step finishes;
   *  off, a thought stays on its title line while it streams. */
  showThinking: boolean
  /** Draw a thought the way a tool call is drawn — its own mark, "Thought for
   *  12s" as the title, the reasoning one click behind it — instead of the
   *  muted block that stands in the transcript. Off, thinking keeps that block:
   *  its duration over three lines of excerpt, and a thought joins no run: it
   *  ends the group it would have been part of, because a fold of step rows has
   *  no room for a card. */
  thoughtStep: boolean
  /** How many lines of a step-drawn thought stand under its line before it is
   *  opened (`ThoughtPeek`). Off — the default — the row is its clock and
   *  nothing else until it is clicked. Drawn only by the step shape: the block
   *  has its own fold, three lines of it. */
  thoughtPeek: ThoughtPeek
  /** Draw a thought at the height it is rather than in a capped box. On, a long
   *  reasoning block runs on and the transcript is what scrolls; off, the
   *  reading stops at a fraction of the panel and scrolls inside itself
   *  (`THOUGHT_MAX_H`), so the calls after it stay in reach. */
  thoughtFullHeight: boolean
  /** Soft-wrap long code and diff lines instead of scrolling. */
  codeWrap: boolean
  /** Wider transcript column. */
  wideTranscript: boolean
  /** Expand every tool call's input/output by default. */
  showToolDetails: boolean
  /** Open edit diffs by default. Off, edits can join grouped tool runs. */
  expandEdits: boolean
  /** When a folded subagent shows its latest steps without being opened. */
  subagentPeek: SubagentPeek
  /** The command, path or pattern under a tool row's description. Off, a step
   *  row says what the call *did* and leaves what it typed to the body. */
  showToolCommand: boolean
  /** The call as the agent sent it — input, output, content, `_meta` — as a
   *  JSON tree at the foot of every tool step's body. For checking what a
   *  runtime actually said, not for reading the work. */
  showRawToolData: boolean
  /** How close together calls with no step id must start to count as one
   *  parallel batch (`lib/tool-batches.ts`). A runtime that sends the id is
   *  never read by this. */
  batchBurst: BatchBurst
  /** Render file diffs side by side instead of unified. */
  splitDiffs: boolean
  /** Hide the workspace tab strips without closing panels or changing the saved layout. */
  hideWorkspaceTabs: boolean
  /** The second row of every dock tab (project and model, a page's section,
      a shell's directory). Off, the tab is one line and shorter. */
  showTabDetails: boolean
  /** What a click on a place does to the tabs (`TAB_NAVIGATIONS`). */
  tabNavigation: TabNavigation
  /** A toast when a clicked thread's tab came forward instead of a new copy,
      with "Open here too" for when a second copy was meant. */
  tabSwitchHint: boolean
  /** File every tab into a named tab group for its project, in each strip, as
   *  tabs open and move (`lib/workspace/tab-groups.ts`). A group made by hand
   *  is never touched. */
  autoGroupTabs: boolean
  /** Each tab's own mark at its leading edge (`PanelIcon`): a thread's agent —
   *  the same mark its sidebar row wears — a page's section, a terminal's kind.
   *  Off, a tab starts at its title. The key keeps its old name so a stored
   *  choice survives. */
  tabAgentIcon: boolean
  /** Bring a thread's Browser panel forward, on the agent's tab, the first
   *  time its agent drives the project browser (`browser_activity`). Off, the
   *  panel opens only when asked for. */
  browserAutoOpen: boolean
  /** Hairline rule above each user turn. */
  stepDividers: boolean
  /** Tick marks across the top of the composer, one per user turn, to jump between them. */
  turnRail: boolean
  /** Favicon strips: the pages a step saw and the ones the answer cited. */
  showSources: boolean
  /** Place grouped-tool and web-source strips on their heading row. */
  showToolSourcesOnFirstRow: boolean
  /** The setting-change rows (`Mode: Plan → Build`) — mode, model, effort,
      profile, agent, follow-ups, wherever in the thread they were
      changed. Off, a change still takes effect: the row is silent, not the
      switch. This switch is what makes reporting *every* change safe, and it
      is why the server no longer picks which ones are worth mentioning. */
  showConfigNotices: boolean
  /** The sentence under the thread's status line — what a wait, a stop or a
   *  failure means, and the line a long wait adds. Off, a status is its title
   *  alone: the buttons stay (a Retry is a door, not a description), and Copy
   *  still takes the whole report, which is why this can be off by default
   *  without losing the words. */
  showStatusDetail: boolean
  /** Queue rows sit above the composer, and each one is a message with its
      attachments — taller than the list they wait in. Collapsed, a message is
      its head row and one line of its words; the row's own chevron opens it,
      and the queue's header opens every row at once. */
  queueCollapsed: boolean
  /** What each turn, workflow step and subagent spent, in tokens. */
  showTokens: boolean
  /** Drop the row entrance animation and the running-turn shimmer. */
  calmMotion: boolean
  /** The busy ring a steering message wears while it waits for the step
   *  boundary: one primary arc (off) or a gradient of the chart colours (on).
   *  Queued rows keep the primary arc either way. */
  steerRingGradient: boolean
  /** How fast a live turn's prose is revealed (lib/stream-pace) — the other
   *  half of the reveal, and the half that used to be a constant. Deliberately
   *  *not* folded into calm motion: pacing is when a word appears, not whether
   *  something animates, and a reader who wants nothing moving on its own may
   *  still want to read along rather than be handed a paragraph at once.
   *  `instant` is how they ask for the paragraph. */
  streamSpeed: StreamSpeed
  /** What the newest words look like as they land (`STREAM_EFFECTS`). Calm
   *  motion still overrides it to `none`. */
  streamEffect: StreamEffect
  /** The composer's arrangement (`COMPOSER_LAYOUTS`). */
  composerLayout: ComposerLayout
  /** What the composer wears while a turn runs. Calm motion holds it still. */
  composerRunEffect: ComposerRunEffect
  /** Where that effect is drawn (RUN_SCOPES): the card, the bottom of the
   *  screen, or both. */
  runScope: RunScope
  /** Card, Strip, Footer: padding and corner of the box. */
  composerDensity: ComposerDensity
  composerCorner: ComposerCorner
  /** Card, Strip, Footer: the hairline between the text and the controls. */
  composerDivider: boolean
  /** Strip: above or below the card. */
  stripPosition: StripPosition
  /** Strip: name the readings in words, not only icons. */
  stripLabels: boolean
  /** Every layout: which side the tools (+, enhance) sit on in a row. */
  composerToolsAt: ComposerToolsAt
  /** Every layout: when Send names its verb (Send/Queue/Steer) beside the arrow. */
  composerSendLabel: ComposerSendLabel
  /** Card, Strip, Footer, Bar: how far the box stands off the page. */
  composerElevation: ComposerElevation
  /** Every layout: the edge takes the accent colour while you type. */
  composerAccentFocus: boolean
  /** Strip: the strip joined to the card as one object, or a separate band. */
  stripAttached: boolean
  /** Strip: project at the start and readings at the end, or all at one side. */
  stripAlign: StripAlign
  /** Fold the work into a line you can open: whatever the agent did between
   *  two things said — thinking, tool steps, plans, subagents, compactions —
   *  collected into one collapsed row, so the transcript reads as the
   *  conversation. Errors stay out of the fold, since a failure hidden reads as
   *  an answer that never came, as do your own `!` commands. Nothing is
   *  dropped: open the line and the whole transcript is there, every fold it
   *  already had intact. */
  answersOnly: boolean

  /** Which frame arranges the shell (`SHELL_LAYOUTS`, lib/shell-layouts.ts).
      The dock is one instance above every frame, so a change keeps its tabs. */
  shellLayout: ShellLayout
  /** Classic: a collapsed sidebar slides back over the work while the
      pointer rests on the window's edge. */
  classicPeek: boolean
  /** Classic: fold the sidebar while the window is too narrow for it and
      the work side by side, and bring it back when the room returns. */
  classicAutoCollapse: boolean
  /** Rail: how wide the rail of marks is. */
  railSize: RailSize
  /** Rail: the running, needs-you and unread readings on each mark. */
  railReadings: boolean
  /** Stage: the palette drawn as a search field across the bar. Off, it is
      one icon beside the bell. */
  stageSearch: boolean
  /** Stage: the trail of the panel in front, beside the brand. */
  stageCrumbs: boolean
  /** Stage: the navigator drawer's width. */
  stageNavWidth: StageNavWidth

  /* ── Sidebar ── every key here begins `sidebar` (`isSidebarOption`). */
  /** `sidebar` is a flush rail beside the content; `inset` floats the content
      as a rounded card on the shell's ground. */
  sidebarVariant: SidebarVariant
  /** How the thread list is ordered. `project` is the one that changes shape:
      a folder per project instead of one flat list. */
  sidebarSort: SidebarSort
  /** Which threads the list shows, by what they are doing. */
  sidebarFilter: SidebarFilter
  /** Only threads carrying this tag (`thread-tags.ts`); `""` = any tag. A
      reading of the list, like the filter above, and device-local with it. */
  sidebarTag: string
  /** Keep hidden threads out of every list. On, they are still out of the
      ordinary list — that is what hiding *is* — but a Hidden group sits under
      it, which is the only place they can be read and unhidden again. Off, the
      group is not drawn at all. */
  sidebarShowHidden: boolean
  /** Which threads the list shows, by how recently they spoke. */
  sidebarWithin: SidebarWithin
  /** Shorter rows, so more threads fit. */
  sidebarCompact: boolean
  /** With several servers connected (the unified view), one foldable section
      per server, the list drawn as it would be under each. Nothing happens
      with one. */
  sidebarSplitServers: boolean
  /** Which sub threads are listed under their parent. */
  sidebarSubThreads: SidebarSubs
  /** The agent's mark on a sub thread's row. */
  sidebarSubAgentIcon: boolean
  /** How long ago a sub thread last spoke, at its row's end. */
  sidebarSubAge: boolean
  /** The agent's mark at the start of each thread row. */
  sidebarAgentIcon: boolean
  /** The project's mark beside it — the pair a tab's face already wears, so a
      row says which workspace as well as which runtime. */
  sidebarProjectIcon: boolean
  /** How long ago the thread last spoke, at the row's end. */
  sidebarShowAge: boolean
  /** The project's name on each row of a flat list (always one hover away). */
  sidebarShowProject: boolean
  /** Today / Yesterday / … headings between runs of rows. */
  sidebarPeriodHeadings: boolean
  /** The Pinned group above the list. Off, a pinned thread is just a thread. */
  sidebarShowPinned: boolean
  /** The Tasks / Signals / Graph rows under New tab. */
  sidebarShowPlaces: boolean
  /** In the by-project view, folders with no thread in them. */
  sidebarEmptyProjects: boolean
}

export const LAYOUT_DEFAULTS: LayoutOptions = {
  showTimestamps: true,
  groupTools: false,
  groupNotes: false,
  groupSimilar: true,
  openRunningGroup: true,
  parallelGroups: true,
  groupShellCommands: false,
  expandShellCommands: false,
  showShellCommands: true,
  compactDensity: false,
  autoScroll: true,
  showThinking: true,
  thoughtStep: true,
  thoughtPeek: "off",
  thoughtFullHeight: false,
  codeWrap: false,
  wideTranscript: false,
  showToolDetails: false,
  expandEdits: false,
  subagentPeek: "live",
  showToolCommand: true,
  showRawToolData: false,
  batchBurst: "250ms",
  splitDiffs: false,
  stepDividers: false,
  hideWorkspaceTabs: false,
  showTabDetails: true,
  tabNavigation: "ask",
  tabSwitchHint: true,
  autoGroupTabs: false,
  tabAgentIcon: true,
  browserAutoOpen: true,
  turnRail: true,
  showSources: true,
  showToolSourcesOnFirstRow: false,
  showConfigNotices: true,
  showStatusDetail: false,
  showTokens: false,
  queueCollapsed: true,
  calmMotion: false,
  steerRingGradient: false,
  answersOnly: false,
  streamSpeed: "natural",
  streamEffect: "fade",
  composerLayout: "card",
  composerRunEffect: "smoke",
  runScope: "composer",
  composerDensity: "default",
  composerCorner: "default",
  composerDivider: false,
  stripPosition: "above",
  stripLabels: true,
  composerToolsAt: "start",
  composerSendLabel: "auto",
  composerElevation: "raised",
  composerAccentFocus: false,
  stripAttached: true,
  stripAlign: "split",
  shellLayout: "classic",
  classicPeek: true,
  classicAutoCollapse: false,
  railSize: "default",
  railReadings: true,
  stageSearch: true,
  stageCrumbs: true,
  stageNavWidth: "default",
  sidebarVariant: "sidebar",
  sidebarSort: "recent",
  sidebarFilter: "all",
  sidebarTag: "",
  sidebarShowHidden: true,
  sidebarWithin: "any",
  sidebarCompact: false,
  sidebarSplitServers: true,
  sidebarSubThreads: "all",
  sidebarSubAgentIcon: true,
  sidebarSubAge: true,
  sidebarAgentIcon: true,
  sidebarProjectIcon: false,
  sidebarShowAge: true,
  sidebarShowProject: false,
  sidebarPeriodHeadings: true,
  sidebarShowPinned: true,
  sidebarShowPlaces: true,
  sidebarEmptyProjects: true,
}

/** What the transcript should actually draw: the sweep, the one reveal there
 *  is (lib/stream-words), unless calm motion has stopped the transcript moving
 *  on its own. Read this anywhere the reveal is rendered. */
export function resolveStreamEffect(options: LayoutOptions): StreamEffect {
  return options.calmMotion ? "none" : options.streamEffect
}

/** Carries the resolved options to the items that render the transcript, so the
 *  deep tool/diff/thought components can read them without prop drilling. */
export const LayoutOptionsContext = createContext<LayoutOptions>(LAYOUT_DEFAULTS)

export function useLayoutOptionsContext(): LayoutOptions {
  return useContext(LayoutOptionsContext)
}

const STORAGE_KEY = "ui.viewOptions"

const KEYS = Object.keys(LAYOUT_DEFAULTS) as (keyof LayoutOptions)[]

/** The values a plain choice may hold; anything else in storage is dropped. */
const CHOICES: Partial<Record<keyof LayoutOptions, readonly string[]>> = {
  shellLayout: SHELL_LAYOUT_IDS,
  composerLayout: COMPOSER_LAYOUTS,
  composerRunEffect: COMPOSER_RUN_EFFECTS,
  runScope: RUN_SCOPES,
  composerDensity: COMPOSER_DENSITIES,
  composerCorner: COMPOSER_CORNERS,
  composerToolsAt: COMPOSER_TOOLS_AT,
  composerSendLabel: COMPOSER_SEND_LABELS,
  composerElevation: COMPOSER_ELEVATIONS,
  stripAlign: STRIP_ALIGNS,
  stripPosition: STRIP_POSITIONS,
  streamEffect: STREAM_EFFECTS,
  railSize: RAIL_SIZES,
  stageNavWidth: STAGE_NAV_WIDTHS,
  sidebarVariant: SIDEBAR_VARIANTS,
  sidebarSort: SIDEBAR_SORTS,
  sidebarFilter: SIDEBAR_FILTERS,
  sidebarWithin: SIDEBAR_WITHIN,
  sidebarSubThreads: SIDEBAR_SUBS,
  tabNavigation: TAB_NAVIGATIONS,
  thoughtPeek: THOUGHT_PEEKS,
}

/** Whether a thought is grouped as a step of the work around it. "Thinking as
    a step" says so for the whole transcript; "Answers only" says so too,
    because it folds every thought into the work between two answers, and
    inside a group a thought is always drawn as a step (a fold's list has no
    room for a prose block). One answer for every builder and every reader of
    the live tail, so the rows are never read with a rule they were not built
    with. */
export function thoughtsGroup(options: Pick<LayoutOptions, "thoughtStep" | "answersOnly">): boolean {
  return options.thoughtStep || options.answersOnly
}

/** Keep only known fields *of the right shape*: the stored blob is
 *  user-editable and outlives any one release, so neither an option this build
 *  has never heard of nor a value it cannot mean may reach the resolved object.
 *  The default is what says which shape a key is, so a new switch needs nothing
 *  here and a new choice needs only its own guard. */
function pick(raw: unknown): Partial<LayoutOptions> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {}
  const source = raw as Record<string, unknown>
  const out: Record<string, unknown> = {}
  for (const key of KEYS) {
    const value = source[key]
    if (key === "thoughtStep") {
      /* "Thinking as one line" was this switch's ancestor and is gone. Its two
         positions are the two shapes this one picks between — a label alone
         (a step) and the excerpt block — so a stored pick carries over as it
         stands. Read only when this key itself is absent, and only for a
         reader who had made that pick: nothing is written for a default. */
      if (typeof value === "boolean") out[key] = value
      else if (typeof source.thoughtOneLine === "boolean") out[key] = source.thoughtOneLine
    } else if (key === "composerLayout") {
      /* "footer" was a layout of its own; it is Strip below the card now.
         Its options carry over under their new names (`stripPosition`,
         `stripLabels`, `stripAlign` below). */
      if (value === "footer") out[key] = "strip"
      else if (typeof value === "string" && (COMPOSER_LAYOUTS as readonly string[]).includes(value)) out[key] = value
    } else if (key === "stripPosition") {
      if (value === "above" || value === "below") out[key] = value
      else if (source.composerLayout === "footer") out[key] = "below"
    } else if (key === "stripLabels") {
      if (typeof value === "boolean") out[key] = value
      else if (typeof source.footerLabels === "boolean") out[key] = source.footerLabels
    } else if (key === "stripAlign") {
      if (typeof value === "string" && (STRIP_ALIGNS as readonly string[]).includes(value)) out[key] = value
      else if (typeof source.footerAlign === "string" && (STRIP_ALIGNS as readonly string[]).includes(source.footerAlign)) out[key] = source.footerAlign
    } else if (typeof LAYOUT_DEFAULTS[key] === "boolean") {
      if (typeof value === "boolean") out[key] = value
    } else if (key === "subagentPeek") {
      /* The older count only reached storage when the reader moved it off
         its default, so a stored count is a choice: zero was "off", and any
         other number showed the steps whether or not the worker still ran. */
      const legacy = source.recentSubagentSteps ?? source.showRecentSubagentSteps
      if (isSubagentPeek(value)) out[key] = value
      else if (legacy === 0 || legacy === false) out[key] = "off"
      else if (typeof legacy === "number" || legacy === true) out[key] = "always"
    } else if (key === "streamSpeed") {
      if (isStreamSpeed(value)) out[key] = value
    } else if (key === "batchBurst") {
      if (isBatchBurst(value)) out[key] = value
    } else if (key === "sidebarFilter") {
      /* "hidden" was a position of this choice — one that swapped the whole
         list for the hidden threads. It is a switch now, so a reader parked on
         it was reading exactly what the switch adds: carry the pick over to
         the group and open the list behind it. Read only when the switch
         itself is absent, so a later pick of either wins. */
      if (value === "hidden") {
        out[key] = "all"
        if (typeof source.sidebarShowHidden !== "boolean") out.sidebarShowHidden = true
      } else if (CHOICES[key]?.includes(value as string)) out[key] = value
    } else if (key === "sidebarTag") {
      if (typeof value === "string") out[key] = value
    } else if (CHOICES[key]?.includes(value as string)) {
      out[key] = value
    }
  }
  return out as Partial<LayoutOptions>
}

function parseStored(raw: unknown): Partial<LayoutOptions> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {}
  const entries = Object.values(raw as Record<string, unknown>)
  /* Pre-global shape: `{ [sessionId]: Partial<LayoutOptions> }`. Fold every
     thread's picks into the one set rather than dropping them — later keys
     win — so upgrading keeps the switches the reader had chosen instead of
     silently resetting them. Written back on the first commit. */
  if (entries.some((value) => value && typeof value === "object"))
    return entries.reduce<Partial<LayoutOptions>>(
      (acc, value) => ({ ...acc, ...pick(value) }),
      {}
    )
  return pick(raw)
}

const store = createLocalStore<Partial<LayoutOptions>>(STORAGE_KEY, parseStored, {})

/* The resolved object is memoised against the stored reference so
   useSyncExternalStore's snapshot is referentially stable — returning a fresh
   object each call is an infinite render loop, not a subtle inefficiency. */
let lastStored = store.get()
let resolved: LayoutOptions = { ...LAYOUT_DEFAULTS, ...lastStored }

function resolvedNow(): LayoutOptions {
  const stored = store.get()
  if (stored !== lastStored) {
    lastStored = stored
    resolved = { ...LAYOUT_DEFAULTS, ...stored }
  }
  return resolved
}

export function setLayoutOption<K extends keyof LayoutOptions>(key: K, value: LayoutOptions[K]): void {
  store.set({ ...store.get(), [key]: value })
}

/** Back to the defaults — all of them, or the named keys'. Which keys make a
    page is the page's (`layout-settings.tsx` draws one scope's groups and
    resets what they hold), so the Transcript and Interface tabs each count
    only their own changes without the store knowing a scope exists. It used to
    be a `sidebar` key prefix, which could not put the dock's tab switches on
    the Interface tab. */
export function resetLayoutOptions(keys?: Iterable<keyof LayoutOptions>): void {
  if (!keys) return store.set({})
  const next = { ...store.get() }
  for (const key of keys) delete next[key]
  store.set(next)
}

export function useLayoutOptions(): LayoutOptions {
  return useSyncExternalStore(store.subscribe, resolvedNow, resolvedNow)
}

/** The resolved options outside React, for code that runs from an action
    rather than a render. It is the same memoised snapshot the hook returns, so
    a pick and its reader can never disagree about what was picked. */
export function layoutOptionsNow(): LayoutOptions {
  return resolvedNow()
}

/* ── Sidebar picks made before they lived here ──
   `ui.sidebarLayout` carried `{ open, variant }` and `ui.sidebarView` carried
   `{ sort, filter }`. The variant, sort and filter are folded in once — a pick
   already stored here wins — and taken out of the old keys, so a later Reset
   cannot resurrect them. `open` stays where it was (`sidebar-layout.ts`).
   `index.html` still reads the old key for the first paint of a device that
   has not run this build yet. */
if (typeof localStorage !== "undefined") {
  const read = (key: string): Record<string, unknown> | undefined => {
    try {
      const raw = JSON.parse(localStorage.getItem(key) ?? "null") as unknown
      return raw && typeof raw === "object" ? (raw as Record<string, unknown>) : undefined
    } catch {
      return undefined
    }
  }
  const layout = read("ui.sidebarLayout")
  const view = read("ui.sidebarView")
  const legacy = pick({ sidebarVariant: layout?.variant, sidebarSort: view?.sort, sidebarFilter: view?.filter })
  if (Object.keys(legacy).length) store.set({ ...legacy, ...store.get() })
  try {
    if (layout && "variant" in layout) {
      const { variant: _variant, ...rest } = layout
      localStorage.setItem("ui.sidebarLayout", JSON.stringify(rest))
    }
    localStorage.removeItem("ui.sidebarView")
  } catch {
    // A forgotten migration is not worth throwing at import time.
  }
}
