#!/usr/bin/env node
import { createReadStream, openSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import * as acp from "./acp.js";
import { buildAgentApp, VERSION } from "./app.js";
import { configPath, loadConfig, providerEnv, resolveProvider } from "./cli-config.js";
import { readEnv } from "./env.js";
import { PAUSED_NOTIFICATION, RETRY_NOTIFICATION, type RetryNotification } from "./hold.js";
import { connectLocal, EXTENSION_UPDATE_METHOD } from "./local.js";

/*
 * `daedalus` — the runtime as a command, with no harness and no spawn.
 *
 * The agent and its client share this one process over `connectLocal`: the
 * same app, handlers and protocol a spawned agent speaks, minus the child and
 * the ndJSON hop. One prompt per invocation; the conversation lives in the
 * runtime's own store, so `--continue` and `--resume` pick it back up.
 */

const MODES = ["default", "acceptEdits", "bypassPermissions", "plan"] as const;
type Mode = (typeof MODES)[number];

const HELP = `daedalus ${VERSION} - the Daedalus agent from the command line

Usage:
  daedalus [options] <prompt...>
  echo "prompt" | daedalus [options]

Options:
  -m, --model <id>       model to run (default: the provider's default)
  -p, --provider <name>  provider from the config (default: 9router)
  -e, --effort <level>   none | minimal | low | medium | high | xhigh | max
  -c, --continue         continue the newest session in this directory
  -r, --resume <id>      continue a session by id
      --mode <mode>      default | acceptEdits | bypassPermissions | plan
  -y, --yes              run every tool without asking (bypassPermissions)
      --models           list the provider's models and exit
      --sessions         list this directory's sessions and exit
  -h, --help             show this help
  -v, --version          show the version

Config: ${configPath()}
  {"provider": "9router", "providers": {"9router": {"apiKey": "sk-..."}}}
The key may also come from NINE_ROUTER_API_KEY or DAEDALUS_AGENT_API_KEY.`;

const dim = (s: string) => (process.stderr.isTTY ? `\x1b[2m${s}\x1b[22m` : s);
const red = (s: string) => (process.stderr.isTTY ? `\x1b[31m${s}\x1b[39m` : s);

function fail(message: string, code = 1): never {
  process.stderr.write(`${red("daedalus:")} ${message}\n`);
  process.exit(code);
}

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return "";
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

/* A permission ask needs a person. The prompt itself may have arrived on a
   piped stdin, so the answer is read from the terminal, never from stdin. */
async function askTerminal(question: string): Promise<string | null> {
  let input: NodeJS.ReadableStream;
  if (process.stdin.isTTY) input = process.stdin;
  else {
    /* Opened synchronously so a missing terminal (cron, CI) is a null answer
       here rather than an unhandled stream error later. */
    let fd: number;
    try {
      fd = openSync("/dev/tty", "r");
    } catch {
      return null;
    }
    input = createReadStream("", { fd, autoClose: true });
  }
  const rl = createInterface({ input, output: process.stderr });
  try {
    return (await rl.question(question)).trim().toLowerCase();
  } finally {
    rl.close();
    if (input !== process.stdin) (input as NodeJS.ReadableStream & { destroy?: () => void }).destroy?.();
  }
}

async function main(): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      allowPositionals: true,
      options: {
        model: { type: "string", short: "m" },
        provider: { type: "string", short: "p" },
        effort: { type: "string", short: "e" },
        continue: { type: "boolean", short: "c" },
        resume: { type: "string", short: "r" },
        mode: { type: "string" },
        yes: { type: "boolean", short: "y" },
        models: { type: "boolean" },
        sessions: { type: "boolean" },
        help: { type: "boolean", short: "h" },
        version: { type: "boolean", short: "v" },
      },
    });
  } catch (err) {
    fail(`${(err as Error).message}\n\n${HELP}`, 2);
  }
  const { values: opt, positionals } = parsed;
  if (opt.help) {
    process.stdout.write(`${HELP}\n`);
    return 0;
  }
  if (opt.version) {
    process.stdout.write(`${VERSION}\n`);
    return 0;
  }
  if (opt.continue && opt.resume) fail("--continue and --resume are exclusive", 2);
  if (opt.mode && !MODES.includes(opt.mode as Mode)) fail(`--mode must be one of: ${MODES.join(", ")}`, 2);
  const mode: Mode | undefined = opt.yes ? "bypassPermissions" : (opt.mode as Mode | undefined);

  const provider = resolveProvider(loadConfig(), opt.provider);
  if (opt.models) {
    for (const [id, [ctx, out]] of Object.entries(provider.models)) {
      const mark = id === provider.defaultModel ? "*" : " ";
      process.stdout.write(`${mark} ${id}  ${dim(`${Math.round(ctx / 1000)}k ctx, ${Math.round(out / 1000)}k out`)}\n`);
    }
    return 0;
  }
  const model = opt.model ?? process.env.DAEDALUS_AGENT_MODEL ?? provider.defaultModel;

  /* Provider first, then any real DAEDALUS_AGENT_* the shell sets, then the
     command line. A held turn waits for a person to change the model and
     resume — this command has no such door, so a failure ends the turn. */
  const env = readEnv({
    ...providerEnv(provider, model),
    ...process.env,
    DAEDALUS_AGENT_MODEL: model,
    ...(opt.effort ? { DAEDALUS_AGENT_EFFORT: opt.effort } : {}),
    DAEDALUS_AGENT_HOLD_ON_ERROR: "0",
    /* Nor a door back for a command that outlives the call: the process
       exits with the answer, and a backgrounded job would die with it. */
    DAEDALUS_AGENT_BACKGROUND_SHELL: "0",
  });
  if (!opt.sessions && !env.apiKey) {
    fail(`no API key for provider "${opt.provider ?? loadConfig().provider}". Put "apiKey" in ${configPath()}${provider.apiKeyEnv ? ` or set ${provider.apiKeyEnv}` : ""}.`);
  }

  const cwd = process.cwd();
  if (opt.sessions) {
    return withAgent(env, async (agent) => {
      const { sessions } = await agent.request("session/list", { cwd });
      for (const s of sessions) {
        process.stdout.write(`${s.sessionId}  ${dim(s.updatedAt ?? "")}  ${s.title ?? ""}\n`);
      }
      return 0;
    });
  }

  const text = (positionals.join(" ") || (await readStdin())).trim();
  if (!text) fail(`no prompt\n\n${HELP}`, 2);

  return withAgent(env, async (agent, state) => {
    let sessionId: string;
    if (opt.continue || opt.resume) {
      let id = opt.resume;
      if (!id) {
        const { sessions } = await agent.request("session/list", { cwd });
        id = sessions[0]?.sessionId;
        if (!id) fail(`no session to continue in ${cwd}`);
      }
      await agent.request("session/resume", { sessionId: id, cwd, mcpServers: [] });
      sessionId = id;
    } else {
      ({ sessionId } = await agent.request("session/new", { cwd, mcpServers: [] }));
    }
    if (mode) await agent.request("session/set_mode", { sessionId, modeId: mode });

    /* First Ctrl-C cancels the turn (the runtime answers `cancelled`); a
       second one leaves without waiting. */
    let interrupted = false;
    process.on("SIGINT", () => {
      if (interrupted) process.exit(130);
      interrupted = true;
      process.stderr.write(dim("\ncancelling... (Ctrl-C again to quit)\n"));
      void agent.notify("session/cancel", { sessionId });
    });

    const started = Date.now();
    const { stopReason } = await agent.request("session/prompt", {
      sessionId,
      prompt: [{ type: "text", text }],
    });
    state.endLine();
    process.stderr.write(dim(`\n[${stopReason} in ${((Date.now() - started) / 1000).toFixed(1)}s - ${model} - resume: daedalus -r ${sessionId}]\n`));
    if (stopReason === "end_turn") return 0;
    if (stopReason === "cancelled") return 130;
    return 1;
  });
}

