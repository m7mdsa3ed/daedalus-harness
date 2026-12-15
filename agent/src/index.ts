import { Readable, Writable } from "node:stream";
import type { LogWarningsFunction, Warning } from "ai";
import { ndJsonStream } from "./acp.js";
import { buildAgentApp } from "./app.js";
import { readEnv } from "./env.js";

/* stdout belongs to the protocol — everything human goes to stderr, which the
   harness tails and splices into errors. */
console.log = console.error;
console.info = console.error;

/* The AI SDK reports every provider warning through process.emitWarning, and
   stderr is a file the harness keeps: a warning raised once per message is
   therefore a log that grows all turn (one thread's was 290 MB of a single
   repeated line). Repeats are counted instead of printed — the warning is said
   with its count when it goes quiet, so nothing is lost but the repetition. */
const warningCounts = new Map<string, number>();
let warningCountsTimer: NodeJS.Timeout | undefined;

function noteWarning(warning: Warning): string {
  switch (warning.type) {
    case "unsupported":
      return `The feature "${warning.feature}" is not supported.${warning.details ? ` ${warning.details}` : ""}`;
    case "compatibility":
      return `The feature "${warning.feature}" is used in a compatibility mode.${warning.details ? ` ${warning.details}` : ""}`;
    case "deprecated":
      return `Deprecated: "${warning.setting}". ${warning.message}`;
    default:
      return warning.message;
  }
}

const logWarnings: LogWarningsFunction = ({ warnings, provider, model }) => {
  for (const warning of warnings) {
    const where = provider != null && model != null ? ` (${provider} / ${model})` : "";
    const message = `AI SDK Warning${where}: ${noteWarning(warning)}`;
    warningCounts.set(message, (warningCounts.get(message) ?? 0) + 1);
  }
  warningCountsTimer ??= setTimeout(() => {
    warningCountsTimer = undefined;
    for (const [message, count] of warningCounts) {
      process.stderr.write(`${message}${count > 1 ? ` (x${count})` : ""}\n`);
    }
    warningCounts.clear();
  }, 5_000).unref();
};
globalThis.AI_SDK_LOG_WARNINGS = logWarnings;

const app = buildAgentApp({ env: readEnv() });
const connection = app.connect(
  ndJsonStream(Writable.toWeb(process.stdout) as WritableStream<Uint8Array>, Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>),
);

void connection.closed.then(() => process.exit(0));

process.on("uncaughtException", (err) => {
  process.stderr.write(`uncaught: ${err.stack ?? String(err)}\n`);
  process.exit(1);
});
process.on("unhandledRejection", (err) => {
  process.stderr.write(`unhandled rejection: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
});
