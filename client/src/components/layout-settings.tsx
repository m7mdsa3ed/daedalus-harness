/* ── Layout settings ──
   Display-only switches (lib/layout-options): they change how the transcript
   reads or how the sidebar lists, never what is in it and never anything the
   agent is told. Each group has a `scope` — `transcript` (Settings › Appearance
   › Transcript) or `sidebar` (› Interface) — and `LayoutSettings` draws one
   scope, with its own search and a Reset that only counts that scope's changes.
   That is why they live here and not in SessionConfigPopover, which respawns
   the agent process to change model/effort/mode. They are global to this
   device — one reading setup for every thread — and persisted, so it takes no
   session — and lives in **Settings › Appearance** and not in a thread's
   composer row or the header. Being global is the argument: the dock can mount
   several chat panels at once, and a device-wide control drawn in each of them
   was one control drawn many times.

   The list is declarative and **a tree**: a group is an ordered list of items,
   a switch or a choice alike, and an item's `children` draw indented under it.
   Under a switch the children are dimmed and inert while it is off — they
   modify what it does, so they have nothing to act on; under a choice they
   simply follow it, and `when` hides one that has nothing to say (a variant
   picker for a layout with one variant). Switches and pickers used to be two
   lists drawn one after the other, which is why a layout's variant trailed a
   group of switches it had nothing to do with. Grouping is the whole layout
   argument: choices that answer different questions should not compete in
   one long list. Eight sections, each answering one:

     Layout          — how much of the thread is on screen at once
     Messages        — what stands beside the answers
     Thinking        — how the agent's reasoning is drawn
     Tool steps      — what a step row shows, and how it is laid out
     Grouping        — how runs of steps, parallel calls and subagents fold
     Shell commands  — the `!` lines you ran
     Code and diffs  — how an edit is drawn
     Motion          — what moves on its own

   The Interface tab draws six: Shell (which frame arranges the app,
   lib/shell-layouts), Tabs (the dock's), Thread list, Rows, Sub threads,
   Sections.

   The sections are stacked Groups under one search (no rail, no second tab
   level); a row that differs from its default carries a dot, and the Reset
   above counts all of them and is the one way back. */
import * as React from "react"
import {
  AlignLeft,
  AlignJustify,
  AppWindow,
  ArrowDownToLine,
  CircleDot,
  MousePointer2,
  PanelLeftClose,
  Route,
  Scaling,
  Search,
  Bot,
  Braces,
  Brain,
  CalendarClock,
  Clock,
  Layers,
  Code,
  Coins,
  Columns2,
  Eye,
  EyeOff,
  Compass,
  FolderOpen,
  Globe,
  Gauge,
  Info,
  ListFilter,
  ListTodoIcon,
  Pin,
  ArrowUpDown,
  UserRound,
  ListTree,
  FolderTree,
  Maximize2,
  Palette,
  MessageSquareText,
  RotateCcw,
  Rows3,
  SeparatorHorizontal,
  Sparkles,
  SquareArrowOutUpRight,
  TextCursorInput,
  Wand2,
  Square,
  ArrowLeftRight,
  Type,
  Layers2,
  Focus,
  Minus,
  AlignHorizontalJustifyCenter,
  Link2,
  PanelTop,
  AlignHorizontalSpaceBetween,
  PanelBottomOpen,
  Keyboard,
  MoveHorizontal,
  Tag,
  Terminal as TerminalIcon,
  UnfoldVertical,
  WrapText,
  Wrench,
  type LucideIcon,
} from "lucide-react"
import { Button } from "@/components/ui/button"
import { ComposerRunEffect, SCREEN_RUN_EFFECTS } from "@/components/composer/run-effect"
import { Empty } from "@/components/empty"
import { STREAM_SPEEDS } from "@/lib/stream-pace"
import { BATCH_BURSTS, GAP_MINS } from "@/lib/tool-batches"
import { Switch } from "@/components/ui/switch"
import { ChoiceTiles, Group, Row, Segmented, Toolbar } from "@/components/settings/primitives"
import { cn } from "@/lib/utils"
import {
  SUBAGENT_PEEKS,
  TOOL_LAYOUTS,
  resetLayoutOptions,
  setLayoutOption,
  useLayoutOptions,
  LAYOUT_DEFAULTS,
  type SubagentPeek,
  type ToolLayout,
  type ToolVariant,
  TOOL_VARIANTS,
  toolVariantOf,
  type LayoutOptions,
  type ShellLayout,
  type ComposerLayout,
  type RunScope,
} from "@/lib/layout-options"
import { SHELL_LAYOUT_LIST, SHELL_LAYOUTS } from "@/lib/shell-layouts"

type BooleanOption = {
  [K in keyof LayoutOptions]: LayoutOptions[K] extends boolean ? K : never
}[keyof LayoutOptions]

/** Every non-switch key but the sidebar's arrangement, which Appearance ›
    Interface draws itself as the page's first tiles. */
type ChoiceOption = Exclude<keyof LayoutOptions, BooleanOption | "sidebarVariant">

type Choice = {
  value: string
  label: string
  /** Tiles only: a line under the label, and a drawing above it. */
  hint?: string
  preview?: (options: LayoutOptions) => React.ReactNode
}

type SwitchItem = {
  key: BooleanOption
  icon: LucideIcon
  title: string
  description: string
  /** Drawn only while this holds (a layout's own switch, under its pick). */
  when?: (options: LayoutOptions) => boolean
  /** Drawn indented under this switch; dimmed and inert while it is off. */
  children?: Item[]
}

/** A choice of more than two: a Segmented, or `tiles` for one you must see.
    Plain string values (the store validates them); labels are short because a
    Segmented is for two to four words on a phone. The copy and the options may
    read the current picks — the chosen option's own line is the row's
    description, and a variant list is the chosen layout's. */
type ChoiceItem = {
  key: ChoiceOption
  icon: LucideIcon
  title: string
  description: string | ((options: LayoutOptions) => string)
  options: Choice[] | ((options: LayoutOptions) => Choice[])
  tiles?: boolean
  /** The pick to draw when it is not the stored value as it stands. */
  value?: (options: LayoutOptions) => string
  /** Drawn only while this holds. */
  when?: (options: LayoutOptions) => boolean
  children?: Item[]
}

type Item = SwitchItem | ChoiceItem

/** The default is what says which shape a key is — the same test the store's
    `pick` makes, so the page and the store cannot disagree about a switch. */
const isSwitch = (item: Item): item is SwitchItem => typeof LAYOUT_DEFAULTS[item.key] === "boolean"

type Category = {
  id: string
  scope: "transcript" | "interface"
  label: string
  hint: string
  items: Item[]
}

const SUBAGENT_PEEK_COPY: Record<SubagentPeek, { label: string; description: string }> = {
  off: { label: "Off", description: "A subagent is one line until you open it." },
  live: { label: "While running", description: "A working subagent shows its latest steps under its line." },
  always: { label: "Always", description: "Every subagent shows its latest steps, finished or not." },
}