interface RenderState {
  /** Ends a run of streamed text with a newline, so what follows starts clean. */
  endLine(): void;
}

/* The client half: draws the runtime's updates on the terminal and answers
   its permission asks. It claims nothing optional, so the runtime offers no
   form questions (`ask_user`) and folds subagents into their tool result —
   neither has anywhere to land in a one-shot command. */
async function withAgent(
  env: ReturnType<typeof readEnv>,
  op: (agent: acp.ClientContext, state: RenderState) => Promise<number>,
): Promise<number> {
  let midLine = false;
  let inThought = false;
  const state: RenderState = {
    endLine() {
      if (midLine) process.stdout.write("\n");
      midLine = false;
    },
  };
  const tools = new Map<string, string>();

  const onUpdate = (update: { sessionUpdate?: string } & Record<string, unknown>) => {
    switch (update.sessionUpdate) {
      case "agent_message_chunk": {
        const content = update.content as { type?: string; text?: string } | undefined;
        if (content?.type !== "text" || !content.text) return;
        if (inThought) process.stderr.write("\n");
        inThought = false;
        process.stdout.write(content.text);
        midLine = !content.text.endsWith("\n");
        return;
      }
      case "agent_thought_chunk": {
        const content = update.content as { type?: string; text?: string } | undefined;
        if (content?.type !== "text" || !content.text || !process.stderr.isTTY) return;
        state.endLine();
        inThought = true;
        process.stderr.write(dim(content.text));
        return;
      }
      case "tool_call": {
        const id = String(update.toolCallId);
        const title = String(update.title ?? "tool");
        tools.set(id, title);
        state.endLine();
        if (inThought) process.stderr.write("\n");
        inThought = false;
        process.stderr.write(dim(`- ${title}\n`));
        return;
      }
      case "tool_call_update": {
        if (update.status !== "failed") return;
        const title = tools.get(String(update.toolCallId)) ?? "tool";
        state.endLine();
        process.stderr.write(red(`  ${title} failed\n`));
        return;
      }
    }
  };

  const client = acp
    .client({ name: "daedalus-cli" })
    .onNotification(
      "session/update",
      (params: unknown) => params as { update: { sessionUpdate?: string } & Record<string, unknown> },
      ({ params }) => onUpdate(params.update),
    )
    /* The runtime's own kinds (model calls, subagent usage) arrive here;
       nothing in them is drawn. */
    .onNotification(EXTENSION_UPDATE_METHOD, (params: unknown) => params, () => {})
    .onNotification(PAUSED_NOTIFICATION, (params: unknown) => params, () => {})
    .onNotification(
      RETRY_NOTIFICATION,
      (params: unknown) => params as RetryNotification,
      ({ params }) => {
        if (params.attempt === null) return;
        state.endLine();
        process.stderr.write(
          dim(`retrying (${params.attempt}${params.of ? ` of ${params.of}` : ""}): ${params.message ?? "request failed"}\n`),
        );
      },
    )
    .onRequest("session/request_permission", async ({ params }) => {
      state.endLine();
      const title = params.toolCall.title ?? "a tool";
      const raw = params.toolCall.rawInput as { command?: unknown } | undefined;
      const detail = typeof raw?.command === "string" ? `\n  ${raw.command}` : "";
      const answer = await askTerminal(`Allow ${title}?${detail}\n  [y]es / [a]lways / [N]o: `);
      if (answer === null) {
        process.stderr.write(red("no terminal to ask on; rejected. Use --yes to run tools unattended.\n"));
      }
      const optionId = answer === "y" || answer === "yes" ? "allow" : answer === "a" || answer === "always" ? "allow_always" : "reject";
      return { outcome: { outcome: "selected", optionId } } as acp.RequestPermissionResponse;
    });

  const pair = connectLocal(buildAgentApp({ env }), client);
  try {
    await pair.agent.request("initialize", {
      protocolVersion: acp.PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
    });
    return await op(pair.agent, state);
  } finally {
    pair.close();
  }
}

/* stdout is the answer; everything else — a library's console.log included —
   goes to stderr, so `daedalus ... > answer.md` holds only the answer. */
console.log = console.error;
console.info = console.error;

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    /* A failed prompt arrives as a JSON-RPC "Internal error" whose cause is in
       `data.details` — the provider's own words, which are what to show. */
    const details = (err as { data?: { details?: unknown } })?.data?.details;
    const message = err instanceof Error ? err.message : typeof err === "object" ? JSON.stringify(err) : String(err);
    fail(typeof details === "string" && details ? `${message}: ${details}` : message);
  },
);
