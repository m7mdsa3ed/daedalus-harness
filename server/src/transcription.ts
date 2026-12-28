import { spawn } from "node:child_process";
import { createGoogle } from "@ai-sdk/google";
import { createOpenAI } from "@ai-sdk/openai";
import { APICallError, NoTranscriptGeneratedError, transcribe } from "ai";
import type { ModelDef, ModelWire } from "./db/index.js";
import { versionedRoot } from "./decide.js";
import { HttpError } from "./http-error.js";
import { LOCAL_SPEECH_PROFILE_ID, localSpeech } from "./local-speech.js";
import type { Profile } from "./profiles.js";

/* ── Transcription ──
 *
 * The transcription lane's *call* (`docs/plans/dictation-providers.md`): a
 * `kind: "transcription"` model on a profile, sent a recording and answering
 * with its text. The composer's voice note uses it when the install has one;
 * without one the note stays the browser's own recogniser.
 *
 * This file is the call and nothing else, the way `fim.ts` is: the wire, the
 * audio it is sent, and the refusals that say a row cannot be called. Which
 * profile and model answer is `side-models.ts` (`sideTarget("transcription")`),
 * so a provider is a profile like every other — its key, base URL and headers
 * are the profile's, and a transcription-only profile ("Cohere Nano, local")
 * is the same case as a decision-only one: no chat model, never a thread's.
 *
 * Most providers speak one wire — OpenAI's multipart
 * `{base}/audio/transcriptions` answering `{ text }` (OpenAI, Groq, Cohere's
 * API, Cohere Transcribe 2 under vLLM). Google does not serve its transcription
 * models there, so `gemini-interactions` is its native
 * `/v1beta/interactions`. The AI SDK's `transcribe()` reads both.
 */

/** The wires this lane speaks. A vendor with another request shape is another
 *  wire value, never a guess made here from the base URL. */
export const TRANSCRIPTION_WIRES = ["openai-transcriptions", "gemini-interactions"] as const satisfies readonly ModelWire[];
type TranscriptionWire = (typeof TRANSCRIPTION_WIRES)[number];
const isTranscriptionWire = (wire: ModelWire | undefined): wire is TranscriptionWire =>
  (TRANSCRIPTION_WIRES as readonly (ModelWire | undefined)[]).includes(wire);

/** Cohere's hosted limit, the tightest any known provider sets. A recording
    past it is refused here rather than spent on an upload the far end rejects. */
export const MAX_TRANSCRIBE_BYTES = 25 * 1024 * 1024;

/** The profile's own host, read as the provider's: OpenAI itself takes webm,
    and that is the only host this side knows does. */
const isOpenAiHost = (baseUrl: string): boolean => {
  try {
    return new URL(baseUrl).hostname === "api.openai.com";
  } catch {
    return false;
  }
};

/* ── Audio ──
   Chrome's MediaRecorder writes `audio/webm;codecs=opus`. Cohere's API lists
   flac/mp3/mpeg/mpga/ogg/wav, and whether a given OpenAI-shaped server decodes
   webm is not knowable from here. So on that wire, for anything but OpenAI's
   own host, a webm recording is remuxed to ogg — the same opus packets in another container
   (`-c:a copy`), no re-encode, no quality lost. Where ffmpeg is not installed
   the original goes as it is and the provider's refusal, if any, is the error
   the person sees: nothing is dropped silently. Gemini reads webm as it is
   (measured 2026-12-27), so its wire sends the original. */

const EBML_MAGIC = [0x1a, 0x45, 0xdf, 0xa3];
export const isWebm = (bytes: Uint8Array): boolean => EBML_MAGIC.every((b, i) => bytes[i] === b);

/** Exported for the test seam. `undefined` means ffmpeg is not installed. */
export function remuxWebmToOgg(
  bytes: Uint8Array,
  ffmpeg = process.env.DAEDALUS_FFMPEG || "ffmpeg",
): Promise<Uint8Array | undefined> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      ffmpeg,
      ["-hide_banner", "-loglevel", "error", "-i", "pipe:0", "-vn", "-c:a", "copy", "-f", "ogg", "pipe:1"],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    const out: Buffer[] = [];
    let err = "";
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => (err += chunk.toString()));
    child.on("error", (e: NodeJS.ErrnoException) => (e.code === "ENOENT" ? resolve(undefined) : reject(e)));
    child.on("close", (code) => {
      if (code === 0 && out.length) resolve(new Uint8Array(Buffer.concat(out)));
      else reject(new HttpError(`could not convert the recording to ogg: ${err.trim() || `ffmpeg exited ${code}`}`, 422));
    });
    // A child that dies early closes stdin under us; its exit code is the error.
    child.stdin.on("error", () => {});
    child.stdin.end(Buffer.from(bytes));
  });
}

export interface TranscribeCall {
  /** The transcription model's id on this profile. */
  model: string;
  audio: Uint8Array;
  /** ISO-639-1 hint. Absent lets the model detect. */
  language?: string;
  signal?: AbortSignal;
}

export interface TranscribeResult {
  /** Empty is a legitimate answer: silence is not a failure. */
  text: string;
  language: string | null;
  durationInSeconds: number | null;
  model: string;
}

/**
 * One recording, or an `HttpError` that says which half failed — the status
 * split `fim.ts` makes: 400 for a request this lane cannot make (a chat model,
 * no wire, nothing recorded), 409 for "this profile cannot answer", 413 for a
 * recording too big to send, 502 for what the provider did, in its own words.
 *
 * No retry (`maxRetries: 0`): the client owns Retry because it owns the
 * recording, and a hidden second attempt is a doubled wait on a 429.
 */
