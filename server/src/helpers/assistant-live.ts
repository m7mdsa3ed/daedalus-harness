/*
 * The assistant spoken with: one socket from the app (`/assistant-live`), one to
 * a realtime model, and this between them (docs/plans/voice-assistant.md, "Live").
 *
 * It is the `assistant` helper's conversation, with its tools and its gate. What
 * differs is who runs the loop: the provider does, for as long as the socket is
 * open, so a turn here is what was said between two silences. Each is saved as the
 * same messages a typed turn leaves, and the app is told of it in the same UI
 * chunks, so one reader draws both. Sound is passed on and never kept.
 *
 *   app -> server   binary                       the microphone, 16-bit mono PCM at `ready.inputRate`
 *                   start {sessionId?, data}     first, and once
 *                   text {text}                  something typed instead of said
 *                   stop                         the person pressed to cut an answer off
 *                   heard {itemId, ms}           how much of an answer was played before it was cut off
 *                   approve {toolCallId, approve}
 *                   tool-result {toolCallId, result | error}
 *   server -> app   binary                       the voice, 16-bit mono PCM at `ready.outputRate`
 *                   ready {sessionId, ...}       it listens from here on
 *                   audio {itemId}               the binary after it belongs to this answer
 *                   interrupted                  drop what has not been played
 *                   said {id, text, before}      the person's words so far, whole each time, and the answer
 *                                                they go in front of, which may have begun already
 *                   chunk {chunk}                a UI message chunk of the answer
 *                   turn-end
 *                   error {message, quiet?}      the close follows; quiet when it ended because nobody spoke
 */
import { generateId } from "ai";
import { WebSocket, type RawData } from "ws";
import { z } from "zod";
import { runHelperTool, type HelperTool, type UIMessage } from "../ai.js";
import { liveConfig, liveEndpoint, OUTPUT_RATE, type LiveEndpoint, type RealtimeClientEvent, type RealtimeServerEvent } from "../realtime.js";
import { readLiveVoice, sideTarget } from "../side-models.js";
import { assistantTools, system } from "./assistant.js";
import { requireSession, runFor } from "./runs.js";
import { appendHelperMessage, createHelperSession, loadHelperMessages } from "./store.js";
import { APPROVAL_WAIT_MS, CLIENT_WAIT_MS, NO_CLIENT, Waits } from "./waits.js";

const HELPER = "assistant";
const SCOPE = "app";
/** An open session is billed by the minute, so one nobody speaks in ends. */
const SILENCE_MS = 3 * 60_000;
const START_WAIT_MS = 10_000;
const OPEN_WAIT_MS = 15_000;
/** What was said is written down after it was answered, on OpenAI's side. */
const WORDS_WAIT_MS = 3_000;
/** A resumed socket that ends sooner than this is refused, not timed out. */
const RESUME_AFTER_MS = 5_000;
/** How much of the conversation before this one the model is told. */
const PAST_MESSAGES = 12;
const PAST_CHARS = 6_000;
const MAX_RESULT_CHARS = 64_000;

const FromApp = z.discriminatedUnion("type", [
  z.object({ type: z.literal("start"), sessionId: z.string().nullish(), data: z.record(z.string(), z.unknown()).default({}) }),
  z.object({ type: z.literal("text"), text: z.string().trim().min(1).max(64_000) }),
  z.object({ type: z.literal("stop") }),
  z.object({ type: z.literal("heard"), itemId: z.string(), ms: z.number().min(0) }),
  z.object({ type: z.literal("approve"), toolCallId: z.string().min(1), approve: z.boolean() }),
  z.object({ type: z.literal("tool-result"), toolCallId: z.string().min(1), result: z.unknown(), error: z.string().max(4_000).optional() }),
]);
type FromApp = z.infer<typeof FromApp>;

const SPOKEN = `

You are being spoken with, out loud:
- Say one or two short sentences, the way a person talks. Never read out ids, paths, code, tables or markdown: say what they mean.
- When something takes more than a moment, say so in a few words first ("Let me look"), then do it. Never invent progress or a result.
- An operation that needs approval is approved by a press on the screen and by nothing else. Tell the person it is waiting there; a spoken yes does not approve it.
- What they look at may have changed since you began: page_run app_state says what is on screen now.
- A message that is cut off or makes no sense was probably misheard. Ask, briefly.`;