const TOOL_LAYOUT_COPY: Record<ToolLayout, { label: string; description: string }> = {
  timeline: { label: "Timeline", description: "Flowing steps" },
  rail: { label: "Accent rail", description: "Indented sequence" },
  branch: { label: "Branch", description: "Git graph, parallel calls fork" },
}

const TOOL_VARIANT_COPY: Record<ToolVariant, string> = {
  default: "Default",
  compact: "Compact",
  minimal: "Minimal",
  commits: "Commits",
  fork: "Fork (connected)",
  hollow: "Hollow",
}

const COMPOSER_LAYOUT_LIST: { id: ComposerLayout; label: string; hint: string }[] = [
  { id: "card", label: "Card", hint: "The text on top and a row of controls under it. Every control is always in view." },
  { id: "strip", label: "Strip", hint: "The card with a strip of the project and every reading kept on it after the first message, above the card or below it." },
]

const RUN_EFFECT_LIST: { id: LayoutOptions["composerRunEffect"]; label: string; hint: string }[] = [
  { id: "smoke", label: "Smoke", hint: "Blurred puffs of the accent drifting along the top edge." },
  { id: "orbit", label: "Orbit", hint: "The chart colours chase each other round the outline." },
  { id: "aurora", label: "Aurora", hint: "Slow coloured light drifts across the ground under the text." },
  { id: "spectrum", label: "Spectrum", hint: "An equaliser of coloured bars dances along the bottom edge." },
  { id: "embers", label: "Embers", hint: "Sparks lift off the bottom edge and drift up through the box." },
  { id: "sonar", label: "Sonar", hint: "Rings ripple out from the send key across the card." },
  { id: "none", label: "None", hint: "Nothing; the Stop key and the transcript say a turn is running." },
]

const BOXED = (o: LayoutOptions) => ["card", "strip"].includes(o.composerLayout)
const STRIP = (o: LayoutOptions) => o.composerLayout === "strip"

const STREAM_EFFECT_LIST: { id: LayoutOptions["streamEffect"]; label: string }[] = [
  { id: "sweep", label: "Sweep" },
  { id: "fade", label: "Fade" },
  { id: "typewriter", label: "Caret" },
  { id: "shimmer", label: "Shimmer" },
  { id: "rise", label: "Rise" },
  { id: "blur", label: "Focus" },
  { id: "glow", label: "Glow" },
  { id: "highlight", label: "Marker" },
  { id: "wave", label: "Wave" },
  { id: "none", label: "None" },
]

const STREAM_EFFECT_COPY: Record<LayoutOptions["streamEffect"], string> = {
  sweep: "The newest words arrive soft and blurred, and sharpen as the edge moves past them.",
  fade: "The newest words fade in, with no blur.",
  typewriter: "Words land at full strength, with a blinking caret after the newest one.",
  shimmer: "A light glint runs across the newest words while the agent writes.",
  rise: "Each new word slides up into place from just below the line.",
  blur: "New words come out of a deep blur into focus, like a lens pulling.",
  glow: "The newest words glow in the accent colour and cool to plain text.",
  highlight: "A marker wash sits behind the newest words and fades as you read on.",
  wave: "The newest words ride a small wave that settles as the edge moves on.",
  none: "Words are painted as they arrive, with no effect.",
}

