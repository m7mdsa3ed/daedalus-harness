/**
 * A table. Plain string margins rather than a row-of-cells schema: a model that
 * has to declare a column set *and* keep its rows in that order gets the pairing
 * wrong far more often than it gets one array of strings wrong.
 *
 * Two shapes, one data, and three columns is the line between them: past
 * `@panel-sm` it is the grid, and below it a row of three or more is a block —
 * the first column is the block's name and every other column is a named fact
 * under it. A five-column table squeezed into a phone panel was a sideways
 * scroller that showed two columns and hid the rest; a list shows all of them at
 * the width it has. Two columns fit at any width, so they stay a table. Only one
 * shape is ever drawn (`display:none`, never merely off-screen), so a screen
 * reader hears the data once.
 *
 * **A value is a paragraph, not a receipt.** Both shapes used to put every value
 * at the right edge of its line — in the grid after its chip on one wrapped run,
 * in the block end-aligned against the label. For a one-word value ("Yes", "Any
 * time") that is the right shape and it still is. For the prose a comparison
 * cell actually holds it was the wrong one twice over: end-aligned text has no
 * left edge to read down, and prose following a chip on a wrapping flex line
 * kept the chip's width as a hanging indent, so every line broke mid-phrase.
 * So a value that is more than a word goes *under* its label, at the label's own
 * left edge, and a chip that has something to say sits above the words it
 * qualifies rather than beside them.
 *
 * `tone`: `muted` greys the cells; otherwise the first column is the row's name
 * and wears it.
 *
 * `tones: true` draws a cell that opens with a state word as a chip with the
 * rest of the cell after it — opt-in, because a table of ordinary prose is the
 * common case and a rule nobody asked for would reformat it (`kit`'s
 * `readStateCell` says why).
 */