type Part = Record<string, unknown>;

/** What was said between two silences. */
interface Turn {
  id: string;
  /** The person's words by the provider's item, which it may still be correcting. */
  said: Map<string, string>;
  /** Speech whose words have not come yet. */
  unheard: Set<string>;
  parts: Part[];
  /** The text part being spoken now. */
  speaking: { id: string; part: Part & { text: string } } | null;
  running: Set<Promise<void>>;
  begun: boolean;
  over: boolean;
}

const newTurn = (): Turn => ({ id: generateId(), said: new Map(), unheard: new Set(), parts: [], speaking: null, running: new Set(), begun: false, over: false });

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** The words of a message, for a model that is told of it and does not replay it. */
function wordsOf(message: UIMessage): string {
  return message.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join(" ").trim();
}

function past(messages: UIMessage[]): string {
  const lines = messages.slice(-PAST_MESSAGES).flatMap((m) => {
    const words = wordsOf(m);
    return words ? [`${m.role === "user" ? "Person" : "You"}: ${words}`] : [];
  });
  return lines.length ? `\n\nEarlier in this conversation (context, already dealt with):\n${lines.join("\n").slice(-PAST_CHARS)}` : "";
}

class LiveSession {
  private readonly app: WebSocket;
  private readonly abort = new AbortController();
  private readonly waits = new Waits(this.abort.signal);
  private readonly tools: Record<string, HelperTool> = assistantTools();
  private endpoint!: LiveEndpoint;
  private instructions = "";
  private voice = "";
  private sessionId = "";
  private provider: WebSocket | null = null;
  private openedAt = 0;
  private ready = false;
  /** Google's name for this session, to go on with it on another socket. */
  private handle: string | undefined;
  private turn = newTurn();
  private readonly turns = new Map<string, Turn>();
  private readonly heardIn = new Map<string, Turn>();
  private saving: Promise<void> = Promise.resolve();
  /** The answer being sent, and how much of it: a cut is never past its end. */
  private playing: { itemId: string; bytes: number } | null = null;
  /** OpenAI answers a tool's result only when it is asked to, and one at a time. */
  private answering = false;
  private owed = false;
  private silence: NodeJS.Timeout | undefined;

  constructor(app: WebSocket) {
    this.app = app;
  }

  async start(start: Extract<FromApp, { type: "start" }>): Promise<void> {
    const target = await sideTarget("assistantLive", {});
    this.endpoint = liveEndpoint(target.profile, target.model);
    this.voice = await readLiveVoice(this.endpoint.wire);
    const session = start.sessionId
      ? await requireSession(start.sessionId)
      : await createHelperSession({ helper: HELPER, scope: SCOPE, profileId: target.profile.id, model: target.model });
    if (session.helper !== HELPER) throw new Error("that conversation is not the assistant's");
    if (runFor(session.id)) throw new Error("the assistant is still working on the last request");
    this.sessionId = session.id;
    this.instructions = system({ scope: session.scope, data: start.data }) + SPOKEN + past(await loadHelperMessages(session.id));
    if (this.abort.signal.aborted) return;
    await this.open();
  }

  /* ── The provider's socket ── */

