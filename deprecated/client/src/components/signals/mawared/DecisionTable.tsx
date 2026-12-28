import * as React from "react"
import { ArrowDownIcon, ArrowUpIcon, PlusIcon, SettingsIcon, Trash2Icon } from "lucide-react"
import { Input } from "@/components/ui/input"
import { cn } from "@/lib/utils"
import { completeExpression, useCompletionEnv } from "./completion"
import {
  cellKind,
  formatCell,
  formatOutput,
  inputIdProblem,
  moveItem,
  newInputId,
  parseCell,
  parseOutput,
  portProblem,
  readTable,
  removeInput,
  renameInput,
  setCell,
  tablePorts,
  type TableInput,
  type TableRule,
} from "./decision-table"
import { fieldClass, quietButtonClass } from "./styles"
import { Button, Popover, PopoverContent, PopoverTrigger } from "./ui-compat"
import { ExpressionInput } from "./value-editors"
import type { FieldSpec, WorkflowNode } from "./workflows-api"

/** The step's fields the grid draws: it owns both `inputs` and `rules`, so the plain `rules` field is not listed beside it. */
export function fieldsWithoutTable(fields: FieldSpec[]): FieldSpec[] {
  if (!fields.some((f) => f.editor === "decisionTable")) return fields
  return fields.filter((f) => f.editor === "decisionTable" || f.key !== "rules")
}

const KIND_TAG = { any: "any", list: "any of", expr: "expr", value: "" } as const

/**
 * One cell: a line of text (decision-table.ts says what it means). The text is
 * kept as typed while the cell has focus, because "a," is a list of one on its
 * way to two and must not be rewritten under the caret; it is written back in
 * its canonical form when focus leaves.
 */
function Cell({ cell, onCell, readOnly, label }: { cell: unknown; onCell: (text: string) => void; readOnly?: boolean; label: string }) {
  const [draft, setDraft] = React.useState<string | null>(null)
  const shown = draft ?? formatCell(cell)
  const kind = cellKind(parseCell(shown))
  return (
    <div className="relative min-w-0">
      <Input
        aria-label={label}
        className={cn(fieldClass, "h-7 min-w-0 px-2 pr-11 text-[12px]", kind === "expr" && "wf-mono")}
        placeholder="any"
        spellCheck={false}
        disabled={readOnly}
        value={shown}
        onFocus={() => setDraft(formatCell(cell))}
        onChange={(e) => {
          setDraft(e.target.value)
          onCell(e.target.value)
        }}
        onBlur={() => setDraft(null)}
      />
      {KIND_TAG[kind] ? (
        <span aria-hidden className="pointer-events-none absolute top-1/2 right-1.5 -translate-y-1/2 text-[9.5px] font-medium tracking-wide text-[var(--wf-ink-3)] uppercase">
          {KIND_TAG[kind]}
        </span>
      ) : null}
    </div>
  )
}

/** A row's optional output: compact JSON, kept as typed until it parses. */
function OutputCell({ output, onOutput, readOnly }: { output: unknown; onOutput: (v: unknown) => void; readOnly?: boolean }) {
  const [draft, setDraft] = React.useState<string | null>(null)
  const shown = draft ?? formatOutput(output)
  const bad = !parseOutput(shown).ok
  return (
    <Input
      aria-label="Row output"
      aria-invalid={bad || undefined}
      title={bad ? "Not JSON yet: the output is kept as it was until it is" : 'Values the next steps read, e.g. {"dueInMinutes": 5}; expressions see inputs'}
      className={cn(fieldClass, "wf-mono h-7 min-w-0 px-2 text-[11.5px]", bad && "border-[var(--wf-bad)]")}
      placeholder="none"
      spellCheck={false}
      disabled={readOnly}
      value={shown}
      onFocus={() => setDraft(formatOutput(output))}
      onChange={(e) => {
        setDraft(e.target.value)
        const parsed = parseOutput(e.target.value)
        if (parsed.ok) onOutput(parsed.value)
      }}
      onBlur={() => setDraft(null)}
    />
  )
}

