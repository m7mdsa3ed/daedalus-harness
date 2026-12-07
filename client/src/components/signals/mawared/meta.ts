/* The expression editor's metadata (mawared `lib/workflows-meta.ts`), read
   from `GET /api/signals/meta` on the active connection. */
import { useQuery } from "@tanstack/react-query"
import { api } from "@/lib/settings"
import { useServer } from "@/lib/server-context"
import { signalsKey } from "@/lib/queries/keys"
import type { FieldSource } from "./workflows-api"

/** Mirrors ai-agent-server/src/routes/workflowsMeta.ts. */

export type FunctionDoc = { name: string; signature: string; description: string; group: string }
export type ScopeName = { name: string; description: string }
export type OutputField = { name: string; description: string }
export type NodeOutputDoc = { passthrough?: boolean; dynamic?: string; fields?: OutputField[] }

/**
 * JSON schema with the builder hints of ai-agent-server/src/workflows/schemas.ts:
 * x-kind (expression: bare expression, template, textarea, schema: a JSON schema
 * built in a form, toolArgs: arguments of the sibling server/tool), x-source /
 * x-dependsOn (live choices), x-fixed (read as is: no expressions inside).
 */
export type JsonSchema = {
  type?: string | string[]
  title?: string
  description?: string
  properties?: Record<string, JsonSchema>
  required?: string[]
  enum?: unknown[]
  const?: unknown
  oneOf?: JsonSchema[]
  items?: JsonSchema
  default?: unknown
  additionalProperties?: boolean | JsonSchema
  "x-kind"?: "expression" | "template" | "textarea" | "schema" | "toolArgs"
  "x-source"?: FieldSource | "statePaths"
  "x-dependsOn"?: string
  "x-fixed"?: boolean
  /** Never one expression as a whole; its parts may be. */
  "x-literal"?: boolean
  format?: string
  pattern?: string
  minLength?: number
  maxLength?: number
  minimum?: number
  maximum?: number
  minItems?: number
  /** Sample values (JSON Schema `examples`): offered under the field and in the JSON view's example. */
  examples?: unknown[]
  /** One line of how-to under the description (harness extension). */
  "x-hint"?: string
  /** One line of meaning per `enum` value, same order; drawn on its choice card. */
  "x-enumDescriptions"?: string[]
  /** A lucide icon name (kebab-case) for this schema's choice card; ChoiceCards' ICONS table lists the ones it draws. */
  "x-icon"?: string
  /** Groups the key under a heading in the form; "Advanced" sits last and starts folded (harness extension). */
  "x-section"?: string
}

export type WorkflowsMeta = {
  functions: FunctionDoc[]
  roots: ScopeName[]
  /** "<nodeType>.<fieldKey>" -> extra names that field's expressions see. */
  locals: Record<string, ScopeName[]>
  outputs: Record<string, NodeOutputDoc>
  /** Payload fields of platform events (call.inbound, call.missed...). */
  events?: Record<string, OutputField[]>
  /** Shapes of the workflow-level JSON values, rendered as forms. */
  schemas?: { triggers: JsonSchema; interrupts: JsonSchema; simulationScript: JsonSchema; formSchema?: JsonSchema }
  /** MCP servers built into workflows (not on the MCPs page), e.g. "channel". */
  builtinMcp?: BuiltinMcpServer[]
  /** Step types an event handler (definition.on) may run. */
  handlerStepTypes?: string[]
  /** The event registry: claim events reach one consumer; system events only the platform raises. */
  eventDefs?: Array<{ name: string; description: string; delivery: "broadcast" | "claim"; owner: "system" | "any" | string }>
}

export type BuiltinMcpServer = {
  name: string
  description: string
  tools: Array<{ name: string; description: string | null; inputSchema?: Record<string, unknown> | null }>
}


/** Expression docs; static per server build. Errors leave autocomplete with names only. */
export function useWorkflowsMeta() {
  const server = useServer()
  return useQuery({
    queryKey: signalsKey(server).concat(["meta"]),
    queryFn: ({ signal }) => api<WorkflowsMeta>(server, "/api/signals/meta", { signal }),
    staleTime: Infinity,
    retry: 1,
    // Static per *server* build, but the persisted cache is busted per client
    // build: restored from localStorage it outlives a server deploy and draws
    // the old trigger/value schemas. One fetch per page load is cheap.
    meta: { persist: false },
  })
}