  private async open(): Promise<void> {
    const { url, headers, model, inputRate } = this.endpoint;
    const socket = new WebSocket(url, { headers, perMessageDeflate: false, handshakeTimeout: OPEN_WAIT_MS });
    const before = this.provider;
    this.provider = socket;
    this.ready = false;
    this.openedAt = Date.now();
    before?.close();
    const late = setTimeout(() => {
      if (this.provider === socket && !this.ready) this.fail("the voice model did not answer");
    }, OPEN_WAIT_MS);
    socket.on("open", () => {
      const config = liveConfig(this.endpoint, {
        instructions: this.instructions,
        voice: this.voice,
        tools: Object.entries(this.tools).map(([name, t]) => ({ type: "function", name, description: t.description, parameters: t.inputSchema })),
        handle: this.handle,
      });
      this.send({ type: "session-update", config });
    });
    socket.on("message", (data) => {
      if (this.provider !== socket) return;
      let raw: unknown;
      try {
        raw = JSON.parse(String(data));
      } catch {
        return;
      }
      for (const event of [model.parseServerEvent(raw)].flat()) {
        /* Google says its setup is done; OpenAI greets first and then confirms. */
        const set = this.endpoint.wire === "gemini-live" ? "session-created" : "session-updated";
        if (event.type === set && !this.ready) {
          clearTimeout(late);
          this.ready = true;
          this.tell({ type: "ready", sessionId: this.sessionId, model: model.modelId, inputRate, outputRate: OUTPUT_RATE });
          this.stir();
        } else {
          this.take(event);
        }
      }
    });
    /* `ws` says an error and then a close: the close is where it is dealt with. */
    let trouble = "";
    socket.on("error", (error) => (trouble = error.message));
    socket.on("close", (code, reason) => {
      clearTimeout(late);
      if (this.provider !== socket || this.abort.signal.aborted) return;
      if (this.ready && this.handle && Date.now() - this.openedAt > RESUME_AFTER_MS) return void this.open();
      this.fail(String(reason) || trouble || `the voice model ended the session (${code})`);
    });
  }

  private send(event: RealtimeClientEvent): void {
    const write = (value: unknown) => {
      if (value != null && this.provider?.readyState === WebSocket.OPEN) this.provider.send(JSON.stringify(value));
    };
    const value = this.endpoint.model.serializeClientEvent(event);
    if (value instanceof Promise) void value.then(write);
    else write(value);
  }

  private take(event: RealtimeServerEvent): void {
    switch (event.type) {
      case "speech-started":
        this.stir();
        this.cut();
        if (event.itemId) {
          this.turn.unheard.add(event.itemId);
          this.heardIn.set(event.itemId, this.turn);
        }
        return;
      case "input-transcription-completed": {
        this.stir();
        const turn = this.heardIn.get(event.itemId) ?? this.turn;
        this.heardIn.set(event.itemId, turn);
        turn.unheard.delete(event.itemId);
        turn.said.set(event.itemId, event.transcript);
        this.tell({ type: "said", id: event.itemId, text: event.transcript.trim(), before: turn.id });
        return;
      }
      case "response-created":
        this.answering = true;
        this.turnOf(event.responseId);
        return;
      case "audio-delta": {
        const turn = this.turnOf(event.responseId);
        if (turn.over) return;
        this.begin(turn);
        const sound = Buffer.from(event.delta, "base64");
        if (this.playing?.itemId !== event.itemId) {
          this.playing = { itemId: event.itemId, bytes: 0 };
          this.tell({ type: "audio", itemId: event.itemId });
        }
        this.playing.bytes += sound.length;
        this.stir();
        if (this.app.readyState === WebSocket.OPEN) this.app.send(sound, { binary: true });
        return;
      }
      case "audio-transcript-delta": {
        const turn = this.turnOf(event.responseId);
        if (turn.over) return;
        this.begin(turn);
        if (!turn.speaking) {
          const part = { type: "text", text: "" };
          turn.speaking = { id: generateId(), part };
          turn.parts.push(part);
          this.chunk({ type: "text-start", id: turn.speaking.id });
        }
        turn.speaking.part.text += event.delta;
        this.chunk({ type: "text-delta", id: turn.speaking.id, delta: event.delta });
        return;
      }
      case "function-call-arguments-done":
        this.stir();
        this.call(this.turnOf(event.responseId), event.callId, event.name, event.arguments);
        return;
      case "response-done": {
        this.answering = false;
        this.answer();
        const turn = this.turnOf(event.responseId);
        if (!turn.running.size && !this.owed && !this.answering) this.end(turn);
        return;
      }
      case "custom": {
        const raw = event.raw as { sessionResumptionUpdate?: { newHandle?: string; resumable?: boolean } };
        if (raw.sessionResumptionUpdate?.resumable && raw.sessionResumptionUpdate.newHandle) this.handle = raw.sessionResumptionUpdate.newHandle;
        if (event.rawType === "goAway" && this.handle) void this.open();
        return;
      }
      case "error":
        /* Speech that began as a tool answered: it is being replied to already. */
        if (event.code === "conversation_already_has_active_response") return;
        /* Before it is ready this is why it will not be. After, the session goes on. */
        if (this.ready) console.warn(`[assistant-live] ${event.message}`);
        else this.fail(event.message);
        return;
    }
  }