export async function transcribeAudio(profile: Profile, call: TranscribeCall): Promise<TranscribeResult> {
  const local = profile.id === LOCAL_SPEECH_PROFILE_ID;
  const baseUrl = (profile.baseUrl ?? "").trim();
  if (!baseUrl && !local) throw new HttpError("this profile has no endpoint to transcribe against", 409);

  const entry: ModelDef | undefined = profile.models.find((model) => model.id === call.model);
  if (!entry) throw new HttpError(`this profile has no model "${call.model}"`, 409);
  if ((entry.kind ?? "chat") !== "transcription") {
    throw new HttpError(`"${call.model}" is a ${entry.kind ?? "chat"} model — this lane needs kind: "transcription"`, 400);
  }
  if (!isTranscriptionWire(entry.wire)) {
    throw new HttpError(`"${call.model}" has no ${TRANSCRIPTION_WIRES.join(" or ")} wire, so nothing here can call it`, 400);
  }
  if (call.audio.byteLength === 0) throw new HttpError("the recording is empty", 400);
  if (call.audio.byteLength > MAX_TRANSCRIBE_BYTES) {
    throw new HttpError(`the recording is larger than ${MAX_TRANSCRIBE_BYTES / 1024 / 1024}MB`, 413);
  }

  const settings = {
    /* An explicit key, even a placeholder: left undefined the SDK reads
       OPENAI_API_KEY (or Google's) from this process's env and would hand the
       operator's key to whatever host the profile names. */
    apiKey: profile.apiKey || "none",
    /* A profile's own headers, as `fim.ts` and `decide.ts` send them. */
    headers: Object.fromEntries((profile.headers ?? []).map((h) => [h.name, h.value])),
  };
  const ask = async (request: TranscribeRequest) => await transcribe({ ...request, maxRetries: 0, abortSignal: call.signal });
  /* A model on this machine has no address until its process runs, so the call is made
     inside the hold that starts it and keeps it up. Its decoder reads webm as it is. */
  const send = async () =>
    local
      ? await localSpeech.use(call.model, call.signal, async (at) =>
          ask(await openAiRequest({ ...settings, apiKey: at.token }, at.baseUrl, call, true)),
        )
      : ask(entry.wire === "gemini-interactions" ? geminiRequest(settings, baseUrl, call) : await openAiRequest(settings, baseUrl, call));
  try {
    const result = await send();
    return {
      text: result.text,
      language: result.language ?? null,
      durationInSeconds: result.durationInSeconds ?? null,
      model: call.model,
    };
  } catch (err) {
    if (NoTranscriptGeneratedError.isInstance(err)) {
      return { text: "", language: null, durationInSeconds: null, model: call.model };
    }
    if (call.signal?.aborted && err instanceof Error && err.name === "AbortError") throw err;
    if (APICallError.isInstance(err)) {
      throw new HttpError(`${providerMessage(err)}${err.statusCode ? ` (${err.statusCode})` : ""}`, 502);
    }
    throw err;
  }
}

interface ProviderSettings {
  apiKey: string;
  headers: Record<string, string>;
}
type TranscribeRequest = Pick<Parameters<typeof transcribe>[0], "model" | "audio" | "providerOptions">;

async function openAiRequest(settings: ProviderSettings, baseURL: string, call: TranscribeCall, readsWebm = false): Promise<TranscribeRequest> {
  const openai = isOpenAiHost(baseURL);
  return {
    model: createOpenAI({ ...settings, baseURL }).transcription(call.model),
    audio: !openai && !readsWebm && isWebm(call.audio) ? ((await remuxWebmToOgg(call.audio)) ?? call.audio) : call.audio,
    providerOptions: {
      openai: {
        ...(call.language ? { language: call.language } : {}),
        /* Plain `json` for anything not OpenAI's own host: it is the format
           every compatible server implements, where the SDK's default for an
           unknown model id is `verbose_json`. */
        ...(openai ? {} : { responseFormat: "json" }),
      },
    },
  };
}

function geminiRequest(settings: ProviderSettings, baseUrl: string, call: TranscribeCall): TranscribeRequest {
  const google = createGoogle({
    ...settings,
    baseURL: versionedRoot(baseUrl, "v1beta"),
    /* Google keeps every interaction (55 days on a paid key) unless the request
       says not to, and the SDK has no option for it. */
    fetch: (url, init) =>
      fetch(url, { ...init, body: JSON.stringify({ ...JSON.parse(String(init?.body)), store: false }) }),
  });
  return {
    model: google.transcription(call.model),
    audio: call.audio,
    providerOptions: { google: call.language ? { languageCodes: [call.language] } : {} },
  };
}

/** The provider's own sentence where its body has one (`{error:{message}}`
    for OpenAI-shaped servers and Google), else the SDK's. */
function providerMessage(err: APICallError): string {
  try {
    const body = JSON.parse(err.responseBody ?? "") as { error?: { message?: unknown } | string; message?: unknown };
    const msg = typeof body.error === "string" ? body.error : (body.error?.message ?? body.message);
    if (typeof msg === "string" && msg) return msg;
  } catch {
    // Not JSON: the SDK's message names the status and URL.
  }
  return err.message;
}

/** A short stretch of 16 kHz mono silence as WAV — what a settings row sends to
    prove a candidate before saving it. Built, not bundled. */
export function silentWav(seconds = 1, rate = 16_000): Uint8Array {
  const samples = Math.round(seconds * rate);
  const buf = Buffer.alloc(44 + samples * 2);
  buf.write("RIFF", 0);
  buf.writeUInt32LE(36 + samples * 2, 4);
  buf.write("WAVEfmt ", 8);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(rate, 24);
  buf.writeUInt32LE(rate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36);
  buf.writeUInt32LE(samples * 2, 40);
  return new Uint8Array(buf);
}
