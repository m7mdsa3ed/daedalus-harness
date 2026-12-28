import type { Hono } from "hono";
import { LOCAL_SPEECH_PROFILE_ID } from "../local-speech.js";
import { sideTarget } from "../side-models.js";
import { MAX_TRANSCRIBE_BYTES, silentWav, transcribeAudio } from "../transcription.js";

/* The composer's voice-note call (`docs/plans/dictation-providers.md`). Which
   profile and model answer it is the transcription side lane's, read and set on
   `GET/PUT/DELETE /api/transcription` beside `/api/fim` and `/api/decision`
   (`routes/side-models.ts`).

   The body is **raw audio**, like `/api/attachments`: `Content-Type` is the
   recording's type, and the options ride the query — `language`, and
   `profileId` + `model` together to name a candidate (a settings row proving
   one before saving). Neither named is the stored default. Nothing here parses
   multipart, and one file per request does not need it. */

/** A long note on a slow CPU backend is minutes, not seconds; the client can
    still cancel by going away (`c.req.raw.signal`). */
const TRANSCRIBE_TIMEOUT_MS = 5 * 60_000;
/** A provider answers a second of silence at once or not at all. A model on this
    machine may have to start first, which its own wait puts an end to. */
const CHECK_TIMEOUT_MS = 30_000;
const LOCAL_CHECK_TIMEOUT_MS = 2 * 60_000;

export function transcriptionRoutes(app: Hono): void {
  app.post("/api/transcribe", async (c) => {
    /* Refused before the body is read where the client declares a length: a
       recording that was always going to be a 413 is not worth receiving. */
    const declared = Number(c.req.header("content-length"));
    if (Number.isFinite(declared) && declared > MAX_TRANSCRIBE_BYTES) {
      return c.json({ error: `the recording is larger than ${MAX_TRANSCRIBE_BYTES / 1024 / 1024}MB` }, 413);
    }
    const target = await sideTarget("transcription", {
      profileId: c.req.query("profileId") || undefined,
      model: c.req.query("model") || undefined,
    });
    const audio = new Uint8Array(await c.req.arrayBuffer());
    const result = await transcribeAudio(target.profile, {
      model: target.model,
      audio,
      language: c.req.query("language") || undefined,
      signal: AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(TRANSCRIBE_TIMEOUT_MS)]),
    });
    return c.json({ ...result, profileId: target.profile.id });
  });

  /* Prove a candidate (or the default) with a second of silence: reachable,
     authenticated and serving that model id, before anyone dictates into it.
     A backend that ran and refused is a reading about the pair — `ok: false`
     with its words — not a broken request; a pair that cannot be called at all
     (no such profile, a chat model) is still the error it is. */
  app.post("/api/transcribe/check", async (c) => {
    const target = await sideTarget("transcription", {
      profileId: c.req.query("profileId") || undefined,
      model: c.req.query("model") || undefined,
    });
    const started = Date.now();
    try {
      await transcribeAudio(target.profile, {
        model: target.model,
        audio: silentWav(),
        signal: AbortSignal.timeout(target.profile.id === LOCAL_SPEECH_PROFILE_ID ? LOCAL_CHECK_TIMEOUT_MS : CHECK_TIMEOUT_MS),
      });
      return c.json({ ok: true, ms: Date.now() - started, error: null });
    } catch (err) {
      const status = (err as { status?: number }).status;
      // 503 is a model on this machine that is still being set up: a reading too.
      if (status !== undefined && status !== 502 && status !== 503) throw err;
      return c.json({ ok: false, ms: Date.now() - started, error: err instanceof Error ? err.message : String(err) });
    }
  });
}