  /* ── Turns ── */

  private turnOf(responseId: string): Turn {
    let turn = this.turns.get(responseId);
    if (!turn) this.turns.set(responseId, (turn = this.turn));
    return turn;
  }

  private begin(turn: Turn): void {
    if (turn.begun) return;
    turn.begun = true;
    this.chunk({ type: "start", messageId: turn.id });
  }

  /** The person spoke over an answer: what is left of it is not said. An answer is
      made faster than it is said, so one that is over here may still be playing. */
  private cut(): void {
    if (this.playing || this.turn.begun) this.tell({ type: "interrupted" });
    if (this.turn.begun) this.end(this.turn);
  }

  private end(turn: Turn): void {
    if (turn.over) return;
    this.settleSpeech(turn);
    turn.over = true;
    if (turn === this.turn) this.turn = newTurn();
    this.tell({ type: "turn-end" });
    this.saving = this.saving
      .then(() => this.save(turn))
      .catch((error: unknown) => console.error("[assistant-live] could not save what was said", error));
  }

  private settleSpeech(turn: Turn): void {
    if (turn.speaking) this.chunk({ type: "text-end", id: turn.speaking.id });
    turn.speaking = null;
  }

  private async save(turn: Turn): Promise<void> {
    const until = Date.now() + WORDS_WAIT_MS;
    while (turn.unheard.size && Date.now() < until && !this.abort.signal.aborted) await sleep(50);
    await Promise.all(turn.running);
    const said = [...turn.said.values()].map((words) => words.trim()).filter(Boolean).join(" ");
    const write = (id: string, role: "user" | "assistant", parts: Part[]) =>
      appendHelperMessage(this.sessionId, { id, role, parts, metadata: { spoken: true } } as unknown as UIMessage);
    if (said) await write(generateId(), "user", [{ type: "text", text: said }]);
    if (turn.parts.length) await write(turn.id, "assistant", turn.parts);
  }

  /* ── Tools ── */

  private call(turn: Turn, toolCallId: string, name: string, args: string): void {
    let input: unknown = {};
    try {
      input = JSON.parse(args || "{}");
    } catch {
      /* The tool's own answer to {} says what it needed. */
    }
    this.settleSpeech(turn);
    this.begin(turn);
    const part: Part = { type: `tool-${name}`, toolCallId, state: "input-available", input };
    turn.parts.push(part);
    this.chunk({ type: "tool-input-available", toolCallId, toolName: name, input });
    const work = this.run(toolCallId, name, input).then((answer) => {
      turn.running.delete(work);
      if (answer.ok) {
        Object.assign(part, { state: "output-available", output: answer.output });
        this.chunk({ type: "tool-output-available", toolCallId, output: answer.output });
      } else {
        Object.assign(part, { state: "output-error", errorText: answer.error });
        this.chunk({ type: "tool-output-error", toolCallId, errorText: answer.error });
      }
      this.stir();
      const output = JSON.stringify(answer.ok ? (answer.output ?? null) : { error: answer.error });
      this.send({ type: "conversation-item-create", item: { type: "function-call-output", callId: toolCallId, name, output } });
      this.owed = this.endpoint.wire === "openai-realtime";
      if (!turn.running.size) this.answer();
    });
    turn.running.add(work);
  }

