/** What a runtime does with an MCP server a session is given, over either of its doors. */
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

/** A program that is spoken to a line at a time. */
function program({ command, args, env }) {
  const child = spawn(command, args, { env: { ...process.env, ...Object.fromEntries(env.map(({ name, value }) => [name, value])) }, stdio: ["pipe", "pipe", "inherit"] });
  const waiting = new Map();
  createInterface({ input: child.stdout }).on("line", (line) => {
    const said = JSON.parse(line);
    waiting.get(said.id)?.(said);
  });
  return {
    send: (message) => {
      child.stdin.write(`${JSON.stringify(message)}\n`);
      if (message.id === undefined) return undefined;
      return new Promise((resolve, reject) => (waiting.set(message.id, resolve), child.once("exit", () => reject(new Error(`${command} ended`)))));
    },
    close: () => child.kill(),
  };
}

/** An address each message is posted to, which answers with JSON or with a stream of it. */
function address({ url, headers = [] }) {
  const mine = Object.fromEntries(headers.map(({ name, value }) => [name, value]));
  let session;
  return {
    send: async (message) => {
      const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...mine, ...(session && { "mcp-session-id": session }) }, body: JSON.stringify(message) });
      session ??= res.headers.get("mcp-session-id");
      const text = await res.text();
      if (message.id === undefined) return undefined;
      if (!res.ok) return { error: { code: res.status, message: text } };
      const said = /event-stream/.test(res.headers.get("content-type")) ? text.split("\n").filter((l) => l.startsWith("data: ")).map((l) => JSON.parse(l.slice(6))) : [JSON.parse(text)];
      return said.find((m) => m.id === message.id);
    },
    close: () => {},
  };
}

/** `ask` answers with `{ result }` or `{ error }`. */
export async function connect(server) {
  const { send, close } = server.url ? address(server) : program(server);
  let id = 0;
  const ask = async (method, params = {}) => {
    const { result, error } = await send({ jsonrpc: "2.0", id: ++id, method, params });
    return error ? { error } : { result };
  };
  const greeting = await ask("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "parity", version: "1.0.0" } });
  await send({ jsonrpc: "2.0", method: "notifications/initialized" });
  return { greeting, ask, close };
}
