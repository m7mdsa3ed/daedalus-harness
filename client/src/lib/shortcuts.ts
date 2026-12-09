/* ── Keyboard shortcuts ──
   One table and one matcher, two consumers: the code that binds a key and the
   sheet that lists it (components/shortcuts-help). A binding that is not in
   SHORTCUTS is a binding nobody can find, so both sides read the same rows.

   Chords are written the way the sheet reads them — "mod+k", "esc", "up" — with
   `mod` standing for ⌘ on Apple and Ctrl everywhere else, which is what every
   handler in this app already accepted by hand.

   Where a binding lives is a scoping decision, not a style one. Global keys go
   on `window`; thread keys go on `window` too but are gated on the thread the
   URL points at, because the dock can have several transcripts mounted at once
   and only one of them is the one you are looking at; composer keys stay on the
   textarea, where the caret is the thing they are about. */
import type * as React from "react"

const APPLE =
  typeof navigator !== "undefined" &&
  /mac|iphone|ipad|ipod/i.test(navigator.platform || navigator.userAgent)

/** `KeyboardEvent.key`, in the vocabulary the chords are written in. */
function normalizeKey(event: KeyboardEvent | React.KeyboardEvent): string {
  let k = event.key.toLowerCase()
  /* macOS's Option is a character layer: ⌥P types "π", so every alt+letter
     chord would be dead there. The physical key is what the chord means. */
  const code = /^(?:Key([A-Z])|Digit(\d))$/.exec(event.code ?? "")
  if (event.altKey && code && !/^[a-z0-9]$/.test(k)) k = (code[1] ?? code[2]).toLowerCase()
  if (k === "escape") return "esc"
  if (k === " " || k === "spacebar") return "space"
  if (k.startsWith("arrow")) return k.slice(5)
  return k
}

export function matchesChord(
  event: KeyboardEvent | React.KeyboardEvent,
  chord: string
): boolean {
  const parts = chord.toLowerCase().split("+")
  const key = parts.pop() ?? ""
  const mods = new Set(parts)
  if (event.metaKey || event.ctrlKey ? !mods.has("mod") : mods.has("mod")) return false
  if (event.altKey !== mods.has("alt")) return false
  /* Shift is a modifier only for keys that mean something without it: "?" IS
     shift+/ on most layouts, and requiring the modifier too would never match. */
  const shiftMatters = key.length > 1 || /^[a-z0-9]$/.test(key)
  if (shiftMatters && event.shiftKey !== mods.has("shift")) return false
  return normalizeKey(event) === key
}

/** True while the event is going into something being typed into — the one
    place a bare letter or digit must never be a command. */
export function isTypingTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null
  if (!el || !el.tagName) return false
  const tag = el.tagName.toLowerCase()
  return tag === "input" || tag === "textarea" || tag === "select" || el.isContentEditable
}

/** True while the event is going into something Enter or Space already
    activates. A focused button must not answer twice — once as itself and once
    as the shortcut. */
export function isInteractiveTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null
  return !!el?.closest?.('button,a[href],summary,[role="button"],[role="link"]')
}

/** A dialog, menu or popup is open, so Escape belongs to it and not to us.
    Base UI unmounts its popups when closed, so presence is the whole test. */
export function overlayOpen(): boolean {
  return !!document.querySelector(
    '[role="dialog"],[role="alertdialog"],[role="menu"],[role="listbox"]'
  )
}

const SYMBOLS: Record<string, string> = {
  mod: APPLE ? "⌘" : "Ctrl",
  shift: APPLE ? "⇧" : "Shift",
  alt: APPLE ? "⌥" : "Alt",
  esc: "Esc",
  enter: APPLE ? "↩" : "Enter",
  up: "↑",
  down: "↓",
  left: "←",
  right: "→",
  space: "Space",
}

/** A chord as the keycaps to print for it, in order. */
export function chordKeys(chord: string): string[] {
  return chord
    .split("+")
    .map((part) => SYMBOLS[part] ?? (part.length === 1 ? part.toUpperCase() : part))
}

/** A chord on one line, for somewhere too narrow for keycaps. */
export function formatChord(chord: string): string {
  const caps = chordKeys(chord)
  // Apple stacks its glyphs; everywhere else the plus is what people write.
  return APPLE ? caps.join("") : caps.join("+")
}

