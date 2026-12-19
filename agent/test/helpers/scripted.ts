import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as acp from "../../src/acp.js";
import type { LanguageModelV4StreamPart, LanguageModelV4Usage } from "@ai-sdk/provider";
import { MockLanguageModelV4, convertArrayToReadableStream } from "ai/test";
import type { AgentEnv } from "../../src/env.js";
import type { ModelFactory } from "../../src/provider.js";
import {
  PAUSED_NOTIFICATION,
  RETRY_NOTIFICATION,
  type PausedNotification,
  type RetryNotification,
} from "../../src/hold.js";
import { BACKGROUND_NOTIFICATION, type BackgroundNotification } from "../../src/background.js";
import { connectLocal } from "../../src/local.js";
import type { UpdateParams } from "../../src/types.js";

export function testEnv(overrides: Partial<AgentEnv> = {}): AgentEnv {
  return {
    apiKey: "test-key",
    baseUrl: null,
    protocol: "openai",
    model: "test-model",
    smallModel: "test-small",
    effort: null,
    contextWindow: null,
    maxOutputTokens: null,
    modelWindows: {},
    modelModalities: {},
    modelRoles: [],
    models: [],
    personaFile: null,
    /* Off by default in tests: the scan walks to the filesystem root and reads
       the *real* ~/.claude/CLAUDE.md, so leaving it on would make every prompt
       assertion depend on the machine. instructions.test.ts turns it on
       against a home and a tree it controls. */
    projectInstructions: false,
    promptCacheKey: true,
    /* Off by default: a held turn is a turn that has not answered yet, so a
       test that did not ask for one would hang rather than fail. The hold
       tests turn it on. */
    holdOnError: false,
    /* Off: a scripted model hands its scripts out in order, and a title call
       would take the next turn's. title.test.ts turns it on. */
    autoTitle: false,
    /* Off, as it is by default: repl.test.ts turns it on. */
    codeMode: false,
    /* `local`: a test process is standalone, so the in-process `task` loop is
       what the agent has — which is what the subagent tests exercise. */
    subagents: "local",
    goalMaxIterations: 25,
    /* The runtime's own defaults; tools.test.ts shortens the wait. */
    backgroundShell: true,
    backgroundWake: true,
    backgroundAfterMs: 10_000,
    backgroundMinMs: 1_000,
    backgroundMaxMs: 600_000,
    modelPromptsFile: null,
    home: mkdtempSync(join(tmpdir(), "daedalus-agent-test-")),
    ...overrides,
  };
}

export function usage(input: number, output: number): LanguageModelV4Usage {
  return {
    inputTokens: { total: input, noCache: input, cacheRead: undefined, cacheWrite: undefined },
    outputTokens: { total: output, text: output, reasoning: undefined },
  } as LanguageModelV4Usage;
}

export function textScript(text: string, opts: { input?: number; output?: number } = {}): LanguageModelV4StreamPart[] {
  return [
    { type: "stream-start", warnings: [] },
    { type: "text-start", id: "t1" },
    ...text.split(/(?<= )/).map((delta): LanguageModelV4StreamPart => ({ type: "text-delta", id: "t1", delta })),
    { type: "text-end", id: "t1" },
    {
      type: "finish",
      finishReason: { unified: "stop", raw: "stop" } as never,
      usage: usage(opts.input ?? 10, opts.output ?? 5),
    },
  ];
}

export function toolCallScript(
  toolName: string,
  input: Record<string, unknown>,
  opts: { id?: string; input?: number; output?: number } = {},
): LanguageModelV4StreamPart[] {
  const id = opts.id ?? "call-1";
  return [
    { type: "stream-start", warnings: [] },
    { type: "tool-input-start", id, toolName },
    { type: "tool-input-end", id },
    { type: "tool-call", toolCallId: id, toolName, input: JSON.stringify(input) },
    {
      type: "finish",
      finishReason: { unified: "tool-calls", raw: "tool_calls" } as never,
      usage: usage(opts.input ?? 20, opts.output ?? 8),
    },
  ];
}

/** A ModelFactory that answers each doStream call with the next script in the queue. */
export function scriptedModel(scripts: LanguageModelV4StreamPart[][]): ModelFactory {
  const queue = [...scripts];
  return () =>
    new MockLanguageModelV4({
      doStream: async () => {
        const script = queue.shift();
        if (!script) throw new Error("scripted model ran out of scripts");
        return { stream: convertArrayToReadableStream(script) };
      },
    });
}

/**
 * A ModelFactory with a queue *per model id* — the factory's second argument,
 * which `scriptedModel` ignores.
 *
 * It is what lets a test say "this model fails, that one succeeds", which is
 * the whole of a held turn: the hold is only interesting because the model can
 * change while the turn waits, and a factory that answers the same script
 * whatever it is asked for cannot express that.
 */
export function scriptedModelsById(
  scripts: Record<string, LanguageModelV4StreamPart[][]>,
): ModelFactory {
  const queues = new Map(Object.entries(scripts).map(([id, list]) => [id, [...list]]));
  return (_env, modelId) =>
    new MockLanguageModelV4({
      doStream: async () => {
        const queue = queues.get(modelId);
        if (!queue) throw new Error(`scripted model has no scripts for ${modelId}`);
        const script = queue.shift();
        if (!script) throw new Error(`scripted model ran out of scripts for ${modelId}`);
        return { stream: convertArrayToReadableStream(script) };
      },
    });
}

