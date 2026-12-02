/* ── Closing suggestions ──
   When a thread asks for them, the spawn instructions have the model close
   each answer with fenced blocks — follow-up prompts, project commands, quick
   replies, files, other agents to ask (`server/src/personas.ts`). This module
   is the client half, and it is one table: a kind is an entry in
   `SUGGEST_KINDS`, and the parser, the strip that hides the fences, the card
   under the answer (`suggestion-group.tsx`) and the picker all read it. Adding
   a kind is an entry here and its twin in `personas.ts` — nothing else
   branches on a kind's name.

   Each fence name is deliberately distinctive so a real code block is never
   mistaken for a suggestion — the match requires the exact info string. */
import {
  ArrowUpRightIcon,
  BotIcon,
  FileTextIcon,
  ReplyIcon,
  SquareTerminal,
  type LucideIcon,
} from "lucide-react"

import type { ThreadItem } from "./store"

/** What a kind's `keep` and `title` are asked with: facts only the thread view knows. */
export interface SuggestCtx {
  /** The commands the thread's project defines (`!` completer's union), each
      mapped to the name a person knows it by (the helper's or script's name). */
  definedCommands: ReadonlyMap<string, string>
}

/** How a kind's rows are drawn (`suggestion-group.tsx`): `list` is one card of
    hairline rows, `cards` a grid of titled tiles (follow-ups), `commands` a
    terminal panel of named commands. */
export type SuggestLayout = "list" | "cards" | "commands" | "asks"

/** Who a suggested ask goes to and what it asks: the `agent` tool's own body,
    by name — the server matches names case-insensitively, and the thread's
    "Ask agents" choices still outrank the profile named here. */
export interface SuggestAsk {
  agent: string
  profile: string
  task: string
}

export interface SuggestKindDef {
  id: string
  /** The picker's row, and what it does in a sentence. */
  label: string
  description: string
  /** The card's caption over its rows. */
  caption: string
  icon: LucideIcon
  /** Fence the model wraps this kind in. Mirrored server-side (`personas.ts`). */
  fence: string
  /** Rows kept per answer, and the longest line accepted. */
  max: number
  maxLen: number
  /** Shell dress: the recessed ground, monospace, a single line. */
  mono?: boolean
  /** Absent = `list`. */
  layout?: SuggestLayout
  /** The words a pick puts in the composer. Filled, never sent: what goes out
      is worth reading and editing first. */
  fill: (line: string) => string
  /** What the row says, when that is not the line itself. */
  show?: (line: string) => string
  /** A short headline drawn over `show`, when the line or the project has one. */
  title?: (line: string, ctx: SuggestCtx) => string | undefined
  /** The pick is words a person would send, so it can also go to a branch of
      the thread (`Fork & send`). Off for shell lines and file mentions,
      which mean nothing as a first message. */
  forkable?: boolean
  /** Drops lines that name nothing real (a command the project lacks). */
  keep?: (lines: readonly string[], ctx: SuggestCtx) => string[]
  /** The line as an ask the person can launch with a click (`Ask now`). */
  ask?: (line: string) => SuggestAsk | undefined
}

/** `agent | task` — the one line the agents kind carries. */
const splitAsk = (line: string): [string, string] | undefined => {
  const at = line.indexOf("|")
  if (at < 1) return undefined
  const agent = line.slice(0, at).trim()
  const task = line.slice(at + 1).trim()
  return agent && task ? [agent, task] : undefined
}

/** `Agent / Profile | task` — the agents kind's line, as `suggestAgentName`
    (server/src/personas.ts) writes the pair. A pair with no " / " is left
    unlaunchable: the server could not tell the profile from the agent. */
const parseAsk = (line: string): SuggestAsk | undefined => {
  const ask = splitAsk(line)
  if (!ask) return undefined
  const at = ask[0].indexOf(" / ")
  if (at < 1) return undefined
  const agent = ask[0].slice(0, at).trim()
  const profile = ask[0].slice(at + 3).trim()
  return agent && profile ? { agent, profile, task: ask[1] } : undefined
}

