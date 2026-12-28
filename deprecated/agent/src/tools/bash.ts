import { spawn } from "node:child_process";
import { tool } from "ai";
import { z } from "zod";
import type { ToolMeta, ToolRuntime } from "./context.js";
import { inputOf } from "./context.js";
import { checkPermission } from "../permissions.js";
import {
  appendOutput,
  elapsed,
  finishJob,
  killJob,
  moveToBackground,
  newJob,
  noteProgress,
  outcome,
  readNewOutput,
  type ShellJob,
} from "../background.js";

const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 600_000;
const OUTPUT_LIMIT = 64_000;
const DELTA_THROTTLE_MS = 100;
/** How long `bash_kill` waits for a killed group to close before answering. */
const KILL_SETTLE_MS = 2_000;

export const bashMeta: ToolMeta = {
  kind: "execute",
  /* The model's own sentence when it wrote one, and the command itself when it
     did not — a reader gets prose or the thing that ran, never "Bash" twice. */
  title: (input) => {
    const said = String(inputOf(input).description ?? "").trim();
    if (said) return said;
    const command = String(inputOf(input).command ?? "");
    return command.length > 80 ? `${command.slice(0, 80)}…` : command || "Run command";
  },
};

export const bashOutputMeta: ToolMeta = {
  kind: "other",
  title: (input) => `Read background job ${String(inputOf(input).job_id ?? "")}`.trim(),
};

export const bashKillMeta: ToolMeta = {
  kind: "other",
  title: (input) => `Stop background job ${String(inputOf(input).job_id ?? "")}`.trim(),
};

const BASE_DESCRIPTION =
  "Execute a shell command. Each call is a fresh `bash -c` in the session's working directory, so `cd` does not carry over between calls — use absolute paths or chain with `&&`. stdout and stderr stream back combined, and a non-zero exit is reported rather than thrown. stdin is closed, so never run an interactive command; prefer the read_file, glob and grep tools over cat, find and grep.";

/**
 * A command runs until it ends or its timeout kills it: the model has no way to
 * put one in the background. A person has (`moveForegroundShells`), where
 * `movable` — decided by `buildTools` — says the thread can hear how it ended.
 */
export function makeBashTool(rt: ToolRuntime, movable: boolean) {
  return tool({
    description: `${BASE_DESCRIPTION} The command is killed at the timeout, and a process it leaves behind (\`&\`, nohup) is stopped when it ends.${
      movable
        ? " You cannot run a command in the background; only the user can, by moving one that is running. The call then returns what it printed so far and a job id, and the result arrives later as a <task-notification> — do not poll or sleep for it. bash_output reads a job's new output, bash_kill stops it."
        : ""
    }`,
    inputSchema: z.object({
      command: z.string().describe("The shell command to run"),
      description: descriptionField(),
      timeout_ms: z
        .number()
        .int()
        .min(1000)
        .max(MAX_TIMEOUT_MS)
        .optional()
        .describe(`Timeout in milliseconds (default ${DEFAULT_TIMEOUT_MS}, max ${MAX_TIMEOUT_MS}). Raise it for a long build or test run.`),
    }),
    execute: async ({ command, description, timeout_ms = DEFAULT_TIMEOUT_MS }, options) => {
      await checkPermission(rt.ctx, rt.session, "execute", {
        toolCallId: options.toolCallId,
        toolName: "bash",
        title: bashMeta.title({ command, description }),
        kind: "execute",
        rawInput: { command, ...(description ? { description } : {}), timeout_ms },
      });
      return runCommand(rt, command, description, timeout_ms, movable, options.toolCallId, options.abortSignal);
    },
  });
}

/** `bash_output` and `bash_kill`, offered beside a `bash` a person may move. No
    permission: the job was approved when it was started, and reading or
    stopping it touches nothing else. */