/** A column's heading and the popover that edits the input behind it: its id, its label and the expression it is worked out from. */
function InputHead({
  input,
  index,
  inputs,
  node,
  nodes,
  onInput,
  onRename,
  onRemove,
  readOnly,
}: {
  input: TableInput
  index: number
  inputs: TableInput[]
  node: WorkflowNode
  nodes: WorkflowNode[]
  onInput: (change: Partial<TableInput>) => void
  onRename: (to: string) => void
  onRemove: () => void
  readOnly?: boolean
}) {
  const env = useCompletionEnv(node, nodes, "inputs")
  const complete = React.useCallback((t: string, c: number) => completeExpression(env, t, c), [env])
  const [idDraft, setIdDraft] = React.useState<string | null>(null)
  const idText = idDraft ?? input.id
  const problem = inputIdProblem(inputs, index, idText)
  const value = typeof input.value === "string" ? input.value.replace(/^=/, "") : ""
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button type="button" className="group grid min-w-0 gap-px rounded px-1 py-0.5 text-left hover:bg-[var(--wf-panel-2)]" title="Edit this input" aria-label={`Edit input ${input.label || input.id}`}>
          <span className="flex min-w-0 items-center gap-1 text-[11.5px] font-semibold text-[var(--wf-ink)]">
            <span className="truncate">{input.label || input.id}</span>
            <SettingsIcon aria-hidden className="size-3 shrink-0 text-[var(--wf-ink-3)] opacity-0 group-hover:opacity-100" />
          </span>
          <span className={cn("wf-mono truncate text-[10px] font-normal", value ? "text-[var(--wf-ink-3)]" : "text-[var(--wf-warn)]")}>{value || "no value yet"}</span>
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className="wf-scope grid w-72 gap-2.5 p-3">
        <label className="grid gap-1 text-[12px] font-medium">
          Id
          <Input
            className={cn(fieldClass, "wf-mono h-7 text-[12px]", problem && "border-[var(--wf-bad)]")}
            value={idText}
            disabled={readOnly}
            spellCheck={false}
            onChange={(e) => {
              setIdDraft(e.target.value)
              // The rows' cells follow only a name the engine accepts; until then the old one stands.
              if (!inputIdProblem(inputs, index, e.target.value)) onRename(e.target.value)
            }}
            onBlur={() => setIdDraft(null)}
          />
          <span className={cn("text-[11px] font-normal", problem ? "text-[var(--wf-bad)]" : "text-[var(--wf-ink-3)]")}>{problem ?? "What the rows call this column."}</span>
        </label>
        <label className="grid gap-1 text-[12px] font-medium">
          Heading
          <Input className={cn(fieldClass, "h-7 text-[12px]")} value={input.label ?? ""} placeholder={input.id} disabled={readOnly} onChange={(e) => onInput({ label: e.target.value || undefined })} />
        </label>
        <div className="grid gap-1 text-[12px] font-medium">
          Value
          <ExpressionInput value={input.value} onChange={(v) => onInput({ value: v })} placeholder="state.status" readOnly={readOnly} complete={complete} />
          <span className="text-[11px] font-normal text-[var(--wf-ink-3)]">Worked out once per visit; every row compares its cell with it.</span>
        </div>
        {!readOnly ? (
          <Button type="button" variant="ghost" size="sm" className={cn(quietButtonClass, "justify-self-start hover:text-[var(--wf-bad)]")} onClick={onRemove}>
            <Trash2Icon className="size-3.5" /> Remove this input
          </Button>
        ) : null}
      </PopoverContent>
    </Popover>
  )
}

/**
 * The decision table as the grid it is: one column per input, one row per rule,
 * the port the row leads to, and the row's optional output. Rows are tried top
 * to bottom and the first whose cells all match wins, so a row's place is its
 * priority (the arrows). Reads and writes the step's `inputs` and `rules`
 * together, as the agent pair editor does its keys.
 */