/** The chord a keypress spells, in this module's vocabulary — the inverse of
    `matchesChord`, and what the settings recorder writes down. Returns null for
    a press that is only modifiers, which is every intermediate state of typing
    a chord. */
export function chordFromEvent(event: KeyboardEvent | React.KeyboardEvent): string | null {
  const key = normalizeKey(event)
  if (["shift", "control", "alt", "meta", "os", "dead", "unidentified"].includes(key)) return null
  const parts: string[] = []
  if (event.metaKey || event.ctrlKey) parts.push("mod")
  if (event.altKey) parts.push("alt")
  /* Shift is part of the chord only where the key means something without it —
     the same rule `matchesChord` applies, or a recorded chord would never match
     the press that recorded it. */
  if (event.shiftKey && (key.length > 1 || /^[a-z0-9]$/.test(key))) parts.push("shift")
  parts.push(key)
  return parts.join("+")
}

/* ── What the browser (or the OS) already does with a chord ──
   A shortcut the app binds is not automatically a shortcut the app *gets*.
   Three cases, and the settings page has to tell them apart rather than
   promising a binding it cannot deliver:

   - `reserved: "hard"` — the browser keeps the key. Chrome and Edge never
     deliver ⌘/Ctrl+N, T, W or Q to the page at all, so `preventDefault` has
     nothing to cancel and the binding is dead in a tab. It still works in the
     installed desktop app, where the page is the whole window.
   - `reserved: "soft"` — the browser has a default (Save, Print, Find…) but the
     page is allowed to cancel it. This is what "Override the browser" is for.
   - absent — nobody else wants it.

   Written against Chromium, which is what the PWA and the Electron shell both
   are; Firefox and Safari are a little more permissive, never less. */
export type ReservedKind = "hard" | "soft"

export interface ReservedChord {
  /** What the browser does with it, in words, for the warning. */
  action: string
  reserved: ReservedKind
}

const RESERVED: Record<string, ReservedChord> = {
  "mod+n": { action: "New window", reserved: "hard" },
  "mod+shift+n": { action: "New incognito window", reserved: "hard" },
  "mod+t": { action: "New tab", reserved: "hard" },
  "mod+shift+t": { action: "Reopen the last closed tab", reserved: "hard" },
  "mod+w": { action: "Close the tab", reserved: "hard" },
  "mod+shift+w": { action: "Close the window", reserved: "hard" },
  "mod+q": { action: "Quit the browser", reserved: "hard" },
  "mod+shift+q": { action: "Quit the browser", reserved: "hard" },
  "mod+r": { action: "Reload the page", reserved: "hard" },
  "mod+shift+r": { action: "Hard reload", reserved: "hard" },
  "mod+l": { action: "Focus the address bar", reserved: "hard" },
  "mod+tab": { action: "Switch browser tabs", reserved: "hard" },
  "mod+shift+tab": { action: "Switch browser tabs", reserved: "hard" },
  "alt+left": { action: "Go back", reserved: "soft" },
  "alt+right": { action: "Go forward", reserved: "soft" },
  "mod+s": { action: "Save the page", reserved: "soft" },
  "mod+p": { action: "Print", reserved: "soft" },
  "mod+f": { action: "Find in page", reserved: "soft" },
  "mod+g": { action: "Find next", reserved: "soft" },
  "mod+o": { action: "Open a file", reserved: "soft" },
  "mod+d": { action: "Bookmark the page", reserved: "soft" },
  "mod+j": { action: "Downloads", reserved: "soft" },
  "mod+h": { action: "History", reserved: "soft" },
  "mod+k": { action: "Search from the address bar", reserved: "soft" },
  "mod+e": { action: "Search from the address bar", reserved: "soft" },
  "mod+u": { action: "View source", reserved: "soft" },
  "mod+shift+p": { action: "New private window", reserved: "soft" },
  "mod+shift+o": { action: "Bookmark manager", reserved: "soft" },
  "mod+shift+j": { action: "Developer tools", reserved: "soft" },
  "mod+shift+i": { action: "Developer tools", reserved: "soft" },
  "mod+shift+c": { action: "Inspect element", reserved: "soft" },
  "mod+shift+delete": { action: "Clear browsing data", reserved: "soft" },
  "mod+plus": { action: "Zoom in", reserved: "soft" },
  "mod+-": { action: "Zoom out", reserved: "soft" },
  "mod+0": { action: "Reset zoom", reserved: "soft" },
  f1: { action: "Browser help", reserved: "soft" },
  f3: { action: "Find next", reserved: "soft" },
  f5: { action: "Reload the page", reserved: "hard" },
  f6: { action: "Cycle browser panes", reserved: "soft" },
  f11: { action: "Full screen", reserved: "soft" },
  f12: { action: "Developer tools", reserved: "hard" },
}