export function makeBackgroundJobTools(rt: ToolRuntime) {
  const jobOf = (id: string): ShellJob => {
    const job = rt.session.shellJobs.get(id.trim());
    if (job) return job;
    const known = [...rt.session.shellJobs.keys()];
    throw new Error(`no background job "${id}" in this session${known.length ? ` (jobs: ${known.join(", ")})` : ""}`);
  };
  const jobId = z.string().describe("The job id bash returned, e.g. shell-1");
  return {
    bash_output: tool({
      description:
        "Read what a background bash job printed since the last read, and whether it is still running. Its end arrives on its own as a <task-notification>, so call this only when you need its output before then — never in a loop.",
      inputSchema: z.object({ job_id: jobId }),
      execute: async ({ job_id }) => {
        const job = jobOf(job_id);
        const output = readNewOutput(job).trimEnd();
        return `${output || "[no new output]"}\n[${job.id} ${outcome(job)}]`;
      },
    }),
    bash_kill: tool({
      description: "Stop a background bash job and everything it started. Returns the output it had not reported yet.",
      inputSchema: z.object({ job_id: jobId }),
      execute: async ({ job_id }) => {
        const job = jobOf(job_id);
        if (job.state !== "running") {
          const output = readNewOutput(job).trimEnd();
          return `${output ? `${output}\n` : ""}[${job.id} had already ended: it ${outcome(job)}]`;
        }
        killJob(job, "model");
        await Promise.race([job.done, new Promise((resolve) => setTimeout(resolve, KILL_SETTLE_MS).unref())]);
        const output = readNewOutput(job).trimEnd();
        return `${output ? `${output}\n` : ""}[${job.id} stopped]`;
      },
    }),
  };
}

function descriptionField() {
  return z
    .string()
    .optional()
    .describe(
      "Clear, concise description of what this command does in 5-10 words, in active voice (`ls` → \"List files in current directory\"). It is the line a reader sees beside the call.",
    );
}

