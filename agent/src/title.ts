import { streamText } from "ai";
import type { AgentEnv } from "./env.js";
import type { CallHooks } from "./trace.js";
import type { ModelFactory } from "./provider.js";

const SYSTEM =
  "Write a title for a coding session from the user's first message: 3 to 7 words, sentence case, " +
  "no quotes, no trailing punctuation. Reply with the title only.";

/* The session's name from its first message, or null when the model says
   nothing usable — the caller keeps the first-line title. The small model, and
   the prompt's head only: this runs beside the turn, not in front of it.
   Streamed, like every other call the agent makes: a gateway that forces
   streaming upstream can answer a non-streaming request with the message JSON
   under `text/event-stream` and a trailing `data: [DONE]` (9router on
   `cc/*`), which the SDK rejects as "Invalid JSON response". */
export async function generateTitle(
  env: AgentEnv,
  makeModel: ModelFactory,
  modelId: string,
  prompt: string,
  signal: AbortSignal,
  hooks?: CallHooks,
): Promise<string | null> {
  try {
    const result = streamText({
      model: makeModel(env, env.smallModel || modelId),
      system: SYSTEM,
      prompt: prompt.slice(0, 1_000),
      maxOutputTokens: 64,
      maxRetries: 0,
      abortSignal: signal,
      ...hooks,
      onError: () => {}, // `result.text` rejects with it; the SDK's default would log it twice
    });
    const text = await result.text;
    const title = text.trim().split("\n")[0]!.replace(/^["'`]+|["'`.]+$/g, "").trim();
    const words = title.split(/\s+/);
    return words.length >= 3 && words.length <= 7 ? title.slice(0, 80) : null;
  } catch (err) {
    // No title is a fine answer — the first-line one stands — but a silent one hid a dead title call for weeks.
    if (!signal.aborted) process.stderr.write(`title generation failed: ${err instanceof Error ? err.message : String(err)}\n`);
    return null;
  }
}
