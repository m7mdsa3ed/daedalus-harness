/* The pure half of the decision table editor: what a cell's text means and how a
   cell is written back as text, the table read off a step's config, and the edits
   the grid makes (rename an input, move a row). Runnable without a browser:
   `decision-table.check.mjs`.

   A cell in the definition is one of (server nodes/decision.ts): missing, "", "*"
   or "-" (any value); a list (any of its values); a string starting with "="
   (an expression over `value`); anything else (equal to the value as JSON). The
   grid shows each as one line of text, so the text is a small language:

     (empty)          any value; the key is left out of the row
     pass             the text "pass"          5, true, null   a number, a boolean, null
     a, b             any of "a" and "b"
     =value >= 15     an expression
     "5"              the text "5", not the number; also how a text with a comma is written
     ["a"], {...}     JSON, for what the rest cannot say (a list of one, a nested value)
*/

export type TableInput = { id: string; label?: string; value?: unknown }
export type TableRule = { label?: string; when?: Record<string, unknown>; port?: string; output?: unknown } & Record<string, unknown>

/** An input id the engine accepts (nodes/decision.ts INPUT_ID). */
export const INPUT_ID = /^[A-Za-z_]\w*$/

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v)
const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null)

function scalar(text: string): unknown {
  if (/^".*"$/s.test(text)) {
    try {
      const v: unknown = JSON.parse(text)
      if (typeof v === "string") return v
    } catch {
      /* not a JSON string: it is the text as typed */
    }
  }
  if (text === "true") return true
  if (text === "false") return false
  if (text === "null") return null
  if (/^-?\d+(\.\d+)?$/.test(text)) return Number(text)
  return text
}

/** The cell a line of text means; undefined: any value (the row has no cell for the input). */
export function parseCell(input: string): unknown {
  const text = input.trim()
  if (text === "") return undefined
  if (text.startsWith("=")) return text
  if (text.startsWith("[") || text.startsWith("{")) {
    try {
      return JSON.parse(text) as unknown
    } catch {
      return text
    }
  }
  if (/^".*"$/s.test(text)) return scalar(text)
  if (text.includes(",")) return text.split(",").map((part) => part.trim()).filter(Boolean).map(scalar)
  return scalar(text)
}

/** A cell as text; parseCell(formatCell(c)) is always c, falling back to JSON for what plain text would change. */
export function formatCell(cell: unknown): string {
  // A stored "" is the engine's "any value", as a missing cell is: an empty box says the same.
  if (cell === undefined || (typeof cell === "string" && cell.trim() === "")) return ""
  const plain = (v: unknown): string => (typeof v === "string" ? v : String(v))
  let text: string
  if (Array.isArray(cell)) text = cell.every((x) => x === null || ["string", "number", "boolean"].includes(typeof x)) ? cell.map((x) => (typeof x === "string" && !same(parseCell(x), x) ? JSON.stringify(x) : plain(x))).join(", ") : JSON.stringify(cell)
  else if (isRecord(cell)) text = JSON.stringify(cell)
  else text = plain(cell)
  return same(parseCell(text), cell) ? text : JSON.stringify(cell)
}

export type CellKind = "any" | "list" | "expr" | "value"

/** What a cell is, for the hint beside it. */
export function cellKind(cell: unknown): CellKind {
  if (cell === undefined || (typeof cell === "string" && ["", "*", "-"].includes(cell.trim()))) return "any"
  if (typeof cell === "string" && cell.startsWith("=")) return "expr"
  if (Array.isArray(cell)) return "list"
  return "value"
}

/** The inputs and rows a step's config holds, tolerant of anything a definition written elsewhere may carry. */
export function readTable(config: Record<string, unknown> | undefined): { inputs: TableInput[]; rules: TableRule[] } {
  const c = config ?? {}
  return {
    inputs: Array.isArray(c.inputs) ? (c.inputs.filter(isRecord) as TableInput[]) : [],
    rules: Array.isArray(c.rules) ? (c.rules.filter(isRecord) as TableRule[]) : [],
  }
}

/** A row with one cell set from its text; empty text takes the cell out (any value). */
export function setCell(rule: TableRule, inputId: string, text: string): TableRule {
  const when = { ...(rule.when ?? {}) }
  const cell = parseCell(text)
  if (cell === undefined) delete when[inputId]
  else when[inputId] = cell
  return { ...rule, when }
}

/** An input id nobody uses yet: input_2, input_3... */
export function newInputId(inputs: TableInput[]): string {
  const taken = new Set(inputs.map((i) => i.id))
  let n = inputs.length + 1
  while (taken.has(`input_${n}`)) n++
  return `input_${n}`
}

/** Why an id cannot be used for the input at `index`, or null. */
export function inputIdProblem(inputs: TableInput[], index: number, id: string): string | null {
  if (!INPUT_ID.test(id)) return "Letters, digits and _, not starting with a digit"
  if (inputs.some((i, n) => n !== index && i.id === id)) return "Another input has this id"
  return null
}

/** The table with input `from` named `to`: its cells in every row follow it. */
export function renameInput(inputs: TableInput[], rules: TableRule[], from: string, to: string): { inputs: TableInput[]; rules: TableRule[] } {
  if (from === to) return { inputs, rules }
  return {
    inputs: inputs.map((i) => (i.id === from ? { ...i, id: to } : i)),
    rules: rules.map((r) => {
      if (!r.when || !(from in r.when)) return r
      // Keys keep their order, so the row reads the same.
      return { ...r, when: Object.fromEntries(Object.entries(r.when).map(([k, v]) => [k === from ? to : k, v])) }
    }),
  }
}

/** The table without an input: its cells leave every row (a row that only had that cell now matches anything). */
export function removeInput(inputs: TableInput[], rules: TableRule[], id: string): { inputs: TableInput[]; rules: TableRule[] } {
  return {
    inputs: inputs.filter((i) => i.id !== id),
    rules: rules.map((r) => {
      if (!r.when || !(id in r.when)) return r
      const when = { ...r.when }
      delete when[id]
      return { ...r, when }
    }),
  }
}

/** The list with item `index` moved by `by` places (rows are tried in order, so this is the table's priority). */
export function moveItem<T>(list: T[], index: number, by: number): T[] {
  const to = index + by
  if (index < 0 || index >= list.length || to < 0 || to >= list.length) return list
  const next = [...list]
  const [item] = next.splice(index, 1)
  next.splice(to, 0, item)
  return next
}

/** A row's output as editable text: compact JSON, empty when it has none. */
export function formatOutput(output: unknown): string {
  return output === undefined ? "" : JSON.stringify(output)
}

/** Text to a row's output: empty means none; anything else must be JSON (a value, or an object whose values may be =expressions). */
export function parseOutput(text: string): { ok: true; value: unknown } | { ok: false } {
  const t = text.trim()
  if (t === "") return { ok: true, value: undefined }
  try {
    return { ok: true, value: JSON.parse(t) as unknown }
  } catch {
    return { ok: false }
  }
}

/** The distinct ports the rows lead to, in row order (suggestions for the next row). */
export function tablePorts(rules: TableRule[]): string[] {
  return [...new Set(rules.flatMap((r) => (typeof r.port === "string" && r.port ? [r.port] : [])))]
}

/** Why a row's port cannot be used, or null. Empty is the editor's to flag; the server refuses it at publish. */
export function portProblem(port: unknown): string | null {
  if (typeof port !== "string" || !port) return "Every row needs a port: where the run goes when this row matches"
  if (port === "error") return 'A row cannot lead to "error"'
  return null
}