function runCommand(
  rt: ToolRuntime,
  command: string,
  description: string | undefined,
  timeoutMs: number,
  movable: boolean,
  toolCallId: string,
  abortSignal: AbortSignal | undefined,
): Promise<string> {
  return new Promise((resolvePromise) => {
    const child = spawn("bash", ["-c", command], {
      cwd: rt.session.cwd,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: true, // own process group, so the kill below reaches backgrounded grandchildren
    });
    /* Fed from the first byte, so a command that moves to the background
       keeps everything it printed in front of the model too. */
    const job = newJob(child, command, description, toolCallId);
    /* The call has answered — the command closed or failed to start, or a
       person moved it to the background (`backgrounded`) and the job owns it
       from here. */
    let answered = false;
    let backgrounded = false;

    let output = "";
    let truncated = false;
    let pendingDelta = "";
    let deltaTruncated = false;
    let deltaTimer: NodeJS.Timeout | null = null;

    /* Killing `child` alone reaps only `bash -c`; anything it backgrounded
       survives. Signal the whole group, guarding the race where it exited. */
    const killTree = () => {
      if (!child.pid) return;
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        // group already gone
      }
    };

    /* Codex-style live output: the content block is the tool result, the
       stream is `_meta.terminal_output_delta` on interim updates, which the
       client accumulates. Transient — a load replay gets the final text. */
    const flushDelta = () => {
      deltaTimer = null;
      if (!pendingDelta) return;
      const data = pendingDelta;
      pendingDelta = "";
      void rt.emit.transient({
        sessionUpdate: "tool_call_update",
        toolCallId,
        status: "in_progress",
        _meta: { terminal_output_delta: { data } },
      });
    };
    const onChunk = (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      appendOutput(job, text);
      /* The call's row is settled once it backgrounds; the job keeps the rest,
         and its newest lines are the progress the harness draws. */
      if (backgrounded) return noteProgress(rt.session, rt.ctx);
      if (answered) return;
      if (output.length < OUTPUT_LIMIT) {
        output += text;
        if (output.length > OUTPUT_LIMIT) {
          output = output.slice(0, OUTPUT_LIMIT);
          truncated = true;
        }
      } else truncated = true;
      pendingDelta += text;
      if (pendingDelta.length > OUTPUT_LIMIT) {
        // keep the tail — the newest bytes are the ones a live view is watching
        pendingDelta = pendingDelta.slice(-OUTPUT_LIMIT);
        if (!deltaTruncated) {
          deltaTruncated = true;
          pendingDelta = `[stream truncated]\n${pendingDelta}`;
        }
      }
      deltaTimer ??= setTimeout(flushDelta, DELTA_THROTTLE_MS);
    };
    child.stdout.on("data", onChunk);
    child.stderr.on("data", onChunk);

    let timedOut = false;
    const onAbort = () => killTree();
    abortSignal?.addEventListener("abort", onAbort, { once: true });

    /* A person moved the command to the background. The turn stops waiting for
       it and stops owning it: a cancel of the turn no longer kills it, the
       session's close does. What the model has been handed counts as read. */
    const toBackground = (): boolean => {
      if (answered || timedOut || abortSignal?.aborted) return false;
      answered = true;
      backgrounded = true;
      cleanup();
      moveToBackground(rt.session, rt.ctx, job);
      job.readTo = job.written;
      const said = output + (truncated ? "\n[output truncated]" : "");
      resolvePromise(
        `${said ? `${said}\n` : ""}[after ${elapsed(job)} the user moved this command to the background as job ${job.id}. ${rt.session.wakeOnNotice ? "Its result arrives as a <task-notification> when it exits, and you continue from there — do not poll or sleep for it; do other work, or end your turn if there is none." : "Its result arrives as a <task-notification> when it exits; if this turn has ended by then, you read it only when the next one starts — do not poll or sleep for it."} bash_output reads its new output, bash_kill stops it.]`,
      );
      return true;
    };

    const limitTimer = setTimeout(() => {
      timedOut = true;
      killTree();
    }, timeoutMs);
    limitTimer.unref();
    if (movable && child.pid) {
      rt.session.foregroundShells.set(toolCallId, toBackground);
      /* Said once the command is really running, so no button stands beside a
         call still waiting on its permission. */
      void rt.emit.transient({
        sessionUpdate: "tool_call_update",
        toolCallId,
        status: "in_progress",
        _meta: { daedalus: { canBackground: true } },
      });
    }

    child.on("error", (err) => {
      if (backgrounded) return finishJob(rt.session, rt.ctx, job, rt.emit, null, null, err.message);
      if (answered) return;
      answered = true; // a close that follows says nothing more
      cleanup();
      resolvePromise(`Failed to start command: ${err.message}`);
    });
    child.on("close", (code, signal) => {
      /* What the command left behind with `&` or nohup goes with it: only a
         person puts work in the background. */
      killTree();
      if (backgrounded) return finishJob(rt.session, rt.ctx, job, rt.emit, code, signal);
      if (answered) return;
      answered = true;
      cleanup();
      let result = output;
      if (truncated) result += "\n[output truncated]";
      if (timedOut) {
        result += `\n[command timed out after ${timeoutMs}ms and was killed. Re-run a longer job with a bigger timeout_ms (max ${MAX_TIMEOUT_MS}).]`;
      } else if (signal) result += `\n[killed by ${signal}]`;
      else if (code !== 0) result += `\n[exit code ${code}${output.trim() ? "" : " — the command printed nothing"}]`;
      resolvePromise(result || "[the command produced no output and exited 0]");
    });

    function cleanup() {
      clearTimeout(limitTimer);
      rt.session.foregroundShells.delete(toolCallId);
      if (deltaTimer) clearTimeout(deltaTimer);
      flushDelta();
      abortSignal?.removeEventListener("abort", onAbort);
    }
  });
}
