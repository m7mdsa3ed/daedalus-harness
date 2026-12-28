import type { SessionUpdate } from "./protocol.js";

/** How long a command runs before anybody is asked whether it has to be waited
    for, until Settings says otherwise (`readLongCommands`). */
export const LONG_COMMAND_MS = 60_000;
/** What Settings may say: no longer than the longest a command may run
    (`MAX_TIMEOUT_MS`, `agent/src/tools/bash.ts`). */
export const LONG_COMMAND_RANGE_MS = { min: 10_000, max: 600_000 } as const;

/** A command the turn is still waiting on. */
export interface LongCommand {
  toolCallId: string;
  command: string;
  description?: string;
  /** How long it had run when it was told about. */
  ranMs: number;
}

const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

/**
 * The clock on the commands a person could move to the background. It starts on
 * the agent's own mark (`_meta.daedalus.canBackground`, `agent/src/background.ts`),
 * which is said once the command really runs, so time spent waiting for a
 * permission does not count and a runtime that cannot move a command is never
 * asked about. How long is read as each command starts, so a changed setting
 * holds from the next one. Each command is told about once.
 */
export class CommandWatch {
  private readonly inputs = new Map<string, Pick<LongCommand, "command" | "description">>();
  /** The marked commands still running. The timer is missing while its length is read. */
  private readonly waiting = new Map<string, { timer?: NodeJS.Timeout }>();

  constructor(
    private readonly onLong: (command: LongCommand, running: () => boolean) => void,
    private readonly after: () => Promise<number>,
  ) {}

  onUpdate(update: SessionUpdate): void {
    if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") return;
    const id = update.toolCallId;
    if (update.status === "completed" || update.status === "failed") {
      clearTimeout(this.waiting.get(id)?.timer);
      this.waiting.delete(id);
      this.inputs.delete(id);
      return;
    }
    const input = update.rawInput as { command?: unknown; description?: unknown } | null | undefined;
    const command = text(input?.command);
    if (command) {
      const description = text(input?.description);
      this.inputs.set(id, { command, ...(description ? { description } : {}) });
    }
    const ours = (update._meta as { daedalus?: { canBackground?: unknown } } | null | undefined)?.daedalus;
    if (ours?.canBackground !== true || this.waiting.has(id)) return;
    const entry: { timer?: NodeJS.Timeout } = {};
    this.waiting.set(id, entry);
    const running = () => this.waiting.get(id) === entry;
    this.after()
      .then((ranMs) => {
        if (!running()) return;
        entry.timer = setTimeout(() => {
          const known = this.inputs.get(id);
          if (known) this.onLong({ toolCallId: id, ...known, ranMs }, running);
        }, ranMs);
        entry.timer.unref();
      })
      .catch((error) => console.error("[long command] no clock:", error));
  }

  /** The turn is over or the process is gone: nothing is being waited for. */
  clear(): void {
    for (const { timer } of this.waiting.values()) clearTimeout(timer);
    this.waiting.clear();
    this.inputs.clear();
  }
}