export interface Harness {
  updates: UpdateParams[];
  /** `_daedalus/session/paused` — the hold the runtime took on its own, which
      is the only way a test can see a failed turn waiting rather than ending. */
  holds: PausedNotification[];
  /** `_daedalus/session/retry` — a failed attempt the runtime is retrying on
      its own, `attempt: null` being the take-back. */
  retries: RetryNotification[];
  /** `_daedalus/session/background_shell` — the backgrounded shell jobs still
      running, as a count and as the jobs with their newest output. */
  background: BackgroundNotification[];
  permissionRequests: acp.RequestPermissionRequest[];
  elicitations: acp.CreateElicitationRequest[];
  answerPermission: (optionId: string) => void;
  /** Answers for the next requests, in order, before `answerPermission`'s
      standing one applies again — for a call that asks twice (a command, then
      whether it may keep running). */
  queuePermission: (...optionIds: string[]) => void;
  answerElicitation: (response: acp.CreateElicitationResponse) => void;
  updatesOf: (kind: string) => UpdateParams[];
}

export interface ClientOptions {
  capabilities?: Record<string, unknown>;
}

export const FULL_CAPS = {
  fs: { readTextFile: false, writeTextFile: false },
  session: { compaction: {}, configOptions: { boolean: {} } },
  plan: {},
  elicitation: { form: {}, url: {} },
  subagents: {},
  _meta: { "subagent-transcript": true },
};

/* An in-process ACP client shaped like the harness: full capabilities, a
   recording session/update handler (registered with an identity parser, since
   the SDK's built-in one rejects the RFD subagent kinds the real harness
   re-addresses before validation), and scriptable permission/elicitation
   answers. */
export function makeClient(options: ClientOptions = {}): { app: acp.ClientApp; harness: Harness } {
  const harness: Harness = {
    updates: [],
    holds: [],
    retries: [],
    background: [],
    permissionRequests: [],
    elicitations: [],
    answerPermission: () => {},
  queuePermission: () => {},
    answerElicitation: () => {},
    updatesOf: (kind) => harness.updates.filter((u) => (u.update as { sessionUpdate: string }).sessionUpdate === kind),
  };
  let nextPermission = "allow";
  const queuedPermissions: string[] = [];
  let nextElicitation: acp.CreateElicitationResponse = { action: "decline" };
  harness.answerPermission = (optionId) => {
    nextPermission = optionId;
  };
  harness.queuePermission = (...optionIds) => {
    queuedPermissions.push(...optionIds);
  };
  harness.answerElicitation = (response) => {
    nextElicitation = response;
  };

  const app = acp
    .client({ name: "test-client" })
    .onNotification(
      "session/update",
      (params: unknown) => params as UpdateParams,
      ({ params }) => {
        harness.updates.push(params);
      },
    )
    /* The harness's own `_daedalus/*` updates arrive re-addressed (see
       connectPair), exactly as the harness's own bridge receives them. */
    .onNotification(
      "_daedalus/subagent_update",
      (params: unknown) => params as UpdateParams,
      ({ params }) => {
        harness.updates.push(params);
      },
    )
    .onNotification(
      PAUSED_NOTIFICATION,
      (params: unknown) => params as PausedNotification,
      ({ params }) => {
        harness.holds.push(params);
      },
    )
    .onNotification(
      RETRY_NOTIFICATION,
      (params: unknown) => params as RetryNotification,
      ({ params }) => {
        harness.retries.push(params);
      },
    )
    .onNotification(
      BACKGROUND_NOTIFICATION,
      (params: unknown) => params as BackgroundNotification,
      ({ params }) => {
        harness.background.push(params);
      },
    )
    .onRequest("session/request_permission", ({ params }) => {
      harness.permissionRequests.push(params);
      const optionId = queuedPermissions.shift() ?? nextPermission;
      return { outcome: { outcome: "selected", optionId } } as acp.RequestPermissionResponse;
    })
    .onRequest("elicitation/create", ({ params }) => {
      harness.elicitations.push(params);
      return nextElicitation;
    });
  void options;
  return { app, harness };
}

/* Connects agent and client in-process with the same re-addressing the
   server's `agentStream` does — the seam lives in `src/local.ts`, which the
   CLI runs on too. */
export async function connectPair(
  agent: acp.AgentApp,
  client: acp.ClientApp,
  op: (ctx: acp.ClientContext) => Promise<void>,
): Promise<void> {
  const pair = connectLocal(agent, client);
  try {
    await op(pair.agent);
  } finally {
    pair.close();
  }
}

export async function initialize(
  ctx: acp.ClientContext,
  capabilities: Record<string, unknown> = FULL_CAPS,
): Promise<acp.InitializeResponse> {
  return ctx.request("initialize", {
    protocolVersion: acp.PROTOCOL_VERSION,
    clientCapabilities: capabilities as acp.ClientCapabilities,
  });
}

export function promptOf(text: string): acp.PromptRequest["prompt"] {
  return [{ type: "text", text }];
}
