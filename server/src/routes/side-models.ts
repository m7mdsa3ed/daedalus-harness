import type { Hono } from "hono";
import { z } from "zod";
import { personas } from "../library.js";
import { classifyState } from "../classify/pipeline.js";
import { LONG_COMMAND_RANGE_MS } from "../command-watch.js";
import { personaQuestion } from "../classify/persona.js";
import { modelQuestion } from "../classify/model.js";
import { listProfiles } from "../profiles.js";
import { LIVE_VOICES } from "../realtime.js";
import {
  DECISION_QUESTIONS,
  liveWire,
  readDecisionImages,
  readDecisionRouting,
  readDecisionThresholds,
  readLiveVoice,
  readLongCommands,
  setDecisionImages,
  setDecisionRouting,
  setDecisionThresholds,
  setLiveVoice,
  setLongCommands,
  sideCandidates,
  sideDefault,
  SIDE_LANES,
  setSideDefault,
  type DecisionQuestionName,
  type SideLane,
} from "../side-models.js";

/** The install's choice of which (profile, model) answers a side lane: the
    composer's completion (`/api/fim`) and a decision (`/api/decision`). Same
    three doors each, because they are the same question asked about a different
    kind — see `side-models.ts`. The completion lane's *call* is its own route
    (`routes/fim.ts`); a decision has no call until something asks one. */

const ChoiceSchema = z.object({
  profileId: z.string().min(1),
  model: z.string().min(1),
});

/** Where each lane answers. The completion lane keeps `/api/fim`, which is what
    it was called before there was a second lane. */
const PATHS: Record<SideLane, string> = {
  completion: "/api/fim",
  decision: "/api/decision",
  /* The lane's choice. Its call is `POST /api/transcribe` (`routes/transcription.ts`). */
  transcription: "/api/transcription",
  /* The lane's choice. Its conversations are the `assistant` helper's (`routes/ai-helpers.ts`). */
  assistant: "/api/assistant-model",
  /* The lane's choice. Its call is the `/assistant-live` socket (`helpers/assistant-live.ts`). */
  assistantLive: "/api/assistant-live",
};

export function sideModelRoutes(app: Hono): void {
  for (const lane of SIDE_LANES) {
    const path = PATHS[lane];

    /* The choice, and everything it could be — one read, so a settings row draws
       its pickers and its current answer from the same snapshot. */
    app.get(path, async (c) =>
      c.json({ ...(await sideDefault(lane)), candidates: await sideCandidates(lane) }),
    );

    app.put(path, async (c) => {
      const parsed = ChoiceSchema.safeParse(await c.req.json().catch(() => null));
      if (!parsed.success) return c.json({ error: "profileId and model are required" }, 400);
      return c.json(await setSideDefault(lane, parsed.data));
    });

    /* Back to the fallback — never to "no default", since the fallback is what an
       unconfigured install runs on. */
    app.delete(path, async (c) => c.json(await setSideDefault(lane, null)));
  }

  /* The voice the live assistant speaks in, for the provider its model is on. */
  const voice = async () => {
    const wire = await liveWire();
    return { voice: wire ? await readLiveVoice(wire) : "", voices: wire ? LIVE_VOICES[wire] : [] };
  };
  app.get("/api/assistant-live/voice", async (c) => c.json(await voice()));
  app.put("/api/assistant-live/voice", async (c) => {
    const parsed = z.object({ voice: z.string().trim().max(200) }).safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "voice is a name, or empty for the provider's own" }, 400);
    await setLiveVoice(parsed.data.voice);
    return c.json(await voice());
  });

  /* Each question's thresholds (`classify/judge.ts`): how sure, and how far
     ahead of the runner-up, a decision must be before it moves anything.
     `/api/decision/persona` is the persona question's door from before there
     was a second, and stays where it was. */
  const ThresholdsSchema = z.object({ minProbability: z.number().optional(), margin: z.number().optional() });
  for (const question of DECISION_QUESTIONS) {
    const path = `/api/decision/${question}`;
    app.get(path, async (c) => c.json(await readDecisionThresholds(question)));
    app.put(path, async (c) => {
      const parsed = ThresholdsSchema.safeParse(await c.req.json().catch(() => null));
      if (!parsed.success) return c.json({ error: "minProbability and margin are numbers from 0 to 1" }, 400);
      return c.json(await setDecisionThresholds(question, parsed.data));
    });
  }

  /* Which decision model each question is asked of (null = auto, the lane's
     pair above) and whether questions on the same model share one call
     (`side-models.ts` "Each question's decision model"). A PUT names only
     what it changes. */
  const PairSchema = ChoiceSchema.nullable();
  const RoutingSchema = z.object({
    combine: z.boolean().optional(),
    questions: z.object({ persona: PairSchema.optional(), model: PairSchema.optional(), project: PairSchema.optional() }).optional(),
  });
  app.get("/api/decision/routing", async (c) => c.json(await readDecisionRouting()));
  app.put("/api/decision/routing", async (c) => {
    const parsed = RoutingSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "combine is a boolean; each question is { profileId, model } or null" }, 400);
    return c.json(await setDecisionRouting(parsed.data));
  });

  /* Whether a first message's images are shown to a decision model that reads
     them (`classify/images.ts`). Off by default. */
  app.get("/api/decision/images", async (c) => c.json({ enabled: await readDecisionImages() }));
  app.put("/api/decision/images", async (c) => {
    const parsed = z.object({ enabled: z.boolean() }).safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "enabled is a boolean" }, 400);
    return c.json({ enabled: await setDecisionImages(parsed.data.enabled) });
  });

  /* Whether the decision model is asked about a command that runs long, and
     after how many milliseconds. A PUT names only what it changes (`classify/long-command.ts`). */
  const LongCommandsSchema = z.object({
    enabled: z.boolean().optional(),
    afterMs: z.number().int().min(LONG_COMMAND_RANGE_MS.min).max(LONG_COMMAND_RANGE_MS.max).optional(),
  });
  app.get("/api/decision/long-commands", async (c) => c.json(await readLongCommands()));
  app.put("/api/decision/long-commands", async (c) => {
    const parsed = LongCommandsSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: `enabled is a boolean; afterMs is a whole number from ${LONG_COMMAND_RANGE_MS.min} to ${LONG_COMMAND_RANGE_MS.max}` }, 400);
    return c.json(await setLongCommands(parsed.data));
  });

  /* What the decision model is sent, built by the same functions the pipeline
     uses, from the library and the catalogue as they stand now. The project and
     the message are a new thread's, so they are placeholders. The model question
     is shown per profile, because its labels are one profile's routable models;
     a profile with none is left out — it is never asked. Read-only: nothing is
     called. `/api/decision/persona/prompt` keeps its old shape. */
  const prompt = async (only?: DecisionQuestionName) => {
    const questions: Record<string, unknown> = {};
    if (!only || only === "persona") questions.persona = personaQuestion(await personas.list());
    if (!only || only === "model") {
      const byProfile: Record<string, unknown> = {};
      for (const profile of await listProfiles()) {
        const routable = profile.models.filter((m) => (m.kind ?? "chat") === "chat" && m.routable === true);
        if (routable.length > 0) byProfile[profile.name] = modelQuestion(routable, "<the draft's model>");
      }
      questions.model = byProfile;
    }
    return { state: classifyState("<project name>", "<first message>"), questions };
  };
  app.get("/api/decision/persona/prompt", async (c) => c.json(await prompt("persona")));
  app.get("/api/decision/prompt", async (c) => c.json(await prompt()));
}