/** What else wants this chord, if anything. */
export function reservedChord(chord: string): ReservedChord | undefined {
  return RESERVED[chord.toLowerCase()]
}

export type ShortcutScope = "Global" | "Thread" | "Editor" | "Composer" | "Questions"

export type ShortcutId =
  | "palette"
  | "assistant"
  | "newThread"
  | "sidebar"
  | "help"
  | "tabJump"
  | "nextTab"
  | "prevTab"
  | "closeTab"
  | "splitRight"
  | "splitDown"
  | "fillPanel"
  | "fullscreen"
  | "nextPane"
  | "prevPane"
  | "resizePane"
  | "moveTab"
  | "sendTab"
  | "equalizePanes"
  | "reopenPanel"
  | "tabBack"
  | "tabForward"
  | "terminal"
  | "changeModel"
  | "cycleSetup"
  | "changeProject"
  | "chooseMcp"
  | "threadSearch"
  | "sendReview"
  | "viewOptions"
  | "voiceCall"
  | "voiceNote"
  | "voiceMute"
  | "sidebarFilter"
  | "send"
  | "steer"
  | "historyPrev"
  | "historyNext"
  | "historyLeave"
  | "completionWord"
  | "completionRequest"
  | "threadStop"
  | "questionSkip"
  | "questionChoose"
  | "questionAccept"
  | "openSettings"
  | "openInbox"
  | "copyLastReply"
  | "scrollToBottom"
  | "pinThread"
  | "forkThread"
  | "focusComposer"
  | "attachFile"

export interface ShortcutDef {
  /** Stable name. What a rebinding is stored against, so renaming the label
      cannot orphan somebody's custom chord. */
  id: ShortcutId
  scope: ShortcutScope
  label: string
  /** The chords it ships with. The first is the one the sheet leads with, and
      what "Reset" puts back. */
  chords: string[]
  /** Printed instead of the chords when the real binding is a range. */
  display?: string[]
  note?: string
  /** False for a key whose meaning is the key — Enter sends, Escape backs out,
      the arrows walk the history, a digit picks the option it names. These are
      listed in settings so the sheet stays complete, but they are not offered a
      recorder: rebinding Enter is not a preference, it is a broken composer. */
  rebindable?: boolean
}

/* The chords handlers bind, named once so a rename cannot desync the sheet from
   the key. Anything not referenced here is a key some component owns privately
   (the slash menu's arrows, the questionnaire's digits). */
