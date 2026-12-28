import * as React from "react"
import type { FieldSpec, WorkflowNode } from "./workflows-api"

/**
 * FieldSpec.when: a field that applies only while a sibling field holds one
 * of `in` (or none of `notIn`). An absent value reads as "", so the default
 * of a select must be spelled by the condition, not assumed.
 */
export function fieldApplies(field: FieldSpec, config: Record<string, unknown> | undefined): boolean {
  const w = field.when
  if (!w) return true
  const raw = config?.[w.key]
  const v = typeof raw === "string" ? raw : raw == null ? "" : String(raw)
  if (w.in && !w.in.includes(v)) return false
  if (w.notIn && w.notIn.includes(v)) return false
  return true
}

/** The config without the values of fields that do not apply to it; the same object when there are none. */
export function dropInapplicable(fields: FieldSpec[], config: Record<string, unknown>): Record<string, unknown> {
  const stale = fields.filter((f) => config[f.key] !== undefined && !fieldApplies(f, config))
  if (!stale.length) return config
  const next = { ...config }
  for (const f of stale) delete next[f.key]
  return next
}

/**
 * A step saved before its fields declared `when` (or written by the API, the
 * copilot or an import) can hold a value the editor no longer draws, which
 * the reader could neither see nor clear. Opening it in an editable view
 * drops those values once, as an ordinary edit the reader saves.
 */
export function useDropInapplicable(node: WorkflowNode, fields: FieldSpec[], onChange: (node: WorkflowNode) => void, readOnly?: boolean) {
  const config = node.config ?? {}
  const cleaned = dropInapplicable(fields, config)
  const stale = cleaned !== config
  React.useEffect(() => {
    if (stale && !readOnly) onChange({ ...node, config: cleaned })
  }, [node.id, stale, readOnly]) // eslint-disable-line react-hooks/exhaustive-deps -- once per stale state, with the node as it is then
}