/** `Title | message` — a follow-up's headline and the words it sends. A line
    without a usable title (none, or a left side that is plainly part of the
    message: too long, or inside code) is all message, so a bare line from an
    older trailer still draws. */
const splitPrompt = (line: string): { title?: string; body: string } => {
  const ask = splitAsk(line)
  if (!ask || ask[0].length > 60 || ask[0].includes("`")) return { body: line }
  return { title: ask[0], body: ask[1] }
}

/** In the picker's order; the first kind is the server's last trailer. */
export const SUGGEST_KINDS: readonly SuggestKindDef[] = [
  {
    id: "prompts",
    label: "Follow-up prompts",
    description: "Next messages you might send",
    caption: "Next",
    icon: ArrowUpRightIcon,
    fence: "suggest-prompts",
    max: 6,
    maxLen: 800,
    layout: "cards",
    fill: (line) => splitPrompt(line).body,
    show: (line) => splitPrompt(line).body,
    title: (line) => splitPrompt(line).title,
    forkable: true,
  },
  {
    id: "commands",
    label: "Project commands",
    description: "Helpers and scripts worth running next",
    caption: "Project commands",
    icon: SquareTerminal,
    fence: "suggest-commands",
    max: 2,
    maxLen: 320,
    mono: true,
    layout: "commands",
    fill: (line) => `!${line}`,
    show: (line) => line.trim(),
    /* The project's own name for the command, never the model's: a title the
       model wrote could describe a command other than the one that runs. */
    title: (line, ctx) => {
      const command = line.trim()
      const name = ctx.definedCommands.get(command)?.trim()
      return name && name !== command ? name : undefined
    },
    /* The model is handed the project's list and told to name only from it;
       this read makes it true regardless — a line that resolves to nothing is
       dropped rather than drawn as a command that would fail when it ran. */
    keep: (lines, ctx) => lines.filter((line) => ctx.definedCommands.has(line.trim())),
  },
  {
    id: "replies",
    label: "Quick replies",
    description: "Short answers when the agent asks you something",
    caption: "Reply",
    icon: ReplyIcon,
    fence: "suggest-replies",
    max: 4,
    maxLen: 80,
    fill: (line) => line,
    forkable: true,
  },
  {
    id: "files",
    label: "Files",
    description: "Files the answer is about, as @ mentions",
    caption: "Files",
    icon: FileTextIcon,
    fence: "suggest-files",
    max: 3,
    maxLen: 200,
    mono: true,
    fill: (line) => `@${line} `,
    show: (line) => line,
  },
  {
    id: "agents",
    label: "Ask another agent",
    description: "A second opinion from another profile and agent",
    caption: "Ask another agent",
    icon: BotIcon,
    fence: "suggest-agents",
    max: 2,
    maxLen: 200,
    layout: "asks",
    /* Naming the pair in the message is what lets the `agent` tool run without
       stopping to ask which profile to use. */
    fill: (line) => {
      const ask = splitAsk(line)
      return ask ? `Ask ${ask[0]} to ${ask[1]}` : line
    },
    show: (line) => splitAsk(line)?.[1] ?? line,
    title: (line) => splitAsk(line)?.[0],
    keep: (lines) => lines.filter((line) => splitAsk(line)),
    ask: parseAsk,
    forkable: true,
  },
]

export const SUGGEST_KIND_IDS = SUGGEST_KINDS.map((kind) => kind.id)

/** What a thread that never picked asks for — the old toggle's "on". Mirrored
    by the server (`DEFAULT_SUGGEST_KINDS`). */
export const DEFAULT_SUGGEST_KINDS: readonly string[] = ["prompts", "commands"]

/** A set cut to known ids, in picker order. */
export function normalizeSuggestKinds(kinds: readonly string[] | undefined | null): string[] {
  const asked = new Set(kinds ?? [])
  return SUGGEST_KIND_IDS.filter((id) => asked.has(id))
}

