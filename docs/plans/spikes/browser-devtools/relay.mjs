// Throwaway /cdp relay: MCP -> here -> upstream browser endpoint. Logs methods,
// can hold Input.* (HOLD file present), and can drop all clients on SIGUSR2.
import { WebSocketServer, WebSocket } from "ws";
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
const [port, upstream, log] = process.argv.slice(2);
writeFileSync(log, "");
const wss = new WebSocketServer({ port: +port, host: "127.0.0.1" });
const pairs = new Set();
wss.on("connection", (client) => {
  const up = new WebSocket(upstream, { perMessageDeflate: false, maxPayload: 256 * 1024 * 1024 });
  const pending = []; const held = []; const open = new Map();
  const sweep = setInterval(() => { const now = Date.now(); for (const [k, v] of open) if (now - v.t > 2000 && !v.logged) { v.logged = true; appendFileSync(log, `  UNANSWERED ${k} ${v.method} ${v.params}\n`); } }, 500);
  pairs.add(client);
  up.on("open", () => { for (const m of pending) up.send(m); pending.length = 0; });
  client.on("message", (raw) => {
    const s = raw.toString(); let m; try { m = JSON.parse(s); } catch {}
    appendFileSync(log, `> ${m?.sessionId ? "S " : "B "}${m?.method}\n`);
    if (process.env.FULL && m?.sessionId) appendFileSync(process.env.FULL, JSON.stringify({ method: m.method, params: m.params ?? {}, sid: m.sessionId }) + "\n");
    if (m?.id != null) open.set(`${m.sessionId ?? "B"}:${m.id}`, { method: m.method, t: Date.now(), params: JSON.stringify(m.params ?? {}).slice(0, 300) });
    if (m?.method?.startsWith("Input.") && existsSync("/tmp/wcv-spike/HOLD")) { held.push(s); appendFileSync(log, `  HELD ${m.method}\n`); const t = setInterval(() => { if (!existsSync("/tmp/wcv-spike/HOLD")) { clearInterval(t); while (held.length) up.send(held.shift()); } }, 100); return; }
    if (up.readyState === 1) up.send(s); else pending.push(s);
  });
  up.on("message", (raw) => {
    const s = raw.toString(); let m; try { m = JSON.parse(s); } catch {}
    if (m?.id != null) { const k = `${m.sessionId ?? "B"}:${m.id}`; const v = open.get(k); if (v?.logged) appendFileSync(log, `  LATE ${k} ${v.method} after ${Date.now() - v.t}ms\n`); open.delete(k); }
    if (m?.method) appendFileSync(log, `< ${m?.sessionId ? "S " : "B "}${m.method}${m.method.startsWith("Target.") ? " " + JSON.stringify(m.params?.targetInfo ? { type: m.params.targetInfo.type, id: m.params.targetInfo.targetId.slice(0, 8), ctx: m.params.targetInfo.browserContextId?.slice(0, 6), opener: m.params.targetInfo.openerId?.slice(0, 8) } : m.params).slice(0, 160) : ""}\n`);
    else if (m?.error) appendFileSync(log, `< ERR id=${m.id} ${JSON.stringify(m.error).slice(0, 200)}\n`);
    client.send(s);
  });
  const end = () => { pairs.delete(client); try { client.close(); } catch {} try { up.close(); } catch {} };
  client.on("close", () => { clearInterval(sweep); end(); }); up.on("close", end); up.on("error", (e) => { appendFileSync(log, `upstream error ${e.message}\n`); end(); });
});
process.on("SIGUSR2", () => { appendFileSync(log, "=== DROP ALL ===\n"); for (const c of pairs) c.close(1001, "relay drop"); });
console.log("relay up", port, "->", upstream);
