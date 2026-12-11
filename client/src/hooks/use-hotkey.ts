import * as React from "react"

import { useBinding } from "@/lib/keybindings"
import { matchesChord, SHORTCUTS, type ShortcutId } from "@/lib/shortcuts"
import { oneOf, useModelTool } from "@/lib/model-context"

export type HotkeyScope = "modal" | "composer" | "panel" | "global"

const SCOPE_ORDER: readonly HotkeyScope[] = ["modal", "composer", "panel", "global"]

interface HotkeyEntry {
  scope: HotkeyScope
  chords: readonly string[]
  allowRepeat: boolean
  override: boolean
  handlerRef: React.RefObject<(event: KeyboardEvent) => boolean | void>
}

const entries = new Set<HotkeyEntry>()

function dispatch(event: KeyboardEvent): void {
  if (event.defaultPrevented) return
  // Snapshot per scope in reverse insertion order so later-mounted handlers
  // within the same scope run first, matching React effect mount order.
  for (const scope of SCOPE_ORDER) {
    const list: HotkeyEntry[] = []
    for (const entry of entries) {
      if (entry.scope === scope) list.push(entry)
    }
    for (let i = list.length - 1; i >= 0; i--) {
      const entry = list[i]
      if (event.repeat && !entry.allowRepeat) continue
      if (!entry.chords.some((chord) => matchesChord(event, chord))) continue
      if (entry.handlerRef.current(event) === false) continue
      if (entry.override) event.preventDefault()
      return
    }
  }
}

function registerEntry(entry: HotkeyEntry): () => void {
  if (entries.size === 0) {
    window.addEventListener("keydown", dispatch)
  }
  entries.add(entry)
  return () => {
    entries.delete(entry)
    if (entries.size === 0) {
      window.removeEventListener("keydown", dispatch)
    }
  }
}

export interface HotkeyOptions {
  enabled?: boolean
  allowRepeat?: boolean
  scope?: HotkeyScope
  override?: boolean
}

/**
 * Bind one or more chords through the central `window` keydown dispatcher.
 *
 * The handler is held in a ref, so the entry is registered once and still sees
 * the current closure. `enabled` is how a shortcut gets scoped: several
 * transcripts can be mounted in the dock at once, and only the one the URL
 * points at may answer for Escape.
 *
 * Returning `false` declines the key: nothing is cancelled and dispatch
 * continues to lower-priority handlers.
 */
export function useHotkey(
  chords: string | readonly string[],
  handler: (event: KeyboardEvent) => boolean | void,
  options?: HotkeyOptions
): void {
  const enabled = options?.enabled ?? true
  const allowRepeat = options?.allowRepeat ?? false
  const scope = options?.scope ?? "global"
  const override = options?.override ?? false
  // A literal array argument is a new array every render; its contents are what
  // the effect actually depends on.
  const key = typeof chords === "string" ? chords : chords.join(" ")
  const list = React.useMemo(() => (key ? key.split(" ") : []), [key])

  const ref = React.useRef(handler)
  ref.current = handler

  React.useEffect(() => {
    if (!enabled || list.length === 0) return
    return registerEntry({
      scope,
      chords: list,
      allowRepeat,
      override,
      handlerRef: ref,
    })
  }, [enabled, allowRepeat, scope, override, list])
}

/**
 * Bind a *named* shortcut — the chords the reader has it on (lib/keybindings),
 * not the ones the release ships.
 *
 * It is also what settles the override question, in one place: with "Override
 * the browser" on (the default, and what every handler here used to do by hand)
 * the event is cancelled, so ⌘S saves the file instead of the page; with it off
 * the app still acts and the browser's own default is left alone. A handler
 * bound this way must therefore not call `preventDefault` itself — that is the
 * preference saying one thing and the code another.
 *
 * A handler that returns `false` declines the key: nothing is cancelled and the
 * event carries on, which is how a guard that only *sometimes* owns the chord
 * is expressed (`?` typed into a prompt is a character, not a command). Every
 * other return value means it was handled.
 */
export function useShortcut(
  id: ShortcutId,
  handler: (event: KeyboardEvent) => boolean | void,
  options?: { enabled?: boolean; allowRepeat?: boolean; scope?: HotkeyScope }
): void {
  const { chords, override } = useBinding(id)
  useHotkey(chords, handler, { ...options, override })

  /* The same handler, reached without a key: the desktop shell's native menu,
     tray and quick-entry hotkey name a shortcut, not a chord (`runShortcut`). */
  const ref = React.useRef(handler)
  ref.current = handler
  const enabled = options?.enabled ?? true
  React.useEffect(() => {
    if (!enabled) return
    const run = () => void ref.current(new KeyboardEvent("keydown"))
    commands.addEventListener(id, run)
    return () => commands.removeEventListener(id, run)
  }, [id, enabled])
}

const commands = new EventTarget()

/** Run a named shortcut's handler as if its chord had been pressed — every
    mounted, enabled `useShortcut(id)` answers, exactly as it would to the key. */
export function runShortcut(id: ShortcutId): void {
  commands.dispatchEvent(new Event(id))
}

/* Every global shortcut, minus the assistant's own: a model may press any key
   a person could, by id (`lib/model-context.ts`). */
const PRESSABLE = SHORTCUTS.filter((s) => s.scope === "Global" && s.id !== "assistant")
const PRESSABLE_IDS = PRESSABLE.map((s) => s.id)

/** Offer the shortcuts to agents while mounted. Called once, by the shell. */
export function useShortcutTool(): void {
  useModelTool({
    name: "shortcut_press",
    title: "Pressing a shortcut",
    description: `Press one of the app's global keyboard shortcuts, as if its keys were pressed: ${PRESSABLE.map((s) => `${s.id} (${s.label})`).join(", ")}.`,
    inputSchema: { type: "object", properties: { id: { type: "string", enum: PRESSABLE_IDS } }, required: ["id"], additionalProperties: false },
    execute: ({ id }) => {
      const shortcut = oneOf(PRESSABLE_IDS, id, "id")
      runShortcut(shortcut)
      return { pressed: shortcut }
    },
  })
}

/** A menu a named shortcut opens. The chord toggles it, and the close hands the
    caret back to wherever it was when the key was pressed — the composer, most
    often — rather than to a trigger the reader never touched. Pass the result
    to the menu's popup as `finalFocus`; a menu opened by pointer keeps Base
    UI's default. */
export function useMenuShortcut(
  id: ShortcutId,
  toggle: () => void,
  enabled: boolean
): () => HTMLElement | true {
  const from = React.useRef<HTMLElement | null>(null)
  useShortcut(
    id,
    () => {
      from.current = document.activeElement as HTMLElement | null
      toggle()
    },
    { enabled }
  )
  return React.useCallback(() => {
    const el = from.current
    from.current = null
    return el?.isConnected && el !== document.body ? el : true
  }, [])
}