import { z } from "zod/v4"
import { Check, Minus, X } from "lucide-react"
import { defineComponent } from "@openuidev/react-lang"
import { cn } from "@/lib/utils"
import { Table as UiTable, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { BODY, Box, CELL_STATES, LABEL, PAD_ROW, readStateCell, readVerdict, RecordList, TITLE, ToneChip, VERDICT_STATE } from "@/lib/openui/kit"
import { plainText, RichText } from "@/lib/openui/rich-text"

/** The verdict glyphs, and the colour each one's answer is worth. */
const GLYPH = { check: Check, x: X, minus: Minus } as const
const GLYPH_TONE = { yes: "text-success", no: "text-destructive", partial: "text-warning", na: "text-muted-foreground" } as const

/** A value up to this many characters is one line's worth beside its label;
    past it the words are a paragraph and get their own. Read on the *words*,
    never on the markup — `**Not applicable**` is one word of name and nine of
    text. */
const INLINE_MAX = 32

/** The glyph form of a verdict cell, for a grid of answers rather than of
    values. */
function VerdictCell({ raw }: { raw: string | undefined }) {
  const { state, note } = readVerdict(raw)
  if (!state) {
    return note ? <RichText text={note} /> : <span aria-hidden className="text-muted-foreground">&ndash;</span>
  }
  const { word, glyph } = VERDICT_STATE[state]
  const Glyph = glyph ? GLYPH[glyph] : null
  return (
    <span className="inline-flex min-w-0 flex-wrap items-baseline gap-1.5 align-top">
      {Glyph ? (
        <Glyph aria-hidden className={cn("size-3.5 shrink-0 self-center", GLYPH_TONE[state])} strokeWidth={3} />
      ) : (
        <span aria-hidden className="w-3.5 shrink-0 text-center text-2xs text-muted-foreground">
          n/a
        </span>
      )}
      <span className="sr-only">{word}</span>
      {note && (
        <span className={cn("min-w-0", state === "na" && "text-muted-foreground")}>
          <RichText text={note} />
        </span>
      )}
    </span>
  )
}

/** A cell's chip, when it has a state and the reading is the chipped one. */
function chipOf(raw: string | undefined, tones?: boolean) {
  const { state } = readStateCell(raw)
  return tones && state ? CELL_STATES[state] : undefined
}

/** The grid's cell: the chip above, the words under it at the cell's own left
    edge — never a run that a captured `flex-wrap` line has already indented by
    the chip's width. A cell that is only a chip is that chip and nothing else. */
function ToneCell({ raw, tones, verdicts }: { raw: string | undefined; tones?: boolean; verdicts?: boolean }) {
  if (verdicts) return <VerdictCell raw={raw} />
  const { note } = readStateCell(raw)
  const chip = chipOf(raw, tones)
  if (!chip) return <RichText text={note} />
  if (!note) return <ToneChip text={chip.word} tone={chip.tone} />
  return (
    <span className="flex min-w-0 flex-col items-start gap-1">
      <ToneChip text={chip.word} tone={chip.tone} />
      <span className="min-w-0">
        <RichText text={note} />
      </span>
    </span>
  )
}

/** Whether the block shape stacks a value under its label instead of putting it
    at the end of the label's line: a sentence of prose, or the note under a
    verdict's glyph. A word, or a verdict with nothing after it, stays inline. */
function isParagraph(raw: string | undefined, verdicts?: boolean) {
  const { note } = verdicts ? readVerdict(raw) : readStateCell(raw)
  return plainText(note).length > INLINE_MAX
}

/** A cell is a number when it reads as one — a figure, a currency, a percent,
    a short unit. A column whose every filled cell is one aligns to the end. */
const NUMERIC = /^[-+~]?[$€£¥]?\s?\d[\d,.]*\s?(%|[a-zA-Z]{1,3})?$/
export function numericColumns(columns: string[], rows: string[][]) {
  return columns.map((_, c) => {
    const cells = rows.map((row) => row[c]?.trim() ?? "").filter(Boolean)
    // Read through the marks: `**22**` is a figure in bold, not a string.
    return cells.length > 0 && cells.every((cell) => NUMERIC.test(plainText(cell)))
  })
}

/** Each column's share of the width, as a class the grid applies as a
    `<colgroup>`. Left to the browser's auto layout a short name column and two
    prose columns came out roughly equal, which wrapped a three-word name over
    four lines while the prose it was compared against broke mid-phrase. Weighting
    by the average cell length gives prose the room it needs and a name column at
    least its longest name, up to a cap past which it may wrap like anything else.

    A prose column is also never given less than `MIN_PROSE` — the average is
    dragged down by the short cells of a long column, and a column whose mean is
    "No" would otherwise be sized for "No". */
const MIN_PROSE = 22
function columnWidths(columns: string[], rows: string[][]) {
  const weights = columns.map((column, c) => {
    const lengths = rows.map((row) => plainText((row[c] ?? "").trim()).length).filter((n) => n > 0)
    const average = lengths.length ? lengths.reduce((a, b) => a + b, 0) / lengths.length : 0
    const longest = lengths.length ? Math.max(...lengths) : 0
    /* The name column is capped where a phrase reads best; a value column is
       held up to the width its prose is worth reading at. */
    const floor = c === 0 ? Math.min(longest, 18) : Math.min(longest, MIN_PROSE)
    return Math.min(60, Math.max(average, floor, plainText(column).length, 6))
  })
  const total = weights.reduce((a, b) => a + b, 0)
  return weights.map((weight) => `${((weight / total) * 100).toFixed(2)}%`)
}

export const Table = defineComponent({
  name: "Table",
  description: "A grid of text cells. `columns` names the headings and each entry of `rows` is one row. `tones: true` draws a cell that opens with a state word (yes, no, partial, n/a, pass, fail, warn, blocked, done, running, skip, pending) as a coloured chip with the rest of the cell after it.",
  props: z.object({
    columns: z.array(z.string()),
    rows: z.array(z.array(z.string())),
    header: z.boolean().optional(),
    tone: z.enum(["default", "muted", "accent"]).optional(),
    tones: z.boolean().optional(),
    /* `verdicts` is the grid of answers: the same four words `tones` chips, but
       led by a glyph instead of a chip, which is what a column of yes/no needs.
       It was `Matrix`. */
    verdicts: z.boolean().optional(),
  }),
  component: ({ props }) => {
    const numeric = numericColumns(props.columns, props.rows)
    const muted = props.tone === "muted"
    /* A cell that carries a state is a chip, so its column is not a column of
       end-aligned figures — the tone reading wins over the numeric one. */
    const toned = (row: string[], index: number) => (props.tones || props.verdicts) && Boolean(readStateCell(row[index]).state)
    // Two columns (a name and its value) still fit a phone panel, and stacking
    // them would put a column label above every row for nothing.
    const stacked = props.columns.length > 2
    const widths = columnWidths(props.columns, props.rows)
    return (
      <Box>
        {/* Narrow: one block per row. The name is the block's head, and a column
            with nothing in that row is left out rather than drawn as a label
            with a blank beside it. */}
        {stacked && (
          <RecordList className="@panel-sm:hidden">
            {props.rows.map((row, rowIndex) => {
              const facts = props.columns
                .map((column, index) => ({ column, value: (row[index] ?? "").trim(), index }))
                .slice(1)
                .filter((fact) => fact.value !== "")
              return (
                <li key={rowIndex} className={cn("min-w-0 space-y-1.5", PAD_ROW)}>
                  <p className={cn(TITLE, muted && "text-muted-foreground")}>
                    {(row[0] ?? "").trim() ? <ToneCell raw={row[0]} tones={props.tones} verdicts={props.verdicts} /> : "–"}
                  </p>
                  {facts.length > 0 && (
                    <dl className="min-w-0 space-y-1">
                      {facts.map((fact) => {
                        /* A word sits at the end of its label's line; a
                           paragraph goes under the label at the label's own
                           left edge (the doc comment's whole argument). */
                        const block = isParagraph(fact.value, props.verdicts)
                        return (
                          <div
                            key={fact.index}
                            className={cn(
                              "min-w-0",
                              block ? "flex flex-col gap-0.5" : "flex flex-wrap items-baseline justify-between gap-x-3"
                            )}
                          >
                            <dt className={cn(LABEL, "min-w-0")}>{fact.column}</dt>
                            <dd
                              className={cn(
                                BODY,
                                "min-w-0",
                                block
                                  ? "text-start"
                                  : cn(
                                      "ms-auto text-end",
                                      muted && "text-muted-foreground",
                                      numeric[fact.index] && !toned(row, fact.index) && "tabular-nums"
                                    )
                              )}
                            >
                              {/* The cell draws its own chip and note either way:
                                  a state stacked over its words is the same
                                  reading here as in the grid, and a verdict keeps
                                  its glyph rather than dropping to the note. */}
                              <ToneCell raw={fact.value} tones={props.tones} verdicts={props.verdicts} />
                            </dd>
                          </div>
                        )
                      })}
                    </dl>
                  )}
                </li>
              )
            })}
          </RecordList>
        )}
        {/* Wide: the registry table, whose own container scrolls, so a table
            still wider than the panel scrolls inside the turn rather than widening it. */}
        <div className={cn("w-full min-w-0", stacked && "hidden @panel-sm:block")}>
          <UiTable>
            {/* The widths are the columns' own reading of their content, which
                auto layout does not arrive at on its own. */}
            <colgroup>
              {props.columns.map((_, index) => (
                <col key={index} style={{ width: widths[index] }} />
              ))}
            </colgroup>
            {props.header !== false && (
              <TableHeader>
                <TableRow className="border-rule hover:bg-transparent">
                  {props.columns.map((column, index) => (
                    <TableHead
                      key={index}
                      className={cn(LABEL, "h-8 px-3 whitespace-normal @panel-sm:px-4", numeric[index] ? "text-end" : "text-start")}
                    >
                      {column}
                    </TableHead>
                  ))}
                </TableRow>
              </TableHeader>
            )}
            <TableBody>
              {props.rows.map((row, rowIndex) => (
                <TableRow key={rowIndex} className="border-rule hover:bg-wash">
                  {props.columns.map((_, cellIndex) => (
                    <TableCell
                      key={cellIndex}
                      className={cn(
                        BODY,
                        "px-3 py-2.5 align-top break-words whitespace-normal @panel-sm:px-4",
                        /* An end-aligned figure is a word and may keep its line;
                           prose gets `break-words` and the cell's own edge. */
                        numeric[cellIndex] &&
                          !toned(row, cellIndex) &&
                          "text-end whitespace-nowrap tabular-nums",
                        muted && "text-muted-foreground",
                        cellIndex === 0 && !muted && "font-semibold"
                      )}
                    >
                      <ToneCell raw={row[cellIndex]} tones={props.tones} verdicts={props.verdicts} />
                    </TableCell>
                  ))}
                </TableRow>
              ))}
            </TableBody>
          </UiTable>
        </div>
      </Box>
    )
  },
})
