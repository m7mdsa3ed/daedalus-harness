/* ── A list of lines, edited as lines ──
   A `settingsSchema` field that is `{ type: "array", items: { type: "string" } }`
   is the shape a signal's settings use for the things you add one of: the
   subjects a daily post may cover, the angles it may open with, a list of mail
   addresses. In the builder that field is a JSON editor with a form view built
   for recursive schemas; on the settings page it is a set of rows you add and
   remove, because that is all it ever is.

   Same rules as `lib/key-value-rows.ts`, for the same reason: a blank row is one
   somebody abandoned (dropped on save, never saved as ""), and a duplicate is
   marked rather than silently deduped, because a value that quietly disappears
   from a list is the list lying about its contents. */

export interface LineRow {
  /** Stable across edits, so an input keeps focus while its text is typed. */
  id: string
  text: string
}

let seq = 0

export const blankLine = (): LineRow => ({ id: `line-${(seq += 1)}`, text: "" })

/** Rows from the stored array. Non-strings are shown as JSON: a schema that
    promised strings but holds a number is a fact about the saved settings, and
    hiding it would make the next save drop it. */
export function linesFromStrings(value: unknown): LineRow[] {
  if (!Array.isArray(value)) return []
  return value.map((item) => ({
    id: `line-${(seq += 1)}`,
    text: typeof item === "string" ? item : JSON.stringify(item),
  }))
}

/** Rows back to the array: trimmed, blanks dropped, order kept. */
export function stringsFromLines(rows: LineRow[]): string[] {
  return rows.map((row) => row.text.trim()).filter(Boolean)
}

/** The trimmed texts that appear more than once, for marking the rows. */
export function duplicateLines(rows: LineRow[]): Set<string> {
  const counts = new Map<string, number>()
  for (const row of rows) {
    const text = row.text.trim()
    if (text) counts.set(text, (counts.get(text) ?? 0) + 1)
  }
  return new Set([...counts].filter(([, n]) => n > 1).map(([text]) => text))
}
