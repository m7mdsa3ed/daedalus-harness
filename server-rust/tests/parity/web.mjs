/**
 * What stands in for every other machine: a server that answers as the scenario says, and keeps all it was asked.
 *
 * An answer is `{ status, headers, body }`. A body that is an object is sent as JSON, and one that is a list is sent a
 * piece at a time as an event stream. No answer is a 404.
 */
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { openaiFrames } from "../../../agent-rust/tests/parity/provider.mjs";

const KEPT = /^(authorization|content-type|accept|x-.*|anthropic-version|mcp-.*)$/;

/** A form's fields, whatever its boundary was. */
function form(bytes, boundary) {
  return bytes.toString("latin1").split(`--${boundary}`).slice(1, -1).map((part) => {
    const [head, ...body] = part.slice(2, -2).split("\r\n\r\n");
    const text = body.join("\r\n\r\n");
    return { head: head.split("\r\n").sort(), ...(text.length < 200 ? { text } : { bytes: text.length, sha256: createHash("sha256").update(text, "latin1").digest("hex").slice(0, 16) }) };
  });
}

function read(type, bytes) {
  if (/json/.test(type)) return JSON.parse(bytes);
  if (/urlencoded/.test(type)) return Object.fromEntries(new URLSearchParams(bytes.toString()));
  if (/multipart/.test(type)) return form(bytes, /boundary="?([^";]+)/.exec(type)[1]);
  return bytes.length ? bytes.toString() : undefined;
}

export async function startWeb(answer) {
  const web = { asked: [], broke: undefined };
  const server = createServer((req, res) => {
    const pieces = [];
    req.on("data", (d) => pieces.push(d));
    req.on("end", async () => {
      const type = req.headers["content-type"] ?? "";
      const headers = Object.fromEntries(Object.entries(req.headers).filter(([name]) => KEPT.test(name)));
      if (/boundary/.test(type)) headers["content-type"] = type.split(";")[0];
      const it = { method: req.method, path: req.url, headers, body: read(type, Buffer.concat(pieces)) };
      web.asked.push(it);
      const said = await Promise.resolve(it).then(answer).catch((err) => ({ status: 500, body: String((web.broke = err)) }));
      const { status = 200, headers: more, body } = said ?? { status: 404, body: { error: "not here" } };
      const json = body && typeof body === "object" && !Array.isArray(body) && !Buffer.isBuffer(body);
      res.writeHead(status, { "content-type": Array.isArray(body) ? "text/event-stream" : json ? "application/json" : "text/plain", ...more });
      if (Array.isArray(body)) for (const piece of body) res.write(piece);
      res.end(json ? JSON.stringify(body) : Array.isArray(body) ? undefined : body);
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  return Object.assign(web, { port, url: `http://127.0.0.1:${port}`, close: () => (server.closeAllConnections(), server.close()) });
}

/** What was asked, place by place: calls that are made beside each other come in either order. How a client of MCP numbers
    its calls is its own business. */
export function byPlace(asked) {
  const out = {};
  for (const { method, path, headers, body } of asked) {
    const { jsonrpc, id, ...call } = body?.jsonrpc ? body : {};
    (out[[method, path, call.method].filter(Boolean).join(" ")] ??= []).push({ headers, body: jsonrpc ? call : body });
  }
  return out;
}

/** A model provider. It says what is in `script` in that order: `{ text }`, `{ calls: [{ id, name, input }] }`, or an
    answer as above. One with `after` waits for that promise. */
export function model(script) {
  const left = [...script];
  return async ({ path, body }) => {
    if (!path.endsWith("/chat/completions")) return;
    const said = left.shift() ?? { status: 500, body: { error: { message: "the script ran out" } } };
    await said.after;
    if (said.status) return said;
    if (body.stream) return { body: [...openaiFrames(said).map((frame) => `data: ${JSON.stringify(frame)}\n\n`), "data: [DONE]\n\n"] };
    const message = { role: "assistant", content: said.text ?? null };
    return { body: { id: "chatcmpl-1", object: "chat.completion", created: 1, model: "served-model", choices: [{ index: 0, message, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } } };
  };
}