const fenceRe = new Map<string, RegExp>()
const fenceOf = (def: SuggestKindDef): RegExp => {
  let re = fenceRe.get(def.id)
  if (!re) {
    re = new RegExp("```" + def.fence + "[^\\S\\r\\n]*\\r?\\n([\\s\\S]*?)```", "g")
    fenceRe.set(def.id, re)
  }
  return re
}

/** Every line of `def`'s fence in `text`, in order, deduped and capped. Lines
    are *unnormalised* by `keep` — whether one names something real is the
    caller's question, not the parser's. */
export function parseSuggestions(text: string, def: SuggestKindDef): string[] {
  if (!text || text.indexOf(def.fence) === -1) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const match of text.matchAll(fenceOf(def))) {
    for (const raw of match[1].split("\n")) {
      const line = raw.trim()
      // Skip blanks and fence-internal scaffolding; the cap stops one runaway
      // line stretching the row off the panel.
      if (!line || line.length < 2 || line.length > def.maxLen) continue
      if (/^[`<]+$/.test(line)) continue
      const key = line.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      out.push(line)
      if (out.length >= def.max) return out
    }
  }
  return out
}

/** `text` with every suggestions block removed, for painting the answer. The
    raw message is untouched everywhere else — copy, search and the journal
    still read the whole thing (`thread-items/rows.tsx` paints, never rewrites).
    Strips every kind whether or not the thread has it on: a fence that arrives
    anyway is still not something to paint raw. */
export function stripPromptSuggestions(text: string): string {
  if (!text || text.indexOf("```suggest-") === -1) return text
  let out = text
  for (const def of SUGGEST_KINDS) out = out.replace(fenceOf(def), "")
  return out.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").replace(/\s+$/, "")
}

/** One row as drawn: resolved once here so the card reads no context. */
export interface SuggestRow {
  /** The raw line — unique within its group, so it keys the row. */
  line: string
  title?: string
  /** What the row says. */
  text: string
  /** What a pick puts in the composer (and what Fork & send sends). */
  fill: string
  /** Set when the row can be launched as an ask (`SuggestKindDef.ask`). */
  ask?: SuggestAsk
}

/** One kind's rows under an answer. */
export interface SuggestGroup {
  kind: SuggestKindDef
  rows: SuggestRow[]
}

/** What one turn offers: the answer it hangs off, its groups, and the turn a
    `Fork & send` branches at. */
export interface TurnSuggestions {
  itemId: string
  groups: SuggestGroup[]
  turnId?: string
}

/** A turn's suggestion card: the last top-level agent message that carries any
    enabled kind's fence, and what it carried. The anchor the transcript hangs
    the card off. A subagent's prose (`parentId`) is skipped: the trailer is the
    thread's own answer's convention, and a worker's messages are the work, not
    the answer. One agent message per turn carries the blocks, so the walk stops
    at the first that has any; a turn whose answers carry none offers nothing,
    however earlier turns ended. `keep` has run, so every row is real. */
export function turnSuggestions(
  turn: readonly ThreadItem[],
  enabled: readonly string[],
  ctx: SuggestCtx
): TurnSuggestions | undefined {
  const kinds = SUGGEST_KINDS.filter((kind) => enabled.includes(kind.id))
  for (let i = turn.length - 1; i >= 0; i--) {
    const item = turn[i]
    if (item.kind !== "agent" || item.parentId) continue
    const groups: SuggestGroup[] = []
    for (const kind of kinds) {
      const parsed = parseSuggestions(item.text, kind)
      const lines = (kind.keep ? kind.keep(parsed, ctx) : parsed).slice(0, kind.max)
      if (lines.length > 0)
        groups.push({
          kind,
          rows: lines.map((line) => ({
            line,
            title: kind.title?.(line, ctx),
            text: kind.show ? kind.show(line) : line,
            fill: kind.fill(line),
            ask: kind.ask?.(line),
          })),
        })
    }
    /* The turn a fork of this answer is cut at: the user message opening it.
       A turn with none (a replayed preamble) offers no fork. */
    const head = turn[0]
    const turnId = head?.kind === "user" ? head.turnId : undefined
    if (groups.length > 0) return { itemId: item.id, groups, turnId }
  }
  return undefined
}