export const KEYS = {
  palette: "mod+k",
  newThread: "mod+n",
  sidebar: "mod+b",
  /** The voice assistant: hold to talk, tap to open it on a text line. */
  assistant: "mod+shift+space",
  help: ["mod+/", "?"],
  send: "mod+enter",
  /** Into the running turn, past the queue. ⌘/Ctrl+Enter is the one people
      reach for while an agent is working — it used to send, which while a turn
      is running means *queue*, so the deliberate chord asked for the ordinary
      thing and the ordinary chord asked for nothing in particular. Both spell
      "steer" now; ⇧ survives as the older muscle memory. */
  steer: ["mod+enter", "mod+shift+enter"],
  historyPrev: "up",
  historyNext: "down",
  /** The tab strip, on the browser's own pair *and* on a pair that works in a
      browser tab. `mod+tab` is ⌘/Ctrl+Tab, which is the chord people reach for
      — and Chromium keeps it, so it fires in the desktop shell (where the page
      is the whole window) and not on the web, which is the same bargain
      `tabJump`'s ⌘1…9 and `reopenPanel`'s ⌘⇧T already make; `RESERVED` says
      so on the settings row rather than leaving it to be found by pressing.
      Ctrl+Tab cannot be spelled aside from that — `matchesChord` folds Control
      into `mod` by design — so the way to a chord that works everywhere is
      Alt: ⌥/Alt+↓ and ↑ are unclaimed by every browser and by the OS, and are
      the pair the tab's own menu prints beside "Next tab" / "Previous tab". */
  nextTab: ["mod+tab", "alt+down"],
  prevTab: ["mod+shift+tab", "alt+up"],
  /** Close this tab. Not ⌘/Ctrl+W: Electron gives that to close-window, so it
      would quit the app rather than close a tab — the reason `splitRight` is
      not ⌘W either. Alt+W is free in both browsers. */
  closeTab: ["alt+w"],
  /** Skip the question, reject the permission, stop the turn — in that order. */
  escape: "esc",
  /** Workspace. Not `mod+w`: Electron gives that to close-window, and a chord
      that closes the app when the dock is empty is not a panel shortcut. */
  splitRight: "mod+\\",
  /** The other axis of the pair, with the other mnemonic to match: the backslash
      next to ⌘ is "put it beside", and ⇧ adds the "down" that `↓` already
      spells for the tab strip. */
  splitDown: "mod+shift+\\",
  reopenPanel: "mod+shift+t",
  /** The tab's own Back and Forward. ⌘[ / ⌘] is the editors' and Safari's
      pair, free in every browser, and Alt+←/→ is already the pane walk. */
  tabBack: "mod+[",
  tabForward: "mod+]",
  /** Make the panel in front fill the dock. Not `mod+shift+f` — that is Search
      across files — and not ⌘↩, which the composer owns. */
  fillPanel: "mod+shift+m",
  /** The whole window, not the dock: the sidebar goes and the browser is asked
      for full screen. Not F11 (the browser's own, which would race ours) and not
      `mod+shift+f`, which is Search across files. */
  fullscreen: "mod+alt+f",
  /** The columns of a split. Alt+←/→ is the sideways sibling of the tab walk's
      Alt+↓/↑ (a strip is a list, a split is a row), and Alt+Shift+arrows moves
      the divider the way the arrow points. Neither is ⌘/Ctrl+Shift+arrow: that
      selects by word in the composer, which has the caret nearly always. */
  nextPane: "alt+right",
  prevPane: "alt+left",
  resizePane: ["alt+shift+left", "alt+shift+right", "alt+shift+up", "alt+shift+down"],
  /** Reorder the tab in front within its strip: a browser's own pair (Ctrl+Shift+
      PageUp/PageDown), which Chromium keeps on the web and the desktop shell lets
      through. */
  moveTab: ["mod+shift+pageup", "mod+shift+pagedown"],
  /** Send the tab in front to the pane that way, or into a new one beside it
      when there is none. ⌘/Ctrl+Alt+arrows: the Alt+arrows walk panes, Alt+Shift
      resizes, and adding the modifier that means "this tab, not the view" keeps
      the family together. */
  sendTab: ["mod+alt+left", "mod+alt+right", "mod+alt+up", "mod+alt+down"],
  equalizePanes: "mod+alt+0",
  /** VS Code's panel chord, not its ⌃` terminal one: `matchesChord` folds Ctrl
      into `mod` by design (⌘ on Apple, Ctrl elsewhere), so a standalone `ctrl`
      is not part of the vocabulary — and ⌘` is macOS's own "cycle windows",
      which this app should not be taking. */
  terminal: "mod+j",
  /** The three that open a chooser rather than doing a thing. Alt+letter, the
      same well the tab strip's keys came out of: every ⌘/Ctrl letter with a
      mnemonic worth having is either Chromium's (⌘M, ⌘P, ⌘L) or already
      spoken for here, and ⌥M/⌥P/⌥V are claimed by no browser and no OS. */
  changeModel: "alt+m",
  /** ⌥M's menu, without the menu: the next of its Recent rows. */
  cycleSetup: "alt+shift+m",
  changeProject: "alt+p",
  /** S for servers — the menu is "MCP servers"; ⌥T is the sidebar filter's. */
  chooseMcp: "alt+s",
  threadSearch: "mod+f",
  viewOptions: "alt+v",
  /**
   * Start or end a voice call on the thread in front of you: C for call. The
   * row has one voice key, so this *picks* the call before it runs it — a chord
   * that did nothing until you had found the fold would be the key not
   * answering for the mode it names.
   */
  voiceCall: "alt+c",
  /** Start or stop a dictated note: D for dictation. */
  voiceNote: "alt+d",
  /** Mute and unmute the mic during a call: U for the unmute you reach for. */
  voiceMute: "alt+u",
  /** Filter the sidebar's loaded threads. Alt+T for Threads: ⌘F is the transcript's find, and ⌘⇧F the file search. */
  sidebarFilter: "alt+t",
  /** Send the pending review comments — answered only while the focus is in
      the inspector, so the composer keeps its own ⌘↵. */
  sendReview: "mod+enter",
  /** Take the next word of a ghost suggestion. ⌘/Ctrl+→ is the editors' own
      "accept word"; it is only taken while a ghost is drawn, so the caret's
      word jump is untouched otherwise. */
  completionWord: "mod+right",
  /** Ask for a suggestion now. Alt+\\ is the editors' "trigger inline
      suggestion"; macOS's Option types a character there, so ⌘I sits beside it. */
  completionRequest: ["alt+\\", "mod+i"],
} as const

