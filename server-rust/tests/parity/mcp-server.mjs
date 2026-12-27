/** An MCP server with one of everything a server can offer: a program over stdio, and `reply` for one behind HTTP. */
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const DAYS = ["friday", "monday", "tuesday"];
const text = (words) => ({ type: "text", text: words });
const ANSWERS = {
  initialize: ({ protocolVersion }) => ({
    protocolVersion,
    capabilities: { tools: {}, prompts: {}, resources: {}, completions: {} },
    serverInfo: { name: "notes", version: "1.2.3" },
    instructions: "Ask for a day.",
  }),
  ping: () => ({}),
  "tools/list": () => ({
    tools: [
      { name: "add", title: "Add", description: "Adds two numbers", inputSchema: { type: "object", properties: { a: { type: "number" }, b: { type: "number" } }, required: ["a", "b"] }, outputSchema: { type: "object", properties: { sum: { type: "number" } } }, annotations: { readOnlyHint: true } },
      { name: "bare", inputSchema: { type: "object" } },
    ],
  }),
  "tools/call": ({ arguments: { a, b } = {} }) => ({ content: [text(`${a + b}`)], structuredContent: { sum: a + b } }),
  "prompts/list": () => ({ prompts: [{ name: "review", title: "Review a day", description: "Reads a day over", arguments: [{ name: "day", description: "Which one", required: true }] }] }),
  "prompts/get": ({ name, arguments: { day } = {} }) => {
    if (name !== "review" || !day) throw new Error("no such prompt, or no day");
    return { description: "Reads a day over", messages: [{ role: "user", content: text(`Review ${day}.`) }, { role: "assistant", content: text("With pleasure.") }] };
  },
  "resources/list": () => ({ resources: [{ uri: "notes://monday", name: "monday", title: "Monday", description: "What was said", mimeType: "text/plain", size: 12 }] }),
  "resources/templates/list": () => ({ resourceTemplates: [{ uriTemplate: "notes://{day}", name: "a day", description: "Any of them", mimeType: "text/plain" }] }),
  "resources/read": ({ uri }) => {
    if (!DAYS.some((day) => uri === `notes://${day}`)) throw new Error(`Resource not found: ${uri}`);
    return { contents: [{ uri, mimeType: "text/plain", text: `Notes of ${uri.slice(8)}` }, { uri: `${uri}/picture`, mimeType: "image/png", blob: "iVBORw0KGgo=" }] };
  },
  "completion/complete": ({ argument }) => {
    const values = DAYS.filter((day) => day.startsWith(argument.value));
    return { completion: { values, total: values.length, hasMore: false } };
  },
};

export function reply({ id, method, params = {} }) {
  if (id === undefined) return undefined;
  if (!ANSWERS[method]) return { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } };
  try {
    return { jsonrpc: "2.0", id, result: ANSWERS[method](params) };
  } catch (err) {
    return { jsonrpc: "2.0", id, error: { code: -32602, message: err.message } };
  }
}

/** The same server for `web.mjs`. */
export const overHttp = ({ method, body }) => {
  if (method !== "POST") return { status: 405, body: "" };
  const said = reply(body);
  return said ? { body: said } : { status: 202, body: "" };
};

if (process.argv[1] === fileURLToPath(import.meta.url))
  createInterface({ input: process.stdin }).on("line", (line) => {
    const said = reply(JSON.parse(line));
    if (said) process.stdout.write(`${JSON.stringify(said)}\n`);
  });