const TRANSCRIPT_GROUPS: Omit<Category, "scope">[] = [
  {
    id: "layout",
    label: "Layout",
    hint: "How much of the thread fits on screen.",
    items: [
      {
        key: "wideTranscript",
        icon: Maximize2,
        title: "Wide column",
        description: "Let the transcript run wider than the default reading measure.",
      },
      {
        key: "compactDensity",
        icon: AlignJustify,
        title: "Compact density",
        description: "Tighter line spacing and padding, so more of a long thread fits.",
      },
      {
        key: "stepDividers",
        icon: SeparatorHorizontal,
        title: "Turn dividers",
        description: "A hairline above each of your messages, separating one turn from the next.",
      },
      {
        key: "turnRail",
        icon: Rows3,
        title: "Turn rail",
        description:
          "Tick marks along the composer's edge above Send, one per turn. Hover to preview, click to jump — or press and slide to scrub them.",
      },
    ],
  },
  {
    id: "messages",
    label: "Messages",
    hint: "What stands beside the answers.",
    items: [
      {
        key: "answersOnly",
        icon: MessageSquareText,
        title: "Answers only",
        description:
          "Fold the work into a line you can open: thinking, tool steps, plans and subagents are grouped away, leaving your messages and the agent's replies. Errors stay, and nothing is deleted — open the line and the whole transcript is there.",
      },
      {
        key: "showTimestamps",
        icon: Clock,
        title: "Timestamps",
        description:
          "Wall-clock time beside each message and step. Replayed history has no clock, so only what happened while this tab was open is stamped.",
      },
      {
        key: "showTokens",
        icon: Coins,
        title: "Token usage",
        description:
          "What each finished turn cost, under it — and the same figure on every workflow step and subagent. Only what the agent reports: a runtime that does not meter tokens shows none.",
      },
      {
        /* A queue row is a message and its pictures, and up to a handful of
           them stand over the composer while a turn runs — taller than the box
           they wait for. Folded, each is its head and one line; the row's own
           chevron opens it, and the queue's header does all of them. */
        key: "queueCollapsed",
        icon: ListTodoIcon,
        title: "Fold queued messages",
        description:
          "Draw each message waiting above the composer as its head and one line of its words, with a chevron that opens it. Off, every queued message shows in full. The queue's own Open all / Fold all does the same for the whole list either way.",
      },
      {
        key: "showConfigNotices",
        icon: Eye,
        title: "Setting changes",
        description:
          "The rows marking a mode, model, effort, profile or agent change, wherever in the thread it happened. Off, the change still takes effect — only the row is silent.",
      },
      {
        key: "showStatusDetail",
        icon: AlignLeft,
        title: "Status detail",
        description:
          "The sentence under the thread's status line — what a wait, a stop or a failure means. Off, a status is its title alone: its buttons stay, and Copy still takes the whole report.",
      },
    ],
  },
  {
    id: "thinking",
    label: "Thinking",
    hint: "How the agent's reasoning is drawn.",
    items: [
      {
        key: "thoughtStep",
        icon: Brain,
        title: "Thinking as a step",
        description:
          "Draw a thought the way a tool call is drawn — its own mark, the clock as the title, the reasoning one click behind it. Off, thinking keeps its block: the duration over three lines of excerpt.",
      },
      {
        key: "showThinking",
        icon: Eye,
        title: "Open while streaming",
        description:
          "Show the reasoning as it is written. It folds away the moment the step finishes — click a row to read a settled one.",
      },
      {
        key: "thoughtFullHeight",
        icon: UnfoldVertical,
        title: "Full height thinking",
        description:
          "Let an open thought run as tall as it is, with the transcript scrolling instead of the box. Off, the reading stops at a fraction of the panel and scrolls inside itself, so the steps after it stay in reach.",
      },
    ],
  },
  {
    id: "tool-steps",
    label: "Tool steps",
    hint: "What a step row shows, and how the steps are laid out.",
    items: [
      {
        key: "toolLayout",
        icon: Wrench,
        title: "Tool call layout",
        description: "Pick the visual style for tool steps.",
        tiles: true,
        options: (options) =>
          TOOL_LAYOUTS.map((layout) => ({
            value: layout,
            label: TOOL_LAYOUT_COPY[layout].label,
            hint: TOOL_LAYOUT_COPY[layout].description,
            preview: () => <ToolLayoutPreview layout={layout} variant={toolVariantOf(layout, options.toolVariant)} />,
          })),
        children: [
          {
            key: "toolVariant",
            icon: Wrench,
            title: "Variant",
            description: (options) => `Ways to draw the ${TOOL_LAYOUT_COPY[options.toolLayout].label.toLowerCase()} layout.`,
            when: (options) => TOOL_VARIANTS[options.toolLayout].length > 1,
            value: (options) => toolVariantOf(options.toolLayout, options.toolVariant),
            options: (options) =>
              TOOL_VARIANTS[options.toolLayout].map((variant) => ({ value: variant, label: TOOL_VARIANT_COPY[variant] })),
          },
        ],
      },
      {
        key: "showToolCommand",
        icon: TerminalIcon,
        title: "Show the command",
        description:
          "The command, path or pattern a step ran, under the sentence describing it. Off, a row is the description alone — the command is still in the step's own body.",
      },
      {
        key: "showToolDetails",
        icon: ListTree,
        title: "Expand tool output",
        description: "Open every tool call's input and output by default, not just edits and diffs.",
      },
      {
        key: "showRawToolData",
        icon: Braces,
        title: "Raw tool data",
        description:
          "The call exactly as the agent sent it — input, output, content and metadata — as JSON at the foot of every tool step.",
      },
      {
        key: "showSources",
        icon: Globe,
        title: "Sources",
        description: "Site favicons under a web step, and the pages an answer cited under the finished turn.",
        children: [
          {
            key: "showToolSourcesOnFirstRow",
            icon: Rows3,
            title: "On the first row",
            description: "Place grouped-tool icons and web-search favicons beside the title instead of on a second row.",
          },
        ],
      },
    ],
  },
  {
    id: "grouping",
    label: "Grouping",
    hint: "How runs of steps, parallel calls and subagents fold.",
    items: [
      {
        key: "groupTools",
        icon: Wrench,
        title: "Group the agent's steps",
        description:
          "Fold consecutive tool calls into one expandable group, so a run of calls reads as one line you can open. Prose and thinking end a group: a row that says something, or reasons something out, stands where it arrived.",
        children: [
          {
            key: "openRunningGroup",
            icon: Wrench,
            title: "Keep the running group open",
            description:
              "The group the agent is working in stays expanded until it moves on. Off, it folds like the rest and shows only its last few steps.",
          },
          {
            key: "parallelGroups",
            icon: Layers,
            title: "Group parallel calls",
            description:
              "The calls the agent made in one response, run side by side, fold into a marked group of their own inside the run — mixed kinds grouped by kind inside it. Off, they are plain steps of the run and nothing marks them.",
          },
        ],
      },
      {
        key: "subagentPeek",
        icon: Bot,
        title: "Subagent activity",
        description: (options) => SUBAGENT_PEEK_COPY[options.subagentPeek].description,
        options: SUBAGENT_PEEKS.map((peek) => ({ value: peek, label: SUBAGENT_PEEK_COPY[peek].label })),
      },
      {
        key: "batchBurst",
        icon: Rows3,
        title: "Parallel call window",
        description:
          "Calls from an agent that does not name the request they came from count as parallel when they start this close together. Our own agent names it, so this never applies to it.",
        options: BATCH_BURSTS.map((entry) => ({ value: entry.id, label: entry.label })),
      },
      {
        key: "gapMin",
        icon: Clock,
        title: "Show waits between steps",
        description: (options) =>
          `How long the agent sat between one step settling and the next starting — mostly the model answering. ${
            (GAP_MINS.find((entry) => entry.id === options.gapMin) ?? GAP_MINS[0]).description
          }`,
        options: GAP_MINS.map((entry) => ({ value: entry.id, label: entry.label })),
      },
    ],
  },
  {
    id: "shell",
    label: "Shell commands",
    hint: "The `!` lines you run from the composer.",
    items: [
      {
        key: "showShellCommands",
        icon: TerminalIcon,
        title: "Show `!` commands",
        description:
          "The shell commands you ran in the box and what they printed. Off, the rows are hidden and the thread reads as the conversation alone — nothing is deleted, and they come back when you turn it on.",
        children: [
          {
            key: "groupShellCommands",
            icon: Rows3,
            title: "Group `!` commands",
            description:
              "Fold a run of commands you ran back to back into one line you can open, the way tool steps fold. A single command stays its own block.",
          },
          {
            key: "expandShellCommands",
            icon: ListTree,
            title: "Expand `!` command output",
            description:
              "Open every command's output by default. Off, a command folds to its line like a tool step and a click opens it.",
          },
        ],
      },
    ],
  },
  {
    id: "code",
    label: "Code and diffs",
    hint: "How an edit is drawn.",
    items: [
      {
        key: "expandEdits",
        icon: Code,
        title: "Expand edits by default",
        description: "Open file diffs automatically. Turn off to keep edits folded and let them join grouped tool calls.",
      },
      {
        key: "splitDiffs",
        icon: Columns2,
        title: "Split diffs",
        description: "Show file edits side by side (old | new) instead of as a unified list.",
      },
      {
        key: "codeWrap",
        icon: WrapText,
        title: "Wrap code",
        description: "Soft-wrap long code blocks and diffs instead of scrolling them sideways.",
      },
    ],
  },
  {
    id: "motion",
    label: "Motion",
    hint: "What moves without being asked.",
    items: [
      {
        key: "autoScroll",
        icon: ArrowDownToLine,
        title: "Follow the stream",
        description:
          "Keep the newest content in view while the agent is responding. Scroll up to read freely — following resumes when you come back to the bottom.",
      },
      {
        key: "streamSpeed",
        icon: Gauge,
        title: "Streaming speed",
        description: (options) =>
          STREAM_SPEEDS.find((entry) => entry.id === options.streamSpeed)?.description ??
          "How fast a live answer is written out.",
        options: STREAM_SPEEDS.map((entry) => ({ value: entry.id, label: entry.label })),
      },
      {
        key: "streamEffect",
        icon: Wand2,
        title: "Streaming effect",
        description: (options) =>
          (options.calmMotion ? "Calm motion is on, so live answers are painted without an effect. " : "") +
          (STREAM_EFFECT_COPY[options.streamEffect] ?? ""),
        tiles: true,
        options: STREAM_EFFECT_LIST.map((entry) => ({
          value: entry.id,
          label: entry.label,
          preview: () => <StreamEffectPreview effect={entry.id} />,
        })),
      },
      {
        key: "calmMotion",
        icon: Sparkles,
        title: "Calm motion",
        description:
          "Drop the row entrance animation, the shimmer on a running turn and the streaming effect, whichever is picked. Colour still says what is live.",
      },
      {
        key: "steerRingGradient",
        icon: Palette,
        title: "Gradient steering ring",
        description:
          "The ring that travels around a steering message while it waits to reach the agent, in the chart colours instead of the primary one. Queued messages keep the plain ring.",
      },
    ],
  },
]

