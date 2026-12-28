import { createGoogle } from "@ai-sdk/google";
import { createOpenAI } from "@ai-sdk/openai";
import type {
  Experimental_RealtimeClientEvent as RealtimeClientEvent,
  Experimental_RealtimeModel as RealtimeModel,
  Experimental_RealtimeServerEvent as RealtimeServerEvent,
  Experimental_RealtimeSessionConfig as RealtimeSessionConfig,
} from "ai";
import type { ModelWire } from "./db/index.js";
import { HttpError } from "./http-error.js";
import type { Profile } from "./profiles.js";

export type { RealtimeClientEvent, RealtimeModel, RealtimeServerEvent, RealtimeSessionConfig };

/* ── Realtime models ──
 *
 * A `kind: "realtime"` model on a profile hears speech and answers in speech over
 * one socket. This file is where each provider's socket is and what its session is
 * asked for; the AI SDK's realtime models turn both providers' events into one
 * shape. What a session is *for* is its caller's (`helpers/assistant-live.ts`).
 *
 * The server holds the socket, never the client: the key stays here, and the tools
 * a session calls run here.
 */

export const LIVE_WIRES = ["gemini-live", "openai-realtime"] as const satisfies readonly ModelWire[];
export type LiveWire = (typeof LIVE_WIRES)[number];
export const isLiveWire = (wire: string | undefined): wire is LiveWire => (LIVE_WIRES as readonly (string | undefined)[]).includes(wire);

/** Both providers speak 16-bit mono PCM at this rate. */
export const OUTPUT_RATE = 24_000;

/** The voices each provider names in its guide. A voice is free text: they add
    more than any list here would follow. */
export const LIVE_VOICES: Record<LiveWire, readonly string[]> = {
  "gemini-live": [
    "Zephyr", "Puck", "Charon", "Kore", "Fenrir", "Leda", "Orus", "Aoede", "Callirrhoe", "Autonoe",
    "Enceladus", "Iapetus", "Umbriel", "Algieba", "Despina", "Erinome", "Algenib", "Rasalgethi", "Laomedeia", "Achernar",
    "Alnilam", "Schedar", "Gacrux", "Pulcherrima", "Achird", "Zubenelgenubi", "Vindemiatrix", "Sadachbia", "Sadaltager", "Sulafat",
  ],
  "openai-realtime": ["marin", "cedar", "alloy", "ash", "ballad", "coral", "echo", "sage", "shimmer", "verse"],
};

export interface LiveEndpoint {
  wire: LiveWire;
  model: RealtimeModel;
  url: string;
  headers: Record<string, string>;
  /** What the microphone is sampled at for this provider. */
  inputRate: number;
}

const socketUrl = (url: URL): string => {
  url.protocol = url.protocol === "http:" ? "ws:" : "wss:";
  return url.toString();
};

/** Where a profile's realtime model is, or the reason it cannot be called. */
export function liveEndpoint(profile: Profile, modelId: string): LiveEndpoint {
  const baseUrl = (profile.baseUrl ?? "").trim().replace(/\/+$/, "");
  if (!URL.canParse(baseUrl)) throw new HttpError("this profile has no endpoint to talk to", 409);
  const entry = profile.models.find((model) => model.id === modelId);
  if (!entry) throw new HttpError(`this profile has no model "${modelId}"`, 409);
  if (entry.kind !== "realtime" || !isLiveWire(entry.wire)) {
    throw new HttpError(`"${modelId}" is not a realtime model with a ${LIVE_WIRES.join(" or ")} wire`, 400);
  }
  /* A placeholder, never undefined: the SDK would read the operator's own key
     from this process's env and send it to whatever host the profile names. */
  const apiKey = profile.apiKey || "none";
  const headers = Object.fromEntries((profile.headers ?? []).map((h) => [h.name, h.value]));

  if (entry.wire === "gemini-live") {
    const url = new URL("/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent", baseUrl);
    url.searchParams.set("key", apiKey);
    return { wire: entry.wire, model: createGoogle({ apiKey, baseURL: baseUrl }).experimental_realtime(modelId), url: socketUrl(url), headers, inputRate: 16_000 };
  }
  const url = new URL(`${baseUrl}/realtime`);
  url.searchParams.set("model", modelId);
  return {
    wire: entry.wire,
    model: createOpenAI({ apiKey, baseURL: baseUrl }).experimental_realtime(modelId, { api: "realtime" }),
    url: socketUrl(url),
    headers: { ...headers, authorization: `Bearer ${apiKey}` },
    inputRate: 24_000,
  };
}

/** A session's setup. `handle` goes on with one Google ended on its own clock:
    its sockets last about ten minutes, whatever is being said. */
export function liveConfig(
  endpoint: LiveEndpoint,
  session: { instructions: string; voice: string; tools: RealtimeSessionConfig["tools"]; handle?: string },
): RealtimeSessionConfig {
  const google = endpoint.wire === "gemini-live";
  return {
    instructions: session.instructions,
    ...(session.voice ? { voice: session.voice } : {}),
    outputModalities: ["audio"],
    inputAudioFormat: { type: "audio/pcm", rate: endpoint.inputRate },
    outputAudioFormat: { type: "audio/pcm", rate: OUTPUT_RATE },
    inputAudioTranscription: {},
    outputAudioTranscription: {},
    tools: session.tools,
    ...(google
      ? { providerOptions: { sessionResumption: session.handle ? { handle: session.handle } : {}, contextWindowCompression: { slidingWindow: {} } } }
      : { turnDetection: { type: "semantic-vad" as const } }),
  };
}
