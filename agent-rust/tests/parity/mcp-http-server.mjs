/** The full MCP server's smaller cousin over HTTP: streamable at /mcp, the older
    SSE pair at /sse. Run from `agent/`, whose SDK it borrows. */
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const agent = createRequire(join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "deprecated", "agent", "package.json"));
const sdk = (path) => import(pathToFileURL(agent.resolve(`@modelcontextprotocol/sdk/${path}`)));

/** `{ url, close, seen }`. `seen` is the headers of each request. */
export async function startMcp() {
  const [{ Server }, { StreamableHTTPServerTransport }, { SSEServerTransport }, types] = await Promise.all([
    sdk("server/index.js"),
    sdk("server/streamableHttp.js"),
    sdk("server/sse.js"),
    sdk("types.js"),
  ]);
  const build = () => {
    const server = new Server({ name: "http", version: "1" }, { capabilities: { tools: {} } });
    server.setRequestHandler(types.ListToolsRequestSchema, async () => ({
      tools: [
        { name: "echo", description: "Says it back", inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } },
        { name: "ask", inputSchema: { type: "object", properties: {} } },
        { name: "fail", inputSchema: { type: "object", properties: {} } },
      ],
    }));
    server.setRequestHandler(types.CallToolRequestSchema, async (req, extra) => {
      const { name, arguments: args } = req.params;
      if (name === "fail") return { isError: true, content: [{ type: "text", text: "it broke" }] };
      if (name === "ask") {
        const r = await extra.sendRequest(
          { method: "elicitation/create", params: { message: "name?", requestedSchema: { type: "object", properties: { name: { type: "string" } } } } },
          types.ElicitResultSchema,
        );
        return { content: [{ type: "text", text: `${r.action}:${r.content?.name}` }] };
      }
      return { content: [{ type: "text", text: `heard ${args.text}` }] };
    });
    return server;
  };
  const streams = new Map();
  const posts = new Map();
  const seen = [];
  const http = createServer(async (req, res) => {
    seen.push({ method: req.method, url: req.url.split("?")[0], token: req.headers["x-token"] ?? null });
    const url = new URL(req.url, "http://x");
    if (url.pathname === "/sse") {
      const transport = new SSEServerTransport("/messages", res);
      posts.set(transport.sessionId, transport);
      await build().connect(transport);
    } else if (url.pathname === "/messages") {
      await posts.get(url.searchParams.get("sessionId")).handlePostMessage(req, res);
    } else if (url.pathname === "/mcp") {
      let transport = streams.get(req.headers["mcp-session-id"]);
      if (!transport) {
        transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => `s${streams.size + 1}`,
          onsessioninitialized: (id) => void streams.set(id, transport),
        });
        await build().connect(transport);
      }
      await transport.handleRequest(req, res);
    } else {
      res.writeHead(404).end("nothing here");
    }
  });
  await new Promise((r) => http.listen(0, "127.0.0.1", r));
  return {
    url: `http://127.0.0.1:${http.address().port}`,
    seen,
    close: () => new Promise((r) => (http.closeAllConnections(), http.close(r))),
  };
}