const INTERFACE_GROUPS: Category[] = [
  {
    id: "shell",
    scope: "interface",
    label: "Shell",
    hint: "How the navigation, the header and the tabs are arranged around your work.",
    items: [
      {
        key: "shellLayout",
        icon: AppWindow,
        title: "Layout",
        description: (options) =>
          `${SHELL_LAYOUTS[options.shellLayout].description}. On a phone: ${SHELL_LAYOUTS[options.shellLayout].phoneFallback} Your open tabs stay as they are when you switch.`,
        tiles: true,
        options: SHELL_LAYOUT_LIST.map((layout) => ({
          value: layout.id,
          label: layout.label,
          hint: layout.description,
          preview: () => <ShellLayoutPreview layout={layout.id} />,
        })),
        /* Each layout's own settings, drawn under the picker only while it is
           the one picked. A key is one layout's and is named for it. */
        children: [
          {
            key: "classicPeek",
            icon: MousePointer2,
            title: "Reveal on the edge",
            description:
              "With the sidebar collapsed, resting the pointer on the window's left edge slides it back over your work until you move away. Off, only the toggle or the shortcut brings it back.",
            when: (options) => options.shellLayout === "classic",
          },
          {
            key: "classicAutoCollapse",
            icon: PanelLeftClose,
            title: "Collapse on narrow windows",
            description:
              "Fold the sidebar away when the window gets narrower than 1024px, and bring it back when there is room again. A sidebar you closed yourself stays closed, and one you open while the window is narrow stays open.",
            when: (options) => options.shellLayout === "classic",
          },
          {
            key: "railSize",
            icon: Scaling,
            title: "Rail size",
            description: (options) =>
              options.railSize === "compact"
                ? "A 48px rail with smaller marks, so the list beside it keeps more room. The phone's bottom bar is unchanged."
                : options.railSize === "large"
                  ? "A 72px rail with larger marks, easier to hit and to tell apart. The phone's bottom bar is unchanged."
                  : "A 56px rail, sized for the marks to read at a glance. The phone's bottom bar is unchanged.",
            when: (options) => options.shellLayout === "rail",
            options: [
              { value: "compact", label: "Compact" },
              { value: "default", label: "Default" },
              { value: "large", label: "Large" },
            ],
          },
          {
            key: "railReadings",
            icon: CircleDot,
            title: "Activity on marks",
            description:
              "A dot on a project's mark when a thread needs you or has news, and a spinner while one is running. Off, the marks stay plain; the tooltip still says the counts.",
            when: (options) => options.shellLayout === "rail",
          },
          {
            key: "stageSearch",
            icon: Search,
            title: "Search field",
            description:
              "The command palette drawn as a search field across the middle of the title bar. Off, it is one icon beside the bell, and the bar's left side takes the room.",
            when: (options) => options.shellLayout === "stage",
          },
          {
            key: "stageCrumbs",
            icon: Route,
            title: "Trail",
            description:
              "Where the panel in front is, beside the brand: its project and its name. Not drawn on a phone, where the tab already says it.",
            when: (options) => options.shellLayout === "stage",
          },
          {
            key: "stageNavWidth",
            icon: Scaling,
            title: "Navigator width",
            description: (options) =>
              options.stageNavWidth === "narrow"
                ? "A 256px drawer: the list, and little else covered."
                : options.stageNavWidth === "wide"
                  ? "A 416px drawer, so long thread titles read whole."
                  : "A 320px drawer, Classic's sidebar width. On a phone every size stops short of the screen's edge.",
            when: (options) => options.shellLayout === "stage",
            options: [
              { value: "narrow", label: "Narrow" },
              { value: "default", label: "Default" },
              { value: "wide", label: "Wide" },
            ],
          },
        ],
      },
    ],
  },
  {
    id: "composer",
    scope: "interface",
    label: "Composer",
    hint: "How the box you type into is arranged.",
    items: [
      {
        key: "composerLayout",
        icon: TextCursorInput,
        title: "Composer layout",
        description: (options) => COMPOSER_LAYOUT_LIST.find((l) => l.id === options.composerLayout)?.hint ?? "",
        tiles: true,
        options: COMPOSER_LAYOUT_LIST.map((layout) => ({
          value: layout.id,
          label: layout.label,
          hint: layout.hint,
          preview: () => <ComposerLayoutPreview layout={layout.id} />,
        })),
        /* Each layout's own settings, drawn under the picker only while it is
           the one picked. */
        children: [
          {
            key: "composerDensity",
            icon: Rows3,
            title: "Density",
            description: "How much room the box gives the text and controls.",
            options: [
              { value: "compact", label: "Compact" },
              { value: "default", label: "Default" },
              { value: "roomy", label: "Roomy" },
            ],
            when: BOXED,
          },
          {
            key: "composerCorner",
            icon: Square,
            title: "Corners",
            description: "Square, the theme's own corner, or a full round.",
            options: [
              { value: "square", label: "Square" },
              { value: "default", label: "Theme" },
              { value: "round", label: "Round" },
            ],
            when: BOXED,
          },
          {
            key: "composerDivider",
            icon: SeparatorHorizontal,
            title: "Divider",
            description: "A hairline between what you type and the controls under it.",
            when: BOXED,
          },
          {
            key: "composerToolsAt",
            icon: ArrowLeftRight,
            title: "Tools side",
            description: "Which end of the row + and Enhance sit at.",
            options: [{ value: "start", label: "Start" }, { value: "end", label: "End" }],
            when: () => true,
          },
          {
            key: "composerSendLabel",
            icon: Type,
            title: "Send label",
            description: "Name what Send does (Send, Queue, Steer) beside the arrow. Auto shows it where the composer has room.",
            options: [{ value: "auto", label: "Auto" }, { value: "always", label: "Always" }, { value: "never", label: "Never" }],
            when: () => true,
          },
          {
            key: "composerElevation",
            icon: Layers2,
            title: "Elevation",
            description: "How far the box stands off the page.",
            options: [{ value: "flat", label: "Flat" }, { value: "raised", label: "Raised" }, { value: "lifted", label: "Lifted" }],
            when: BOXED,
          },
          {
            key: "composerAccentFocus",
            icon: Focus,
            title: "Accent while typing",
            description: "The edge takes the accent colour while the box has the caret.",
            when: () => true,
          },
          {
            key: "stripPosition",
            icon: PanelTop,
            title: "Strip position",
            description: "Above the card, where the draft's scope row is, or in a quiet line under it.",
            options: [{ value: "above", label: "Above" }, { value: "below", label: "Below" }],
            when: STRIP,
          },
          {
            key: "stripAttached",
            icon: Link2,
            title: "Join strip to card",
            description: "Draw the strip and the card as one object. Off, the strip is a separate band with a gap.",
            when: STRIP,
          },
          {
            key: "stripLabels",
            icon: Tag,
            title: "Name the readings",
            description: "Write each reading's words in the strip. Off, they are marks only.",
            when: STRIP,
          },
          {
            key: "stripAlign",
            icon: AlignHorizontalSpaceBetween,
            title: "Strip alignment",
            description: "Project at the start and readings at the end, or everything at one side.",
            options: [{ value: "split", label: "Split" }, { value: "start", label: "Start" }, { value: "end", label: "End" }],
            when: STRIP,
          },
        ],
      },
      {
        key: "composerRunEffect",
        icon: Sparkles,
        title: "While a turn runs",
        description: (options) =>
          (options.calmMotion ? "Calm motion is on, so the effect is drawn but held still. " : "") +
          (RUN_EFFECT_LIST.find((e) => e.id === options.composerRunEffect)?.hint ?? ""),
        tiles: true,
        options: RUN_EFFECT_LIST.map((entry) => ({
          value: entry.id,
          label: entry.label,
          preview: () => <RunEffectPreview effect={entry.id} />,
        })),
      },
      {
        key: "runScope",
        icon: Sparkles,
        title: "Where it is drawn",
        description: (options) =>
          options.composerRunEffect === "none"
            ? "No effect is showing, so there is nowhere to draw one. Pick an effect above and this places it."
            : SCREEN_RUN_EFFECTS.includes(options.composerRunEffect)
              ? "Composer keeps it on the card. Screen draws it along the bottom of the window instead, behind the work. Both draws it in both places."
              : "Orbit and Sonar are shapes of the card itself, so on the screen they stay on the card. Screen and Both draw the same there; Composer is the honest label for it.",
        when: (options) => options.composerRunEffect !== "none",
        options: (options) =>
          (["composer", "screen", "both"] as RunScope[]).map((scope) => ({
            value: scope,
            label: scope === "composer" ? "Composer" : scope === "screen" ? "Screen" : "Both",
            preview: () => <RunScopePreview effect={options.composerRunEffect} scope={scope} />,
          })),
        tiles: true,
      },
    ],
  },
  {
    id: "tabs",
    scope: "interface",
    label: "Tabs",
    hint: "Show workspace tabs or navigate from the sidebar.",
    items: [
      {
        key: "tabNavigation",
        icon: SquareArrowOutUpRight,
        title: "Opening a thread",
        description: (options) =>
          options.tabNavigation === "replace"
            ? "A sidebar row, ⌘K or a link replaces the tab in front, even when another tab already shows that thread. Back in the tab returns to what it showed."
            : options.tabNavigation === "newTab"
              ? "A sidebar row, ⌘K or a link opens a new tab, unless a tab already shows that thread — then it comes forward."
              : options.tabNavigation === "switch"
                ? "A sidebar row, ⌘K or a link brings forward a tab already showing that thread; otherwise it replaces the tab in front, and Back in the tab returns to what it showed."
                : "A sidebar row, ⌘K or a link brings forward a tab already showing that thread; otherwise you are asked whether it takes the tab in front or a new one. Tick Remember there to stop asking.",
        options: [
          { value: "ask", label: "Ask" },
          { value: "switch", label: "This tab" },
          { value: "newTab", label: "New tab" },
          { value: "replace", label: "Always replace" },
        ],
        children: [
          {
            key: "tabSwitchHint",
            icon: Info,
            title: "Say when an open tab comes forward",
            description:
              "A short note when a thread you clicked was already open, with Open here too for when you meant a second copy.",
          },
        ],
      },
      {
        key: "hideWorkspaceTabs",
        icon: Rows3,
        title: "Hide tab strips",
        description:
          "Hide the workspace tab bars and use the sidebar to navigate. Open panels remain in your saved layout; turn this off to restore the tabs. Tabs inside thread panels are unchanged.",
      },
      {
        key: "showTabDetails",
        icon: Rows3,
        title: "Second row on tabs",
        description:
          "The line under every tab's title: a thread's project and model, a page's section, a shell's directory. Off, tabs are a single, shorter line.",
      },
      {
        key: "autoGroupTabs",
        icon: FolderTree,
        title: "Group tabs by project",
        description:
          "File tabs into one named, coloured group per project in each strip, as they open. A project with a single tab stays ungrouped, and groups you made yourself are left alone.",
      },
      {
        key: "tabAgentIcon",
        icon: Bot,
        title: "Marks on tabs",
        description:
          "Each tab's own mark at its start: a thread's agent (the same one its sidebar row wears), a page's section, a terminal's kind. Off, a tab starts at its title.",
      },
      {
        key: "browserAutoOpen",
        icon: Globe,
        title: "Open the browser when an agent uses it",
        description:
          "The first time a thread's agent drives the project browser, its Browser panel opens beside the transcript on the tab the agent is on. Off, the panel opens only when you ask for it.",
      },
    ],
  },
  {
    id: "sidebar-list",
    scope: "interface",
    label: "Thread list",
    hint: "What the list shows, and in what order.",
    items: [
      {
        key: "sidebarSort",
        icon: ArrowUpDown,
        title: "Order",
        description: "Recent activity and newest created are flat lists; by project files every thread under its project's folder.",
        options: [
          { value: "recent", label: "Recent" },
          { value: "created", label: "Created" },
          { value: "title", label: "Title" },
          { value: "project", label: "Project" },
        ],
        children: [
          {
            key: "sidebarPeriodHeadings",
            icon: Clock,
            title: "Period headings",
            description: "Today, Yesterday, Previous 7 days… between runs of rows. Not drawn when ordered by title.",
          },
          {
            key: "sidebarEmptyProjects",
            icon: FolderOpen,
            title: "Empty projects",
            description: "In the by-project view, keep a folder for a project with no thread yet, so its + is there to start one.",
          },
        ],
      },
      {
        key: "sidebarFilter",
        icon: ListFilter,
        title: "Show",
        description: "Filter the list by status or Trash. Unread is a finished turn you have not looked at yet.",
        options: [
          { value: "all", label: "All" },
          { value: "running", label: "Running" },
          { value: "waiting", label: "Needs you" },
          { value: "unread", label: "Unread" },
          { value: "trash", label: "Trash" },
        ],
        children: [
          {
            /* A switch, not a sixth position: hiding is something the list
               stops doing, and reading what it hid used to cost you the list
               itself. On, the hidden threads come back as a group of their
               own under the list, each still carrying its own Unhide. */
            key: "sidebarShowHidden",
            icon: EyeOff,
            title: "Hidden threads",
            description:
              "A Hidden group under the list holding the threads you hid. Off, they are out of every list, as hiding means.",
          },
        ],
      },
      {
        key: "sidebarWithin",
        icon: CalendarClock,
        title: "Active in",
        description: "Hide threads that have not had a turn inside this window.",
        options: [
          { value: "any", label: "Any time" },
          { value: "day", label: "24 hours" },
          { value: "week", label: "7 days" },
          { value: "month", label: "30 days" },
        ],
      },
    ],
  },
  {
    id: "sidebar-rows",
    scope: "interface",
    label: "Rows",
    hint: "What each thread row says.",
    items: [
      {
        key: "sidebarCompact",
        icon: Rows3,
        title: "Compact rows",
        description: "Shorter thread and settings-navigation rows, and tighter sub thread rails, so more of a long list fits.",
      },
      {
        key: "sidebarAgentIcon",
        icon: UserRound,
        title: "Agent mark",
        description: "The agent's mark at the start of each row.",
      },
      {
        /* Beside the agent's, not instead of it: a row is one (profile, agent)
           pair in one project, and the two marks are the pair a chat tab's
           face already wears. Off by default — the title is what the row is
           for, and a second disc costs it width on a phone. */
        key: "sidebarProjectIcon",
        icon: FolderOpen,
        title: "Project mark",
        description:
          "The project's mark beside the agent's, on each thread's row — the same pair a chat tab wears. A project with no logo draws its initial.",
      },
      {
        key: "sidebarShowAge",
        icon: Clock,
        title: "Time since last turn",
        description: "How long ago a thread last spoke, at the row's end.",
      },
      {
        key: "sidebarShowProject",
        icon: FolderOpen,
        title: "Project name",
        description: "Name the project on each row of a flat list. It is always in the row's tooltip.",
      },
    ],
  },
  {
    id: "sidebar-subs",
    scope: "interface",
    label: "Sub threads",
    hint: "The asks and workflow steps listed under the thread that started them. They follow Compact rows.",
    items: [
      {
        key: "sidebarSubThreads",
        icon: ListTree,
        title: "Show",
        description:
          "All lists every sub thread. Active only keeps the ones running, waiting on you or failed, and the one open; Hidden lists none.",
        options: [
          { value: "all", label: "All" },
          { value: "active", label: "Active" },
          { value: "off", label: "Hidden" },
        ],
        children: [
          {
            key: "sidebarSubAgentIcon",
            icon: UserRound,
            title: "Agent mark",
            description: "The agent's mark at the start of a sub thread's row.",
          },
          {
            key: "sidebarSubAge",
            icon: Clock,
            title: "Time since last turn",
            description: "How long ago a sub thread last spoke, at its row's end.",
          },
        ],
      },
    ],
  },
  {
    id: "sidebar-sections",
    scope: "interface",
    label: "Sections",
    hint: "What else the sidebar carries.",
    items: [
      {
        key: "sidebarShowPinned",
        icon: Pin,
        title: "Pinned group",
        description: "Pinned threads above the list. Off, a pinned thread is listed like any other.",
      },
      {
        key: "sidebarShowPlaces",
        icon: Compass,
        title: "Places",
        description: "The page rows under New tab. They stay one search away in the command palette.",
      },
    ],
  },
]

