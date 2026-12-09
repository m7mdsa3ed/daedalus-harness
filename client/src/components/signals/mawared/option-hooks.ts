import { resolveRef } from "./completion"
import { useWorkflowEditor } from "./editor-context"
import { useMcpCatalog, useMcpServers } from "@/lib/queries/catalog"
import { useWorkflowsMeta } from "./meta"

/** A dependency's value: fixed, or a plain settings reference resolved against the live settings. */
export function useDependency(v: unknown): { value: string; reason?: string } {
  const { settings } = useWorkflowEditor()
  const r = resolveRef(v, settings)
  return { value: r.value ?? "", reason: r.reason }
}

/** Says a stored server as its name: a library row's id becomes the row's name, anything else stays as written. */
export function useMcpServerName(): (server: string) => string {
  const list = useMcpServers()
  return (server) => list.find((s) => s.id === server)?.name ?? server
}

type McpToolInfo = { name: string; description: string | null; inputSchema?: Record<string, unknown> | null }

/** Resolves a tool's server and tool (fixed or =settings.x) and loads the server's tool list. */
export function useMcpTool(serverValue: unknown, toolValue: unknown) {
  const server = useDependency(serverValue)
  const tool = useDependency(toolValue)
  const list = useMcpServers()
  const servers = { isLoading: false }
  const meta = useWorkflowsMeta()
  const builtin = meta.data?.builtinMcp?.find((s) => s.name === server.value)
  // By id first, then by name: the order the runtime resolves a step's server in.
  const id = builtin ? null : ((list.find((s) => s.id === server.value) ?? list.find((s) => s.name === server.value))?.id ?? null)
  // The library's stored listing of the server (`useMcpCatalog`): no connect while it is fresh.
  const catalog = useMcpCatalog(id ?? "", id !== null)
  const q = { isLoading: catalog.isLoading, isError: catalog.isError || catalog.data?.ok === false, data: catalog.data?.tools.map((t) => ({ name: t.name, description: t.description ?? null, inputSchema: (t.inputSchema as Record<string, unknown> | undefined) ?? null })) }
  const tools: McpToolInfo[] = builtin ? builtin.tools : (q.data ?? [])
  const serverProblem = !server.value
    ? `Can't resolve the MCP server: ${server.reason}.`
    : !builtin && !servers.isLoading && !meta.isLoading && id === null
      ? `No MCP server named "${server.value}".`
      : undefined
  const info = tool.value ? tools.find((x) => x.name === tool.value) : undefined
  const toolProblem = serverProblem
    ? undefined
    : !tool.value
      ? `Can't resolve the tool: ${tool.reason}.`
      : (builtin || (!q.isLoading && q.data)) && !info
        ? `"${server.value}" has no tool "${tool.value}".`
        : undefined
  return {
    server: server.value,
    tool: tool.value,
    tools,
    info,
    builtin: !!builtin,
    loading: !builtin && (servers.isLoading || meta.isLoading || (q.isLoading && id !== null)),
    toolsError: !builtin && q.isError,
    serverProblem,
    toolProblem,
  }
}