export function DecisionTableEditor({ node, nodes, onPatch, readOnly }: { node: WorkflowNode; nodes: WorkflowNode[]; onPatch: (patch: Record<string, unknown>) => void; readOnly?: boolean }) {
  const { inputs, rules } = readTable(node.config)
  const listId = `ports-${node.id}`
  const write = (next: { inputs?: TableInput[]; rules?: TableRule[] }) => onPatch({ ...(next.inputs ? { inputs: next.inputs } : {}), ...(next.rules ? { rules: next.rules } : {}) })
  const setRule = (index: number, rule: TableRule) => write({ rules: rules.map((r, i) => (i === index ? rule : r)) })
  const cols = `1.5rem minmax(7rem,1.2fr) ${inputs.map(() => "minmax(6.5rem,1fr)").join(" ")} minmax(6rem,0.9fr) minmax(6rem,0.9fr) 4.5rem`

  return (
    <div className="grid min-w-0 gap-2" data-decision-table>
      {inputs.length === 0 && rules.length === 0 ? <p className="text-xs leading-relaxed text-[var(--wf-ink-3)]">An empty table. Add an input (a column: something the rows compare) and a row (what to do when the cells match).</p> : null}
      <div className="min-w-0 overflow-x-auto rounded-lg border border-[var(--wf-line)] bg-[var(--wf-panel)]">
        <div className="grid min-w-max items-center gap-x-1.5 gap-y-1 p-1.5" style={{ gridTemplateColumns: cols }}>
          <span className="text-center text-[10px] text-[var(--wf-ink-3)]">#</span>
          <span className="px-1 text-[11.5px] font-semibold text-[var(--wf-ink)]">Row</span>
          {inputs.map((input, i) => (
            <InputHead
              key={i}
              input={input}
              index={i}
              inputs={inputs}
              node={node}
              nodes={nodes}
              readOnly={readOnly}
              onInput={(change) => write({ inputs: inputs.map((x, n) => (n === i ? { ...x, ...change } : x)) })}
              onRename={(to) => write(renameInput(inputs, rules, input.id, to))}
              onRemove={() => write(removeInput(inputs, rules, input.id))}
            />
          ))}
          <span className="px-1 text-[11.5px] font-semibold text-[var(--wf-ink)]">Goes to</span>
          <span className="px-1 text-[11.5px] font-semibold text-[var(--wf-ink)]">Output</span>
          <span />
          {rules.map((rule, r) => {
            const problem = portProblem(rule.port)
            return (
              <React.Fragment key={r}>
                <span className="text-center text-[10.5px] text-[var(--wf-ink-3)] tabular-nums">{r + 1}</span>
                <Input
                  aria-label={`Row ${r + 1} name`}
                  className={cn(fieldClass, "h-7 min-w-0 px-2 text-[12px]")}
                  placeholder={`Row ${r + 1}`}
                  disabled={readOnly}
                  value={typeof rule.label === "string" ? rule.label : ""}
                  onChange={(e) => {
                    const { label: _drop, ...rest } = rule
                    setRule(r, e.target.value ? { ...rest, label: e.target.value } : rest)
                  }}
                />
                {inputs.map((input, i) => (
                  <Cell key={i} label={`Row ${r + 1}, ${input.label || input.id}`} cell={rule.when?.[input.id]} readOnly={readOnly} onCell={(text) => setRule(r, setCell(rule, input.id, text))} />
                ))}
                <Input
                  aria-label={`Row ${r + 1} goes to`}
                  aria-invalid={problem !== null || undefined}
                  title={problem ?? undefined}
                  list={listId}
                  className={cn(fieldClass, "wf-mono h-7 min-w-0 px-2 text-[12px]", problem && "border-[var(--wf-bad)]")}
                  placeholder="port"
                  spellCheck={false}
                  disabled={readOnly}
                  value={typeof rule.port === "string" ? rule.port : ""}
                  onChange={(e) => setRule(r, { ...rule, port: e.target.value })}
                />
                <OutputCell
                  output={rule.output}
                  readOnly={readOnly}
                  onOutput={(value) => {
                    const { output: _drop, ...rest } = rule
                    setRule(r, value === undefined ? rest : { ...rest, output: value })
                  }}
                />
                {!readOnly ? (
                  <span className="flex items-center justify-end">
                    <Button type="button" variant="ghost" size="icon-xs" aria-label={`Move row ${r + 1} up`} disabled={r === 0} onClick={() => write({ rules: moveItem(rules, r, -1) })} className={quietButtonClass}>
                      <ArrowUpIcon className="size-3.5" />
                    </Button>
                    <Button type="button" variant="ghost" size="icon-xs" aria-label={`Move row ${r + 1} down`} disabled={r === rules.length - 1} onClick={() => write({ rules: moveItem(rules, r, 1) })} className={quietButtonClass}>
                      <ArrowDownIcon className="size-3.5" />
                    </Button>
                    <Button type="button" variant="ghost" size="icon-xs" aria-label={`Delete row ${r + 1}`} onClick={() => write({ rules: rules.filter((_, n) => n !== r) })} className={cn(quietButtonClass, "hover:text-[var(--wf-bad)]")}>
                      <Trash2Icon className="size-3.5" />
                    </Button>
                  </span>
                ) : (
                  <span />
                )}
              </React.Fragment>
            )
          })}
        </div>
      </div>
      <datalist id={listId}>
        {tablePorts(rules).map((p) => (
          <option key={p} value={p} />
        ))}
      </datalist>
      {!readOnly ? (
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" variant="outline" size="sm" className="h-7 gap-1 px-2 text-xs" onClick={() => write({ rules: [...rules, { when: {}, port: "" }] })}>
            <PlusIcon className="size-3.5" /> Add row
          </Button>
          <Button type="button" variant="outline" size="sm" className="h-7 gap-1 px-2 text-xs" onClick={() => write({ inputs: [...inputs, { id: newInputId(inputs), value: "" }] })}>
            <PlusIcon className="size-3.5" /> Add input
          </Button>
        </div>
      ) : null}
      <ul className="grid gap-0.5 text-[11px] leading-snug text-[var(--wf-ink-3)]">
        <li>
          Rows are tried top to bottom; <b className="font-medium text-[var(--wf-ink-2)]">the first row whose cells all match wins</b>, and none matching leaves by <span className="wf-mono">default</span>.
        </li>
        <li>
          A cell: <span className="wf-mono">empty</span> any value · <span className="wf-mono">pass</span> that value · <span className="wf-mono">a, b</span> any of · <span className="wf-mono">=value &gt;= 15</span> an expression ·{" "}
          <span className="wf-mono">"5"</span> the text 5, not the number.
        </li>
      </ul>
    </div>
  )
}