const GROUPS: Category[] = [
  ...TRANSCRIPT_GROUPS.map((group) => ({ ...group, scope: "transcript" as const })),
  ...INTERFACE_GROUPS,
]

const describe = (item: Item, options: LayoutOptions): string =>
  typeof item.description === "function" ? item.description(options) : item.description

const choicesOf = (item: ChoiceItem, options: LayoutOptions): Choice[] =>
  typeof item.options === "function" ? item.options(options) : item.options

/** Every key under these items, children included — what Reset counts. */
function keysOf(items: Item[]): (keyof LayoutOptions)[] {
  return items.flatMap((item) => [item.key, ...keysOf(item.children ?? [])])
}

/** The items a search leaves: one that matches keeps all its children (they
    are its context); one that does not keeps only the children that do, and
    is kept for them — a child's row makes no sense without its parent's. */
function filterItems(items: Item[], options: LayoutOptions, matches: (...values: string[]) => boolean): Item[] {
  return items.flatMap((item) => {
    const labels = isSwitch(item) ? [] : choicesOf(item, options).map((choice) => choice.label)
    if (matches(item.title, describe(item, options), ...labels)) return [item]
    const children = filterItems(item.children ?? [], options, matches)
    return children.length ? [{ ...item, children }] : []
  })
}