export const SHORTCUTS: ShortcutDef[] = [
  { id: "palette", scope: "Global", label: "Command palette", chords: [KEYS.palette], rebindable: true },
  { id: "newThread", scope: "Global", label: "New tab", chords: [KEYS.newThread], rebindable: true },
  { id: "sidebar", scope: "Global", label: "Toggle the sidebar", chords: [KEYS.sidebar], rebindable: true },
  {
    id: "assistant",
    scope: "Global",
    label: "Talk to the assistant",
    chords: [KEYS.assistant],
    rebindable: true,
    note: "Hold to speak and release to send; a tap opens it to type.",
  },
  {
    id: "tabJump",
    scope: "Global",
    label: "Jump to a tab in this group",
    chords: ["mod+1"],
    display: [SYMBOLS.mod + "1…9"],
    note: "Counts the tabs in the group you are looking at, which is every open thread until the workspace is split.",
  },
  {
    id: "nextTab",
    scope: "Global",
    label: "Next tab",
    chords: [...KEYS.nextTab],
    rebindable: true,
    note: "Walks around the group you are looking at, wrapping at the ends. Alt+↓ works everywhere; ⌘/Ctrl+Tab is Chromium's own, so it fires in the desktop app rather than in a browser tab.",
  },
  {
    id: "prevTab",
    scope: "Global",
    label: "Previous tab",
    chords: [...KEYS.prevTab],
    rebindable: true,
  },
  {
    id: "closeTab",
    scope: "Global",
    label: "Close the tab you are looking at",
    chords: [...KEYS.closeTab],
    rebindable: true,
    note: "A tab that refuses to close — a terminal whose shell is still busy — is left open.",
  },
  {
    id: "splitRight",
    scope: "Global",
    label: "Split the panel to the right",
    chords: [KEYS.splitRight],
    rebindable: true,
    note: "Makes a second column and puts *this* panel in it. A tab landing in the empty column fills it; the tab you left goes back when you fill it.",
  },
  {
    id: "splitDown",
    scope: "Global",
    label: "Split the panel downward",
    chords: [KEYS.splitDown],
    rebindable: true,
  },
  {
    id: "fillPanel",
    scope: "Global",
    label: "Fill the panel with this tab",
    chords: [KEYS.fillPanel],
    rebindable: true,
    note: "Takes back the split: the column in front of you fills the dock, and switching to another column empties it again.",
  },
  {
    id: "fullscreen",
    scope: "Global",
    label: "Full screen",
    chords: [KEYS.fullscreen],
    rebindable: true,
    note: "The tab in front fills the window: its column fills the dock, the sidebar is put away and the browser goes full screen. The same chord, or Esc where the browser owns it, puts everything back.",
  },
  {
    id: "nextPane",
    scope: "Global",
    label: "Next pane of a split",
    chords: [KEYS.nextPane],
    rebindable: true,
    note: "Moves to the next column or row, wrapping at the end. The browser has Back and Forward on these keys; the app takes them unless Override is off.",
  },
  {
    id: "prevPane",
    scope: "Global",
    label: "Previous pane of a split",
    chords: [KEYS.prevPane],
    rebindable: true,
  },
  {
    id: "resizePane",
    scope: "Global",
    label: "Resize the pane you are in",
    chords: [...KEYS.resizePane],
    display: [`${SYMBOLS.alt}+${SYMBOLS.shift}+←↑↓→`],
    note: "Moves the divider the way the arrow points: the pane grows toward a neighbour, and shrinks away from the edge. Hold the keys to keep going.",
  },
  {
    id: "moveTab",
    scope: "Global",
    label: "Move the tab left or right",
    chords: [...KEYS.moveTab],
    display: [`${SYMBOLS.mod}+${SYMBOLS.shift}+PgUp / PgDn`],
    note: "Reorders the tab in front within its strip. A pinned tab stays in front of the unpinned ones.",
  },
  {
    id: "sendTab",
    scope: "Global",
    label: "Send the tab to the pane beside it",
    chords: [...KEYS.sendTab],
    display: [`${SYMBOLS.mod}+${SYMBOLS.alt}+←↑↓→`],
    note: "Moves the tab in front into the neighbouring pane that way, or splits a new one off when there is none (a pane's only tab stays put).",
  },
  {
    id: "equalizePanes",
    scope: "Global",
    label: "Make the panes even",
    chords: [KEYS.equalizePanes],
    rebindable: true,
    note: "Gives the row and the column you are in equal shares; the same as double-clicking a divider.",
  },
  {
    id: "terminal",
    scope: "Global",
    label: "Open a terminal",
    chords: [KEYS.terminal],
    rebindable: true,
    note: "A shell on the Daedalus server, in the current thread's project directory.",
  },
  {
    id: "reopenPanel",
    scope: "Global",
    label: "Reopen the last closed panel",
    chords: [KEYS.reopenPanel],
    rebindable: true,
    note: "Walks back through the last ten, the way a browser reopens tabs.",
  },
  {
    id: "tabBack",
    scope: "Global",
    label: "Back in this tab",
    chords: [KEYS.tabBack],
    rebindable: true,
    note: "Returns the tab to what it showed before you navigated it — a thread, a page or a settings section. Does nothing when the tab has not been anywhere else.",
  },
  {
    id: "tabForward",
    scope: "Global",
    label: "Forward in this tab",
    chords: [KEYS.tabForward],
    rebindable: true,
  },
  { id: "help", scope: "Global", label: "Keyboard shortcuts", chords: [...KEYS.help], rebindable: true },
  {
    id: "sidebarFilter",
    scope: "Global",
    label: "Filter threads in the sidebar",
    chords: [KEYS.sidebarFilter],
    rebindable: true,
    note: "Narrows the threads already loaded by title, project or agent; the command palette is the deep search.",
  },
  {
    id: "viewOptions",
    scope: "Global",
    label: "View options",
    chords: [KEYS.viewOptions],
    rebindable: true,
    note: "How transcripts are drawn on this device — the same dialog the sliders in the header open.",
  },

  {
    id: "voiceCall",
    scope: "Thread",
    label: "Start or end a voice call",
    chords: [KEYS.voiceCall],
    rebindable: true,
    note: "On the thread in front of you, once a voice backend is set up in Settings › Voice. Picks the call as what the composer's voice key runs, then starts it.",
  },
  {
    id: "voiceNote",
    scope: "Thread",
    label: "Start or stop a voice note",
    chords: [KEYS.voiceNote],
    rebindable: true,
    note: "Dictates into the composer with the browser's own speech recognition, and picks the note as what the composer's voice key runs.",
  },
  {
    id: "voiceMute",
    scope: "Thread",
    label: "Mute or unmute the microphone",
    chords: [KEYS.voiceMute],
    rebindable: true,
    note: "Only during a voice call. Not with push-to-talk on, where the mic is the Hold to talk button.",
  },
  {
    id: "changeModel",
    scope: "Thread",
    label: "Change model and options",
    chords: [KEYS.changeModel],
    rebindable: true,
    note: "Opens the composer's config menu — agent, profile, model, effort, mode and the agent's own options — on the thread in front of you.",
  },
  {
    id: "cycleSetup",
    scope: "Thread",
    label: "Cycle recent setups",
    chords: [KEYS.cycleSetup],
    rebindable: true,
    note: "Moves the thread in front of you to the next of the config menu's Recent setups (profile, model and effort), wrapping round. Each press goes one further.",
  },
  {
    id: "changeProject",
    scope: "Thread",
    label: "Change project",
    chords: [KEYS.changeProject],
    rebindable: true,
    note: "Opens the composer's project picker. Only until the first message: a started thread's project is the agent's cwd, so the row reads it out instead of offering it.",
  },
  {
    id: "chooseMcp",
    scope: "Thread",
    label: "Pick MCP servers",
    chords: [KEYS.chooseMcp],
    rebindable: true,
    note: "Opens the session settings menu on its MCP servers row. Space toggles a server; on a started thread the pick applies on the next send.",
  },
  {
    id: "threadSearch",
    scope: "Thread",
    label: "Search this thread",
    chords: [KEYS.threadSearch],
    rebindable: true,
    note: "Search the current thread's full transcript from the command palette.",
  },
  {
    id: "sendReview",
    scope: "Thread",
    label: "Send review comments",
    chords: [KEYS.sendReview],
    rebindable: true,
    note: "Only while the focus is in the inspector's Changes tab: the pending line comments go to the agent as one message, queued behind a running turn like any other.",
  },

  {
    id: "send",
    scope: "Composer",
    label: "Send",
    chords: ["enter"],
    note: "While the agent is working this queues the message for when it finishes, or steers it into the running turn if Settings › Keyboard says so. Shift+Enter inserts a newline. The send menu beside the button can swap the two (Enter breaks the line, the steer chord sends). On touch it is always the other way round — Return is a newline and the send button sends.",
  },
  {
    id: "steer",
    scope: "Composer",
    label: "Steer the running turn",
    chords: [...KEYS.steer],
    rebindable: true,
    note: "Sends into the turn already running instead of queueing behind it — or queues, when a plain send is set to steer. With nothing running it is an ordinary send.",
  },
  {
    id: "historyPrev",
    scope: "Composer",
    label: "Previous prompt",
    chords: [KEYS.historyPrev],
    note: "From the start of the composer, the way a shell recalls a command.",
  },
  { id: "historyNext", scope: "Composer", label: "Next prompt", chords: [KEYS.historyNext] },
  {
    id: "historyLeave",
    scope: "Composer",
    label: "Leave the prompt history",
    chords: [KEYS.escape],
    note: "Puts back whatever you had typed before you started walking back.",
  },

  {
    id: "completionWord",
    scope: "Composer",
    label: "Accept the next word of a suggestion",
    chords: [KEYS.completionWord],
    rebindable: true,
    note: "Only while a suggestion is drawn; Tab takes all of it and Escape drops it. Needs a completion model (Settings › AI › Composer).",
  },
  {
    id: "completionRequest",
    scope: "Composer",
    label: "Suggest a completion now",
    chords: [...KEYS.completionRequest],
    rebindable: true,
    note: "Asks at once, at the caret, for a longer gap than the one a pause asks for, even where a suggestion was just dropped.",
  },

  {
    id: "threadStop",
    scope: "Thread",
    label: "Stop the running turn",
    chords: [KEYS.escape],
    note: "When nothing is waiting on an answer.",
  },

  {
    id: "questionSkip",
    scope: "Questions",
    label: "Skip the question / reject the permission",
    chords: [KEYS.escape],
    note: "Skipping is a real answer — the agent is told you passed and the turn carries on.",
  },
  {
    id: "questionChoose",
    scope: "Questions",
    label: "Choose an option",
    chords: ["1"],
    display: ["1…9"],
    note: "While the composer does not have focus.",
  },
  {
    id: "questionAccept",
    scope: "Questions",
    label: "Take the recommended option",
    chords: ["enter"],
    note: "While the composer does not have focus.",
  },
  {
    id: "openSettings",
    scope: "Global",
    label: "Open settings",
    chords: ["mod+,"],
  },
  {
    id: "openInbox",
    scope: "Global",
    label: "Open pending inbox",
    chords: ["mod+shift+i"],
  },
  {
    id: "copyLastReply",
    scope: "Thread",
    label: "Copy last reply",
    chords: ["mod+shift+c"],
  },
  {
    id: "scrollToBottom",
    scope: "Thread",
    label: "Jump to bottom",
    chords: ["mod+end"],
  },
  {
    id: "pinThread",
    scope: "Thread",
    label: "Pin or unpin thread",
    chords: ["alt+p"],
  },
  {
    id: "forkThread",
    scope: "Thread",
    label: "Fork thread",
    chords: [],
    note: "Unbound by default — assign a chord in Settings.",
  },
  {
    id: "focusComposer",
    scope: "Composer",
    label: "Focus composer",
    chords: ["/"],
    note: "When not typing in a field.",
  },
  {
    id: "attachFile",
    scope: "Composer",
    label: "Attach file",
    chords: ["mod+u"],
  },
]

export const SHORTCUT_SCOPES: ShortcutScope[] = ["Global", "Thread", "Editor", "Composer", "Questions"]

export const shortcutDef = (id: ShortcutId): ShortcutDef =>
  SHORTCUTS.find((entry) => entry.id === id) ?? SHORTCUTS[0]

/** The chords a shortcut ships with. */
export const defaultChords = (id: ShortcutId): string[] => shortcutDef(id).chords
