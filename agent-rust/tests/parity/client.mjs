/**
 * An ACP client over ndJSON stdio, for driving either runtime the same way.
 * No SDK: what is compared is the wire, so nothing may parse or default it.
 */
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..", "..");

export const RUNTIMES = {
  ts: { command: join(root, "deprecated", "agent", "node_modules", ".bin", "tsx"), args: [join(root, "deprecated", "agent", "src", "index.ts")] },
  rust: { command: process.env.DAEDALUS_BIN ?? join(root, "agent-rust", "target", "debug", "daedalus"), args: ["acp"] },
};

/** What the harness itself claims. */
export const FULL_CAPS = {
  fs: { readTextFile: false, writeTextFile: false },
  session: { compaction: {}, configOptions: { boolean: {} } },
  plan: {},
  elicitation: { form: {}, url: {} },
  subagents: {},
};

export class Client {
  constructor(runtime, env) {
    this.updates = []; // session/update params, in order
    this.notes = []; // every other notification
    this.asks = []; // permission requests
    this.forms = []; // elicitations
    this.permission = () => "allow";
    this.elicitation = () => ({ action: "decline" });
    this.stderr = "";
    this.pending = new Map();
    this.seq = 0;
    const { command, args } = RUNTIMES[runtime];
    this.child = spawn(command, args, { env, stdio: ["pipe", "pipe", "pipe"], cwd: join(root, "deprecated", "agent") });
    this.child.stderr.on("data", (d) => (this.stderr += d));
    this.exited = new Promise((r) => this.child.on("exit", r));
    void this.exited.then(() => {
      for (const p of this.pending.values()) p.reject(new Error(`the agent exited\n${this.stderr}`));
    });
    createInterface({ input: this.child.stdout }).on("line", (line) => this.receive(JSON.parse(line)));
  }

  send(message) {
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  }

  receive(m) {
    if (m.method && m.id !== undefined) {
      const answer = async () => {
        if (m.method === "session/request_permission") {
          this.asks.push(m.params);
          return { outcome: { outcome: "selected", optionId: await this.permission(m.params) } };
        }
        if (m.method === "elicitation/create") {
          this.forms.push(m.params);
          return this.elicitation(m.params);
        }
        throw new Error(`unexpected request ${m.method}`);
      };
      answer().then(
        (result) => this.send({ id: m.id, result }),
        (err) => this.send({ id: m.id, error: { code: -32603, message: err.message } }),
      );
    } else if (m.method === "session/update") this.updates.push(m.params);
    else if (m.method) this.notes.push({ method: m.method, params: m.params });
    else {
      const p = this.pending.get(m.id);
      this.pending.delete(m.id);
      if (!p) return;
      if (m.error) p.reject(Object.assign(new Error(m.error.message), { code: m.error.code, data: m.error.data }));
      else p.resolve(m.result);
    }
  }

  request(method, params) {
    const id = ++this.seq;
    const answer = new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
    this.send({ id, method, params });
    return answer;
  }

  notify(method, params) {
    this.send({ method, params });
  }

  /** Wait until `check` holds, or say what was seen instead. */
  async until(check, what, ms = 15_000) {
    const end = Date.now() + ms;
    while (!check()) {
      if (Date.now() > end) throw new Error(`timed out waiting for ${what}\n${this.stderr.slice(-2000)}`);
      await new Promise((r) => setTimeout(r, 10));
    }
  }

  async close() {
    this.child.stdin.end();
    const killer = setTimeout(() => this.child.kill("SIGKILL"), 3_000);
    await this.exited;
    clearTimeout(killer);
  }
}