  private async run(toolCallId: string, name: string, input: unknown): Promise<{ ok: true; output: unknown } | { ok: false; error: string }> {
    const tool = this.tools[name];
    if (!tool) return { ok: false, error: `there is no tool "${name}"` };
    try {
      const output = await runHelperTool(name, tool, input, {
        toolCallId,
        abortSignal: this.abort.signal,
        approve: ({ title }) => {
          const say = (state: string) => this.chunk({ type: "data-approval", id: toolCallId, data: { toolCallId, toolName: name, input, title, state }, transient: true });
          say("pending");
          return this.waits.park(`approve:${toolCallId}`, APPROVAL_WAIT_MS, false, (yes) => say(yes ? "approved" : "denied"));
        },
        callClient: ({ request }) => {
          const say = (state: string) => this.chunk({ type: "data-client-call", id: toolCallId, data: { toolCallId, toolName: name, request, state }, transient: true });
          say("pending");
          return this.waits.park(`client:${toolCallId}`, CLIENT_WAIT_MS, NO_CLIENT, () => say("done"));
        },
      });
      return { ok: true, output };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  /** Ask for the answer a tool's result is owed, once nothing else is being said. */
  private answer(): void {
    if (!this.owed || this.answering || this.turn.running.size) return;
    this.owed = false;
    this.answering = true;
    this.send({ type: "response-create" });
  }

  /* ── The app's socket ── */

  hear(sound: Buffer): void {
    if (this.ready) this.send({ type: "input-audio-append", audio: sound.toString("base64") });
  }

  told(message: FromApp): void {
    switch (message.type) {
      case "text":
        if (!this.ready) return;
        this.stir();
        this.cut();
        this.turn.said.set(generateId(), message.text);
        this.send({ type: "conversation-item-create", item: { type: "text-message", role: "user", text: message.text } });
        this.owed = true;
        /* One answer at a time: this one is asked for once the other has ended. */
        if (this.answering) this.send({ type: "response-cancel" });
        else this.answer();
        return;
      case "stop":
        this.stir();
        this.cut();
        if (this.answering) this.send({ type: "response-cancel" });
        return;
      case "heard": {
        if (this.playing?.itemId !== message.itemId) return;
        const sent = this.playing.bytes / 2 / (OUTPUT_RATE / 1000);
        this.send({ type: "conversation-item-truncate", itemId: message.itemId, contentIndex: 0, audioEndMs: Math.floor(Math.min(message.ms, sent)) });
        this.playing = null;
        return;
      }
      case "approve":
        this.stir();
        this.waits.release(`approve:${message.toolCallId}`, message.approve);
        return;
      case "tool-result":
        this.waits.release(`client:${message.toolCallId}`, message.error === undefined ? { ok: true, result: message.result } : { ok: false, error: message.error });
        return;
    }
  }

  private tell(message: Record<string, unknown>): void {
    if (this.app.readyState === WebSocket.OPEN) this.app.send(JSON.stringify(message));
  }

  private chunk(chunk: Record<string, unknown>): void {
    this.tell({ type: "chunk", chunk });
  }

  /** Something was said or done, so it is not silent. */
  private stir(): void {
    clearTimeout(this.silence);
    this.silence = setTimeout(() => this.fail("Nobody spoke for a while, so it stopped listening.", true), SILENCE_MS);
    this.silence.unref();
  }

  fail(message: string, quiet = false): void {
    this.tell({ type: "error", message, ...(quiet ? { quiet } : {}) });
    this.app.close(1000);
    this.close();
  }

  close(): void {
    if (this.abort.signal.aborted) return;
    clearTimeout(this.silence);
    this.abort.abort();
    this.end(this.turn);
    this.provider?.close();
  }
}

const bytesOf = (data: RawData): Buffer => (Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data));

/** Take a socket the app opened to talk. It says `start` first. */
export function attachAssistantLive(app: WebSocket): void {
  const session = new LiveSession(app);
  let started = false;
  const late = setTimeout(() => session.fail("nothing was asked for"), START_WAIT_MS);
  app.on("message", (data, binary) => {
    if (binary) return session.hear(bytesOf(data));
    const text = bytesOf(data).toString("utf8");
    if (text.length > MAX_RESULT_CHARS) return session.fail("that message is too large");
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
    const parsed = FromApp.safeParse(body);
    if (!parsed.success) return session.fail("that message was not understood");
    if (parsed.data.type !== "start") return session.told(parsed.data);
    if (started) return;
    started = true;
    clearTimeout(late);
    session.start(parsed.data).catch((error: unknown) => session.fail(error instanceof Error ? error.message : String(error)));
  });
  app.on("close", () => {
    clearTimeout(late);
    session.close();
  });
  app.on("error", () => app.terminate());
}