function ToolLayoutPreview({ layout, variant }: { layout: ToolLayout; variant: ToolVariant }) {
  const line = "h-1 rounded-full bg-muted-foreground/35"
  const node = "size-1.5 shrink-0 rounded-full"
  const rows = [["w-3/4"], ["w-1/2"], ["w-2/3"]]
  return (
    <span aria-hidden className="flex h-12 flex-col justify-center gap-1.5 overflow-hidden rounded-md bg-background p-1.5">
      {layout === "rail" ? (
        <span className="flex flex-col gap-1 border-l-2 border-primary/40 pl-1.5">
          <span className={cn(line, "w-3/4")} /><span className={cn(line, "w-1/2")} />
        </span>
      ) : layout === "branch" ? (
        <svg viewBox="0 0 60 36" className="h-full w-full" fill="none" strokeWidth={1.5}>
          {variant === "fork" ? (
            <>
              <path d="M5 0V36" className="stroke-primary/70" />
              <path d="M5 4V6Q5 10 9 10H12M5 22V24Q5 28 9 28H12" className="stroke-primary/70" />
              <circle cx="14" cy="10" r="2.5" className="fill-primary stroke-none" />
              <circle cx="14" cy="28" r="2.5" className="fill-primary stroke-none" />
              <path d="M20 10H44M20 28H36" className="stroke-muted-foreground/35" />
            </>
          ) : (
            <>
              <path d="M5 2V34" className="stroke-primary/70" />
              <path d="M5 14C5 18 13 16 13 22V34" className="stroke-success/70" />
              <path d="M13 26C13 30 5 28 5 34" className="stroke-success/70" />
              <circle cx="5" cy="6" r="2.5" className="fill-primary stroke-none" />
              <circle cx="13" cy="22" r="2.5" className={variant === "hollow" ? "fill-background stroke-success" : "fill-success stroke-none"} />
              <circle cx="5" cy="32" r="2.5" className="fill-primary stroke-none" />
              <path d="M22 6H44M22 22H36M22 32H40" className="stroke-muted-foreground/35" />
            </>
          )}
        </svg>
      ) : (
        <span className={cn("flex flex-col border-l pl-1.5", variant === "default" ? "gap-1" : variant === "compact" ? "gap-0.5" : "gap-1")}>
          {rows.slice(0, variant === "default" ? 2 : 3).map(([w], i) => (
            <span key={i} className="flex items-center gap-1">
              {variant !== "minimal" && <span className={cn(node, "bg-primary/60")} />}
              <span className={cn(line, w)} />
            </span>
          ))}
        </span>
      )}
    </span>
  )
}

/** A thumbnail of each shell frame, in the tool-layout tiles' vocabulary: the
    navigation in the muted ground, the dock's strip as a hairline row, the
    work as the background card, and what a layout leads with in primary. */
/** A sample line drawn with the real effect: the same `data-stream` and
    `.t-stream-w[data-tail]` markup the transcript uses, looping so the tile
    shows the effect rather than its resting state. */
