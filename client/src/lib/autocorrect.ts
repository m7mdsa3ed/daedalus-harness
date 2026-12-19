/* ── Autocorrect ──
   The composer's correction-as-you-type: when a space ends a word the OS
   spellchecker calls misspelled, the word is swapped for its first suggestion
   (`composer-editor.tsx` runs it as an undoable input rule, so Backspace puts the
   word back). The speller is the platform's — the desktop shell's `webFrame`
   (`window.desktop.spelling`) — never a dictionary shipped here; a phone's soft
   keyboard already does this itself and only needs the attribute.

   A coding composer is full of words no dictionary knows (`pnpm`, `tsx`,
   `useEffect`, `config.ts`), so this is deliberately timid: it only ever fixes
   one slip of the finger, never touches anything that reads as code, and leaves a
   word alone once the person has typed it twice. This file has no DOM in it, so
   the rules are checked under node (`autocorrect.check.mjs`). */

/** The platform spellchecker, as much of it as a correction needs. */
export interface Speller {
  misspelled(word: string): boolean
  suggestions(word: string): string[]
}

/** A correction inside `before`: replace `[start, end)` with `text`. */
export interface Correction {
  start: number
  end: number
  word: string
  text: string
}

/* The last token of the line: optional opening punctuation, a plain word (one
   inner apostrophe allowed: "dont", "does'nt"), optional closing punctuation, and
   nothing else. Anything glued to it — a dot, a slash, an underscore, a digit,
   an `@` — makes it a name, a path or a number, and no match. */
const LAST_WORD = /(^|\s)([("'[]?)([A-Za-z]+(?:'[A-Za-z]+)?)([.,;:!?)\]"']*)$/
const SUGGESTION = /^[A-Za-z]+(?:['\- ][A-Za-z]+)*$/
const FENCE = /^\s*(```|~~~)/

/** Optimal string alignment distance, which counts a swapped pair ("teh") as one
    slip. Bails out past 1, the only answer the caller acts on. */
export function slipDistance(a: string, b: string): number {
  if (Math.abs(a.length - b.length) > 1) return 2
  const rows: number[][] = []
  for (let i = 0; i <= a.length; i++) {
    rows.push([i])
    for (let j = 1; j <= b.length; j++) {
      if (i === 0) {
        rows[0].push(j)
        continue
      }
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      let best = Math.min(rows[i - 1][j] + 1, rows[i][j - 1] + 1, rows[i - 1][j - 1] + cost)
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) best = Math.min(best, rows[i - 2][j - 2] + 1)
      rows[i].push(best)
    }
  }
  return rows[a.length][b.length]
}

const isTransposition = (a: string, b: string) => {
  if (a.length !== b.length) return false
  const diff = [...a].flatMap((ch, i) => (ch === b[i] ? [] : [i]))
  return diff.length === 2 && diff[1] === diff[0] + 1 && a[diff[0]] === b[diff[1]] && a[diff[1]] === b[diff[0]]
}

/** What one word should become, or null to leave it. */
export function correctWord(word: string, speller: Speller, sentenceStart: boolean): string | null {
  if (word.length < 3 || word.length > 30) return null
  /* ALLCAPS and camelCase are names, never slips. A capital is a sentence's
     first letter or a proper noun ("Vite", "Hono"), and only the first is
     ours to correct. */
  const rest = word.slice(1)
  if (rest !== rest.toLowerCase()) return null
  const capital = word[0] !== word[0].toLowerCase()
  if (capital && !sentenceStart) return null
  if (!speller.misspelled(word)) return null
  const best = speller.suggestions(word)[0]
  if (!best || !SUGGESTION.test(best)) return null
  const from = word.toLowerCase()
  const to = best.toLowerCase()
  if (from === to || slipDistance(from, to) !== 1) return null
  /* Three letters is where acronyms live (tsx, npm, env, cli), and one edit
     from almost any of them is some word; a swapped pair is the slip worth
     taking there ("teh", "adn"). */
  if (word.length === 3 && !isTransposition(from, to)) return null
  return capital ? best[0].toUpperCase() + best.slice(1) : best
}

/** The correction a whitespace typed at the end of `before` asks for, if any.
    `before` is the message up to the caret, lines joined by "\n" and each inline
    chip one character, so offsets near its end are offsets back from the caret. */
export function autocorrection(before: string, speller: Speller): Correction | null {
  const lineStart = before.lastIndexOf("\n") + 1
  const line = before.slice(lineStart)
  const match = LAST_WORD.exec(line)
  if (!match) return null
  const word = match[3]
  const start = match.index + match[1].length + match[2].length
  const lead = line.slice(0, start)

  // Inside a fenced block, or an unclosed inline `code` span: code, not prose.
  const fences = before
    .slice(0, lineStart)
    .split("\n")
    .filter((l) => FENCE.test(l)).length
  if (fences % 2 === 1 || FENCE.test(line)) return null
  if ((lead.match(/`/g)?.length ?? 0) % 2 === 1) return null

  /* Typed twice is meant: the second one is the person insisting, and is often
     the first one put back by Backspace. */
  const earlier = before.slice(0, lineStart + start)
  if (new RegExp(`(^|[^A-Za-z'])${word}([^A-Za-z']|$)`).test(earlier)) return null

  const sentenceStart = /(^|[.!?]["')\]]?)$/.test(lead.slice(0, lead.length - match[2].length).trimEnd())
  const text = correctWord(word, speller, sentenceStart)
  if (!text) return null
  return { start: lineStart + start, end: lineStart + start + word.length, word, text }
}
