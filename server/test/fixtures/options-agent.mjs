// A small ACP agent for the saved-settings and option-cache suites. It offers a
// model, an option `x`, one only the model `deep` has, and two modes, and is
// steered by files in the directory `CTL` names:
//   crash     exit on session/new and session/load
//   newDelay  ms to wait before answering those two
//   setDelay  ms to wait before answering session/set_config_option
//   models    how many models to offer
//   refuse    an option id whose changes are refused
//   noPlan    the `plan` mode is gone
// Every spawn adds a line to `spawns`.
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const file = (name) => join(process.env.CTL, name);
const on = (name) => existsSync(file(name));
const read = (name) => (on(name) ? readFileSync(file(name), "utf8") : "");
const wait = (name) => new Promise((resolve) => setTimeout(resolve, Number(read(name)) || 0));
appendFileSync(file("spawns"), `${process.pid}\n`);

const models = on("models") ? Array.from({ length: Number(read("models")) }, (_, i) => `m${i}`) : ["plain", "deep"];
const now = { model: models[0], x: "a", deepOnly: "off", mode: "default" };
const select = (id, name, category, values) => ({ id, name, type: "select", category, currentValue: now[id], options: values.map((value) => ({ value, name: value })) });
const options = () => [
  select("model", "Model", "model", models),
  select("x", `X from ${process.env.TAG}`, "other", ["a", "b"]),
  ...(now.model === "deep" ? [select("deepOnly", "Deep only", "other", ["off", "on"])] : []),
];
const modes = () => ({ currentModeId: now.mode, availableModes: [{ id: "default", name: "Default" }, ...(on("noPlan") ? [] : [{ id: "plan", name: "Plan" }])] });
const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);

async function handle({ id, method, params }) {
  if (id === undefined || !method) return;
  const answer = (result) => send({ id, result });
  if (method === "initialize") return answer({ protocolVersion: 1, agentCapabilities: { loadSession: true }, authMethods: [] });
  if (method === "session/new" || method === "session/load") {
    if (on("crash")) process.exit(3);
    await wait("newDelay");
    return answer({ ...(method === "session/new" ? { sessionId: `s-${process.pid}` } : {}), modes: modes(), configOptions: options() });
  }
  if (method === "session/set_config_option") {
    await wait("setDelay");
    if (read("refuse") === params.configId) return send({ id, error: { code: -32602, message: "not that one" } });
    now[params.configId] = params.value;
    return answer({ configOptions: options() });
  }
  if (method === "session/set_mode") now.mode = params.modeId;
  return answer({});
}
let last = Promise.resolve();
createInterface({ input: process.stdin }).on("line", (line) => (last = last.then(() => handle(JSON.parse(line)))));