function StreamEffectPreview({ effect }: { effect: LayoutOptions["streamEffect"] }) {
  const words = ["The", "answer", "is", "being", "written"]
  const [shown, setShown] = React.useState(words.length)
  React.useEffect(() => {
    if (effect === "none") return
    const timer = window.setInterval(() => setShown((n) => (n >= words.length ? 1 : n + 1)), 420)
    return () => window.clearInterval(timer)
  }, [effect, words.length])
  return (
    <span aria-hidden className="flex h-12 items-center overflow-hidden rounded-md bg-background px-2 text-xs">
      <span data-stream={effect === "none" ? undefined : effect} className="truncate">
        {words.slice(0, shown).map((word, i) => {
          const tail = shown - 1 - i
          return (
            <React.Fragment key={i}>
              {i > 0 && " "}
              <span
                className="t-stream-w"
                data-tail={tail < 4 ? String(tail) : undefined}
                style={tail < 4 ? ({ "--tail": tail, "--w": i } as React.CSSProperties) : undefined}
              >
                {word}
              </span>
            </React.Fragment>
          )
        })}
      </span>
    </span>
  )
}

/** Where the effect sits: the card, the foot of the window, or both. The bar
 *  is the window's bottom edge; the box above it is the composer. Orbit and
 *  Sonar have no screen form, so their Screen tile draws the card's effect —
 *  the same fallback the real layer makes. */
function RunScopePreview({ effect, scope }: { effect: LayoutOptions["composerRunEffect"]; scope: RunScope }) {
  const onScreen = scope !== "composer" && SCREEN_RUN_EFFECTS.includes(effect)
  const onCard = effect !== "none" && !(scope === "screen" && onScreen)
  return (
    <span aria-hidden className="relative flex h-12 flex-col justify-end overflow-hidden rounded-md bg-background px-1.5 pt-3 pb-1.5">
      {onScreen && (
        <span className="absolute inset-x-0 bottom-0 h-2.5 bg-gradient-to-t from-primary/50 to-transparent" />
      )}
      <span className={cn("relative mx-auto w-3/4 rounded-md bg-muted px-1.5 py-1 ring-1 ring-muted-foreground/15", onScreen && "mb-1")}>
        {onCard && <ComposerRunEffect effect={effect} />}
        <span className="h-1 w-1/2 rounded-full bg-muted-foreground/35" />
      </span>
    </span>
  )
}

/** A tiny composer wearing the real run effect. */
function RunEffectPreview({ effect }: { effect: LayoutOptions["composerRunEffect"] }) {
  return (
    <span aria-hidden className="flex h-12 items-end overflow-hidden rounded-md bg-background p-1.5 pt-3">
      <span className="relative flex h-6 w-full items-center gap-1 rounded-lg bg-muted px-1.5 ring-1 ring-muted-foreground/15">
        <ComposerRunEffect effect={effect} />
        <span className="h-1 w-1/2 rounded-full bg-muted-foreground/35" />
        <span className="flex-1" />
        <span className="h-2 w-3 rounded-full bg-primary/70" />
      </span>
    </span>
  )
}

function ComposerLayoutPreview({ layout }: { layout: ComposerLayout }) {
  const line = "h-1 rounded-full bg-muted-foreground/35"
  const dot = "size-1.5 shrink-0 rounded-full bg-muted-foreground/35"
  const send = "h-2 w-3 shrink-0 rounded-full bg-primary/70"
  return (
    <span aria-hidden className="flex h-12 flex-col justify-end overflow-hidden rounded-md bg-background p-1.5">
      {layout === "strip" && (
        <span className="mx-1 flex items-center gap-1 rounded-t-sm bg-muted-foreground/15 px-1 pt-0.5 pb-1">
          <span className="size-1 rounded-full bg-primary/60" />
          <span className="h-1 w-4 rounded-full bg-muted-foreground/35" />
          <span className="flex-1" />
          <span className="size-1.5 rounded-full border border-muted-foreground/40" />
        </span>
      )}
      <span className="flex flex-col gap-1 rounded-sm bg-muted p-1 ring-1 ring-muted-foreground/15">
        <span className={cn(line, "w-2/3")} />
        <span className="flex items-center gap-1">
          <span className={dot} />
          <span className={dot} />
          <span className="h-1 w-4 rounded-full bg-muted-foreground/25" />
          <span className="flex-1" />
          <span className={send} />
        </span>
      </span>
    </span>
  )
}

function ShellLayoutPreview({ layout }: { layout: ShellLayout }) {
  const line = "h-1 rounded-full bg-muted-foreground/35"
  const strip = (
    <span className="flex h-1.5 shrink-0 items-center gap-0.5 border-b border-muted-foreground/20 pb-0.5">
      <span className="h-1 w-3 rounded-full bg-primary/60" />
      <span className="h-1 w-2.5 rounded-full bg-muted-foreground/30" />
    </span>
  )
  const work = (
    <span className="flex min-w-0 flex-1 flex-col gap-1 p-1">
      {strip}
      <span className={cn(line, "w-3/4")} />
      <span className={cn(line, "w-1/2")} />
    </span>
  )
  return (
    <span aria-hidden className="flex h-12 overflow-hidden rounded-md bg-background">
      {layout === "classic" ? (
        <>
          <span className="flex w-1/3 shrink-0 flex-col gap-1 bg-muted p-1">
            <span className={cn(line, "w-2/3")} />
            <span className={cn(line, "w-full")} />
            <span className={cn(line, "w-3/4")} />
            <span className={cn(line, "w-1/2")} />
          </span>
          {work}
        </>
      ) : layout === "rail" ? (
        <>
          {/* The rail of project marks, the picked one in primary, then the
              list column it scopes. */}
          <span className="flex w-3 shrink-0 flex-col items-center gap-1 border-r border-muted-foreground/20 bg-muted py-1">
            <span className="size-1.5 rounded-full bg-primary/60" />
            <span className="size-1.5 rounded-full bg-muted-foreground/35" />
            <span className="size-1.5 rounded-full bg-muted-foreground/35" />
          </span>
          <span className="flex w-1/4 shrink-0 flex-col gap-1 bg-muted/60 p-1">
            <span className={cn(line, "w-full")} />
            <span className={cn(line, "w-2/3")} />
            <span className={cn(line, "w-3/4")} />
          </span>
          {work}
        </>
      ) : (
        /* One title bar with the search field centred, the work below it
           edge to edge; navigation is summoned, so nothing stands beside it. */
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="flex h-2.5 shrink-0 items-center gap-1 border-b border-muted-foreground/20 bg-muted px-1">
            <span className="size-1 rounded-full bg-muted-foreground/35" />
            <span className="mx-auto h-1.5 w-1/3 rounded-full bg-primary/40" />
            <span className="size-1 rounded-full bg-muted-foreground/35" />
          </span>
          {work}
        </span>
      )}
    </span>
  )
}

/** A row reaches to the card's edges so its hover ground does too — the
    card's rows sit in `px-3 @panel-sm:px-4`. */
const BLEED = "-mx-3 px-3 @panel-sm:-mx-4 @panel-sm:px-4"

/** A nested item steps in one level per depth, with a rail: the indent is
    inside the bleed, so a child's hover ground still spans the card. */
