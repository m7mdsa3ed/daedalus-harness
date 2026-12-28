import type { Hono } from "hono";
import { localSpeech } from "../local-speech.js";

/** The speech models that run on this machine (`local-speech.ts`). A recording starts its model by
    itself, so these are for looking, for warming one up, and for getting its memory back early. */
export function localSpeechRoutes(app: Hono): void {
  const status = () => {
    const reason = localSpeech.unavailable();
    return { available: reason === null, reason, models: localSpeech.status() };
  };
  app.get("/api/local-speech", (c) => c.json(status()));
  /* Answers at once: a first start installs and downloads for minutes, and the status says how far it is. */
  app.post("/api/local-speech/:id/start", (c) => {
    localSpeech.start(c.req.param("id"));
    return c.json(status(), 202);
  });
  app.post("/api/local-speech/:id/stop", async (c) => {
    await localSpeech.stop(c.req.param("id"));
    return c.json(status());
  });
}