function Indent({ depth, children }: { depth: number; children: React.ReactNode }) {
  return (
    <div className={cn(depth > 0 && "border-l pl-3")} style={depth > 0 ? { marginLeft: depth * 16 } : undefined}>
      {children}
    </div>
  )
}

/** The mark, tinted while the option is on (a column of marks says what is on
    before a switch is read), and the title with a dot when it is not the
    default — the one thing you cannot read off a switch is whether it is the
    switch *you* moved. */
function rowHead(Icon: LucideIcon, title: string, on: boolean, changed: boolean) {
  return {
    icon: <Icon className={cn("size-4", on ? "text-primary" : "text-muted-foreground")} />,
    title: (
      <span className="inline-flex items-center gap-1.5">
        {title}
        {changed && <span aria-label="changed from the default" className="size-1.5 shrink-0 rounded-full bg-primary" />}
      </span>
    ),
  }
}

function SwitchRow({
  item,
  value,
  changed,
  disabled,
  depth,
}: {
  item: SwitchItem
  value: boolean
  changed: boolean
  disabled: boolean
  depth: number
}) {
  const { icon, key, title, description } = item
  return (
    /* The whole row is the target — a switch is a small thing to hit on a
       phone. Not a <label>: the Switch is a button, which is not labelable, so
       the association would be decorative and the pointer cursor a lie. */
    <div
      role="presentation"
      onClick={disabled ? undefined : () => setLayoutOption(key, !value)}
      className={cn(BLEED, "transition-colors", disabled ? "opacity-50" : "cursor-pointer hover:bg-muted")}
    >
      <Indent depth={depth}>
        <Row {...rowHead(icon, title, value && !disabled, changed)} subtitle={description}>
          {/* Stopped, or the row's own handler would toggle it straight back. */}
          <span onClick={(event) => event.stopPropagation()}>
            <Switch
              checked={value}
              disabled={disabled}
              onCheckedChange={(checked) => setLayoutOption(key, checked)}
              aria-label={title}
            />
          </span>
        </Row>
      </Indent>
    </div>
  )
}

/** A choice: a Row's head over a full-width control. Full width because three
    short words fit a phone, where a select beside two lines of text squeezed
    both. The control labels itself (`Segmented`, `ChoiceTiles`); tiles bring
    their own vertical padding. */
function ChoiceRow({
  item,
  options,
  changed,
  disabled,
  depth,
}: {
  item: ChoiceItem
  options: LayoutOptions
  changed: boolean
  disabled: boolean
  depth: number
}) {
  const choices = choicesOf(item, options)
  const value = item.value?.(options) ?? (options[item.key] as string)
  const set = (next: string) => setLayoutOption(item.key, next as never)
  return (
    <Indent depth={depth}>
      <div className={cn(disabled && "pointer-events-none opacity-50")}>
        <Row {...rowHead(item.icon, item.title, false, changed)} subtitle={describe(item, options)} />
        <div className={item.tiles ? "-mt-4" : "-mt-1 pb-3"}>
          {item.tiles ? (
            <ChoiceTiles
              label={item.title}
              value={value}
              onChange={set}
              choices={choices.map((choice) => ({
                value: choice.value,
                label: choice.label,
                hint: choice.hint,
                preview: choice.preview?.(options),
              }))}
            />
          ) : (
            <Segmented label={item.title} value={value} onChange={set} options={choices} disabled={disabled} />
          )}
        </div>
      </div>
    </Indent>
  )
}

/** One level of the tree, then each item's children one level deeper — dimmed
    under a switch that is off, hidden by their own `when`. */
function Items({
  items,
  options,
  changed,
  depth = 0,
  disabled = false,
}: {
  items: Item[]
  options: LayoutOptions
  changed: Set<keyof LayoutOptions>
  depth?: number
  disabled?: boolean
}) {
  return items.map((item) => {
    if (item.when && !item.when(options)) return null
    const on = isSwitch(item) ? options[item.key] : true
    return (
      <React.Fragment key={item.key}>
        {isSwitch(item) ? (
          <SwitchRow item={item} value={on} changed={changed.has(item.key)} disabled={disabled} depth={depth} />
        ) : (
          <ChoiceRow item={item} options={options} changed={changed.has(item.key)} disabled={disabled} depth={depth} />
        )}
        {item.children && (
          <Items items={item.children} options={options} changed={changed} depth={depth + 1} disabled={disabled || !on} />
        )}
      </React.Fragment>
    )
  })
}

/**
 * How every thread is drawn, or how the sidebar lists, on this device —
 * Settings › Appearance › Transcript / Interface (`scope`).
 *
 * It was a dialog opened from the app header; it is a part of the page now,
 * and ⌥V and the palette's row go to that page. Every category of the scope in
 * `GROUPS` is a Group, stacked. Search filters the rows within them and hides a
 * Group with nothing left.
 */
export function LayoutSettings({ scope = "transcript" }: { scope?: "transcript" | "interface" }) {
  const options = useLayoutOptions()
  const [search, setSearch] = React.useState("")
  const normalizedSearch = search.trim().toLowerCase()
  const matches = (...values: string[]) =>
    !normalizedSearch || values.some((value) => value.toLowerCase().includes(normalizedSearch))
  const groups = React.useMemo(() => GROUPS.filter((group) => group.scope === scope), [scope])
  const visibleGroups = groups.flatMap((group) => {
    const items = matches(group.label, group.hint) ? group.items : filterItems(group.items, options, matches)
    return items.length ? [{ ...group, items }] : []
  })
  /* Every key the page can move, not just the switches: the count on Reset is
     about the whole surface, and a picker changed from the default is exactly
     as much a change as a switch is. */
  const keys = React.useMemo(() => keysOf(groups.flatMap((group) => group.items)), [groups])
  const changedKeys = React.useMemo(
    () => new Set(keys.filter((key) => options[key] !== LAYOUT_DEFAULTS[key])),
    [keys, options]
  )

  const NOTE = "Display only — nothing here changes what the agent sees."
  return (
    /* A block of the page like any `Section`: the 32px rhythm above it
       (`mt-8 first:mt-0`), or the toolbar sat flush on the card before it
       on the Interface tab, where this follows the Sidebar layout group. */
    <div data-kit-block className="mt-8 min-w-0 first:mt-0">
      <Toolbar search={search} onSearch={setSearch} placeholder={`Search ${scope} options…`}>
        <Button
          variant="outline"
          size="sm"
          className="pointer-coarse:h-11"
          disabled={changedKeys.size === 0}
          onClick={() => resetLayoutOptions(keys)}
        >
          <RotateCcw data-icon="inline-start" />
          {changedKeys.size === 0
            ? "All at defaults"
            : `Reset ${changedKeys.size} change${changedKeys.size === 1 ? "" : "s"}`}
        </Button>
      </Toolbar>
      {visibleGroups.length === 0 ? (
        <Empty size="lg">No {scope} options match “{search.trim()}”.</Empty>
      ) : (
        visibleGroups.map((group) => (
          <Group key={group.id} label={group.label} hint={`${group.hint} ${NOTE}`}>
            <Items items={group.items} options={options} changed={changedKeys} />
          </Group>
        ))
      )}
    </div>
  )
}
