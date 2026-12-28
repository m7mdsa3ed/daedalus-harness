import { eq } from "drizzle-orm";
import { LONG_COMMAND_MS, LONG_COMMAND_RANGE_MS } from "./command-watch.js";
import { appSettings, db, type ModelDef, type ModelKind } from "./db/index.js";
import { DECISION_WIRES, readsImages } from "./decide.js";
import { isLiveWire, LIVE_WIRES, type LiveWire } from "./realtime.js";
import { TRANSCRIPTION_WIRES } from "./transcription.js";
import { HttpError } from "./http-error.js";
import { LOCAL_SPEECH_PROFILE_ID } from "./local-speech.js";
import { getProfile, listProfiles, localSpeechProfile, type Profile } from "./profiles.js";
import type { DecisionThresholds } from "./classify/judge.js";

/* ── Side models: one (profile, model) default per lane ──
 *
 * A side model is a model the harness uses for something that is not a thread:
 * a completion that finishes the line being typed (`docs/plans/fim-composer.md`),
 * a decision that answers typed questions (`docs/plans/model-kinds.md`). Both
 * are a row inside a profile, so the choice is a fact about this install's
 * catalogue rather than about one browser: it lives in `app_settings` under one
 * key per lane, every device reads the same answer, and — because a user-authored
 * single value is *data* — it travels in a backup bundle.
 *
 * One implementation, three lanes (the third turns a recording into text): the pair is chosen, validated, stored and
 * resolved identically, and what differs is the kind and the wire a lane
 * accepts. A third lane would be a row in `LANES`, not a second module.
 *
 * **Resolution happens on every read, never from a cached id.** A stored profile
 * can be deleted, disabled or emptied between the pick and the keystroke, so
 * `sideDefault` re-resolves each time and falls back to the first candidate it
 * can see. Nothing calling a side model should ever spend a 500 on a row
 * somebody deleted.
 */

export type SideLane = "completion" | "decision" | "transcription" | "assistant" | "assistantLive";

/** What a lane is, in the words its surfaces use. `key` is the `app_settings`
 *  row: `fim` is the completion lane's and predates the generalisation, so it
 *  keeps its name rather than moving a stored value for tidiness. */
/* `wires: null` is a chat lane: a chat model carries no wire of its own, and it
   is called on the profile's shared OpenAI-compatible base URL (`ai.ts`). */
const LANES: Record<SideLane, { kind: ModelKind; wires: readonly string[] | null; key: string; noun: string; optIn?: true }> = {
  completion: { kind: "completion", wires: ["openai-completions"], key: "fim", noun: "completion" },
  /* Every wire `decide.ts` has an adapter for, read off its table: a list kept
     here by hand once left `systemone-gateway` unlisted while the editor
     offered it. */
  decision: { kind: "decision", wires: DECISION_WIRES, key: "decision", noun: "decision" },
  /* The composer's voice note when it is not the browser's own recogniser
     (`transcription.ts`, docs/plans/dictation-providers.md). */
  transcription: { kind: "transcription", wires: TRANSCRIPTION_WIRES, key: "transcription", noun: "transcription" },
  /* The harness's voice assistant (`helpers/assistant.ts`, docs/plans/voice-assistant.md). */
  assistant: { kind: "chat", wires: null, key: "assistant", noun: "assistant" },
  /* The same assistant spoken with (`helpers/assistant-live.ts`). With no model
     here it listens, transcribes and answers in text on the lane above. Opt-in:
     it is billed by the minute, so a model that only happens to be on a profile
     is never a reason to use it. */
  assistantLive: { kind: "realtime", wires: LIVE_WIRES, key: "assistantLive", noun: "live voice", optIn: true },
};

/** Whether a model is of this lane's kind and speaks a wire it accepts. An
    absent kind is a chat model, as everywhere else. */
function fits(model: ModelDef, lane: SideLane): boolean {
  const spec = LANES[lane];
  if ((model.kind ?? "chat") !== spec.kind) return false;
  return spec.wires === null || (!!model.wire && spec.wires.includes(model.wire));
}

export const SIDE_LANES = Object.keys(LANES) as SideLane[];

/** One choice, as the settings page and the route both carry it. */
export interface SideChoice {
  profileId: string;
  profileName: string;
  model: string;
  label: string;
  /** A decision model that can be shown a picture (`readsImages`). */
  images?: true;
}

/** Where a choice came from: stored by someone, or the fallback this server
    picked because nothing is stored (yet). */
export type SideSource = "explicit" | "fallback";

export interface SideDefault {
  default: SideChoice | null;
  source: SideSource | null;
}

/** A model this lane can actually call: the lane's kind, and a wire it speaks. */
function callable(profile: Profile, lane: SideLane): ModelDef[] {
  return profile.models.filter((model) => fits(model, lane));
}

/** Every callable model on one profile, in catalogue order. */
function choicesOf(profile: Profile, lane: SideLane): SideChoice[] {
  return callable(profile, lane).map((model) => ({
    profileId: profile.id,
    profileName: profile.name,
    model: model.id,
    label: model.label || model.id,
    ...(lane === "decision" && readsImages(model) ? { images: true as const } : {}),
  }));
}

/** Every model the server could be told to use for this lane, in profile order.
    The models on this machine come last: one somebody set up is what they meant. */
export async function sideCandidates(lane: SideLane): Promise<SideChoice[]> {
  const profiles = await listProfiles();
  return [
    ...profiles.filter((p) => !p.virtual && !p.hidden && !p.disabled && (p.baseUrl ?? "").trim().length > 0),
    localSpeechProfile(),
  ].flatMap((p) => choicesOf(p, lane));
}

/** A stored (profile, model) pair under `key`, read defensively: a row somebody
 *  hand-edited is "nothing stored", not a crash on every keystroke. */
async function readPair(key: string): Promise<{ profileId: string; model: string } | null> {
  const row = (await db.select().from(appSettings).where(eq(appSettings.key, key)).limit(1))[0];
  if (!row) return null;
  try {
    const parsed = JSON.parse(row.value) as { profileId?: unknown; model?: unknown };
    if (typeof parsed?.profileId !== "string" || typeof parsed?.model !== "string") return null;
    if (!parsed.profileId || !parsed.model) return null;
    return { profileId: parsed.profileId, model: parsed.model };
  } catch {
    return null;
  }
}

const readStored = (lane: SideLane) => readPair(LANES[lane].key);

async function putSetting(key: string, value: string): Promise<void> {
  await db
    .insert(appSettings)
    .values({ key, value })
    .onConflictDoUpdate({ target: appSettings.key, set: { value } });
}

/**
 * What answers this lane right now: the stored choice when it still resolves,
 * else the first callable model on the first visible profile, else nothing.
 *
 * The fallback is what makes an unconfigured install work — a profile seeded with
 * a completion model answers before anyone picks — and `source` says which of the
 * two this was, so a page can draw a fallback as the thing that runs rather than
 * as a choice nobody made.
 */
export async function sideDefault(lane: SideLane): Promise<SideDefault> {
  const stored = await readStored(lane);
  const candidates = await sideCandidates(lane);
  if (stored) {
    const found = candidates.find((c) => c.profileId === stored.profileId && c.model === stored.model);
    if (found) return { default: found, source: "explicit" };
  }
  const fallback = LANES[lane].optIn ? null : (candidates[0] ?? null);
  return { default: fallback, source: fallback ? "fallback" : null };
}

/**
 * Store the choice, or clear it with `null`.
 *
 * Everything is checked on the way *in* as well as on the way out: a stored row
 * naming a chat model would be refused on every call, so it is refused here —
 * where the person who can fix it is looking.
 */
export async function setSideDefault(
  lane: SideLane,
  choice: { profileId: string; model: string } | null,
): Promise<SideDefault> {
  const spec = LANES[lane];
  if (choice === null) {
    await db.delete(appSettings).where(eq(appSettings.key, spec.key));
    return await sideDefault(lane);
  }
  await putSetting(spec.key, JSON.stringify(await checkedChoice(lane, choice)));
  return await sideDefault(lane);
}

/** A pair this lane could call, or the reason it could not, in the words of
    the person who picked it. */
async function checkedChoice(
  lane: SideLane,
  choice: { profileId: string; model: string },
): Promise<{ profileId: string; model: string }> {
  const spec = LANES[lane];
  const profile = await getProfile(choice.profileId);
  if (!profile) throw new HttpError(`unknown profile: ${choice.profileId}`, 404);
  const local = profile.id === LOCAL_SPEECH_PROFILE_ID;
  if (profile.virtual && !local) throw new HttpError("the Default profile has no endpoint", 409);
  if (!local && !(profile.baseUrl ?? "").trim()) throw new HttpError("that profile has no base URL", 409);

  const entry = profile.models.find((model) => model.id === choice.model);
  if (!entry) throw new HttpError(`that profile has no model "${choice.model}"`, 404);
  if ((entry.kind ?? "chat") !== spec.kind) {
    throw new HttpError(`"${choice.model}" is not a ${spec.noun} model`, 400);
  }
  if (spec.wires !== null && (!entry.wire || !spec.wires.includes(entry.wire))) {
    throw new HttpError(`"${choice.model}" has no ${spec.wires.join(" or ")} wire, so nothing here could call it`, 400);
  }
  return { profileId: profile.id, model: entry.id };
}

/**
 * Which profile and model a call should use.
 *
 * Neither named means the default — so a caller's request carries only its own
 * input, and cannot name a profile it has no business naming. Both named is a
 * settings page proving a candidate before saving it. One without the other is a
 * mistake worth saying out loud rather than guessing a pairing nobody meant.
 */
export async function sideTarget(
  lane: SideLane,
  opts: { profileId?: string; model?: string },
): Promise<{ profile: Profile; model: string }> {
  const profileId = opts.profileId?.trim();
  const model = opts.model?.trim();
  if (profileId && !model) throw new HttpError("a model is required beside a profile", 400);
  if (model && !profileId) throw new HttpError("a profile is required beside a model", 400);

  if (profileId && model) {
    const profile = await getProfile(profileId);
    if (!profile) throw new HttpError(`unknown profile: ${profileId}`, 404);
    return { profile, model };
  }

  const resolved = await sideDefault(lane);
  if (!resolved.default) {
    const noun = LANES[lane].noun;
    throw new HttpError(`no ${noun} model is chosen — pick one in Settings, under AI`, 409);
  }
  const profile = await getProfile(resolved.default.profileId);
  if (!profile) throw new HttpError(`the chosen ${LANES[lane].noun} profile no longer exists`, 409);
  return { profile, model: resolved.default.model };
}

/* ── The live assistant's voice ──
   Kept per wire: a voice is a name only its own provider knows. "" is the
   provider's own default. */
const voiceKey = (wire: LiveWire) => `assistantVoice:${wire}`;

export async function readLiveVoice(wire: LiveWire): Promise<string> {
  const row = (await db.select().from(appSettings).where(eq(appSettings.key, voiceKey(wire))).limit(1))[0];
  return row?.value ?? "";
}

/** The wire the lane's model speaks now; null while there is none. */
export async function liveWire(): Promise<LiveWire | null> {
  const pick = (await sideDefault("assistantLive")).default;
  const wire = pick && (await getProfile(pick.profileId))?.models.find((m) => m.id === pick.model)?.wire;
  return wire && isLiveWire(wire) ? wire : null;
}

export async function setLiveVoice(voice: string): Promise<void> {
  const wire = await liveWire();
  if (!wire) throw new HttpError("no live voice model is chosen, so there is no voice to pick", 409);
  await putSetting(voiceKey(wire), voice);
}

/* ── Each question's thresholds ──
 *
 * A decision answers with a distribution, so "pick the top label" is not a
 * decision: the pick must clear `minProbability` and beat the runner-up by
 * `margin` (`classify/judge.ts`). They are each question's numbers, not the
 * lane's — the lane is install-wide and answers every question the pipeline
 * asks — so each is its own `app_settings` key, read as defensively as
 * `readStored`: a row somebody hand-edited is the defaults, never a crash on a
 * first send.
 *
 * The model question starts stricter than the persona one: a wrong persona costs
 * a tone, a wrong model costs money and capability on every turn after it.
 */
export type DecisionQuestionName = "persona" | "model" | "project";
export const DECISION_QUESTIONS: readonly DecisionQuestionName[] = ["persona", "model", "project"];

/** The project question is the strictest, though it only suggests: a chip that
    is wrong teaches the reader to ignore the chip. */
export const DECISION_DEFAULTS: Record<DecisionQuestionName, DecisionThresholds> = {
  persona: { minProbability: 0.5, margin: 0.15 },
  model: { minProbability: 0.6, margin: 0.2 },
  project: { minProbability: 0.65, margin: 0.25 },
};
/** `personaDecision` predates the other questions, so it keeps its key. */
const DECISION_KEYS: Record<DecisionQuestionName, string> = {
  persona: "personaDecision",
  model: "modelDecision",
  project: "projectDecision",
};

const unit = (value: unknown, fallback: number): number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1 ? value : fallback;

export async function readDecisionThresholds(question: DecisionQuestionName): Promise<DecisionThresholds> {
  const defaults = DECISION_DEFAULTS[question];
  const row = (await db.select().from(appSettings).where(eq(appSettings.key, DECISION_KEYS[question])).limit(1))[0];
  if (!row) return defaults;
  try {
    const parsed = JSON.parse(row.value) as { minProbability?: unknown; margin?: unknown } | null;
    return {
      minProbability: unit(parsed?.minProbability, defaults.minProbability),
      margin: unit(parsed?.margin, defaults.margin),
    };
  } catch {
    return defaults;
  }
}

/** Store the thresholds; a number outside 0..1 is refused where the person is looking. */
export async function setDecisionThresholds(
  question: DecisionQuestionName,
  next: Partial<DecisionThresholds>,
): Promise<DecisionThresholds> {
  for (const [name, value] of Object.entries(next)) {
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) {
      throw new HttpError(`${name} must be a number from 0 to 1`, 400);
    }
  }
  const merged = { ...(await readDecisionThresholds(question)), ...next };
  await putSetting(DECISION_KEYS[question], JSON.stringify(merged));
  return merged;
}

/* ── Each question's decision model, and whether they share a call ──
 *
 * The lane's pair is "auto": every question is asked of it unless that question
 * names a decision model of its own — a model question that wants a stronger
 * judge, a project question on a cheaper one. Each override is its own
 * `app_settings` key, resolved on every read like the lane's (a deleted profile
 * reads as auto, never a failed call). Questions that land on the same pair go
 * in one call unless `combine` is off, which asks each question on its own:
 * a `choice` per call, so one question's labels never crowd another's.
 */
const questionModelKey = (question: DecisionQuestionName) => `decisionModel:${question}`;
const COMBINE_KEY = "decisionCombine";

export interface DecisionRouting {
  /** Ask the questions that share a decision model in one call (the default). */
  combine: boolean;
  /** Each question's own pair; null = auto, the lane's. */
  questions: Record<DecisionQuestionName, SideChoice | null>;
}

/** A question's own pair, when it still resolves to something the lane can call. */
async function questionOverride(question: DecisionQuestionName): Promise<SideChoice | null> {
  const stored = await readPair(questionModelKey(question));
  if (!stored) return null;
  const candidates = await sideCandidates("decision");
  return candidates.find((c) => c.profileId === stored.profileId && c.model === stored.model) ?? null;
}

/** A stored switch, which is `unset` until somebody turns it. */
async function readSwitch(key: string, unset = true): Promise<boolean> {
  const row = (await db.select().from(appSettings).where(eq(appSettings.key, key)).limit(1))[0];
  if (!row) return unset;
  try {
    const value: unknown = JSON.parse(row.value);
    return typeof value === "boolean" ? value : unset;
  } catch {
    return unset;
  }
}

export const readDecisionCombine = (): Promise<boolean> => readSwitch(COMBINE_KEY);

/** Whether a first message's images go to a decision model that reads them.
    Off until somebody turns it on: a screenshot can show what its message does
    not say, and a free tier may keep what it is sent. */
const IMAGES_KEY = "decisionImages";
export const readDecisionImages = (): Promise<boolean> => readSwitch(IMAGES_KEY, false);
export async function setDecisionImages(enabled: boolean): Promise<boolean> {
  await putSetting(IMAGES_KEY, JSON.stringify(enabled));
  return enabled;
}

/** Whether a command that runs long is asked about, and how long that is
    (`classify/long-command.ts`). */
export interface LongCommandSettings {
  enabled: boolean;
  afterMs: number;
}
const LONG_COMMAND_KEY = "longCommandAdvice";
const LONG_COMMAND_AFTER_KEY = "longCommandAfterMs";

export const readLongCommandAdvice = (): Promise<boolean> => readSwitch(LONG_COMMAND_KEY);

export async function readLongCommandAfterMs(): Promise<number> {
  const row = (await db.select().from(appSettings).where(eq(appSettings.key, LONG_COMMAND_AFTER_KEY)).limit(1))[0];
  const ms = Number(row?.value);
  return ms >= LONG_COMMAND_RANGE_MS.min && ms <= LONG_COMMAND_RANGE_MS.max ? ms : LONG_COMMAND_MS;
}

export async function readLongCommands(): Promise<LongCommandSettings> {
  const [enabled, afterMs] = await Promise.all([readLongCommandAdvice(), readLongCommandAfterMs()]);
  return { enabled, afterMs };
}

/** Change what is named. The route has checked the range. */
export async function setLongCommands(patch: Partial<LongCommandSettings>): Promise<LongCommandSettings> {
  if (patch.enabled !== undefined) await putSetting(LONG_COMMAND_KEY, JSON.stringify(patch.enabled));
  if (patch.afterMs !== undefined) await putSetting(LONG_COMMAND_AFTER_KEY, String(patch.afterMs));
  return await readLongCommands();
}

export async function readDecisionRouting(): Promise<DecisionRouting> {
  const entries = await Promise.all(DECISION_QUESTIONS.map(async (q) => [q, await questionOverride(q)] as const));
  return {
    combine: await readDecisionCombine(),
    questions: Object.fromEntries(entries) as Record<DecisionQuestionName, SideChoice | null>,
  };
}

/** Name a question's pair (`null` = back to auto) and/or the combine switch.
    Every pair is checked before anything is written, so a bad one costs the
    whole request rather than half of it. */
export async function setDecisionRouting(patch: {
  combine?: boolean;
  questions?: Partial<Record<DecisionQuestionName, { profileId: string; model: string } | null>>;
}): Promise<DecisionRouting> {
  const checked: [DecisionQuestionName, { profileId: string; model: string } | null][] = [];
  for (const [question, choice] of Object.entries(patch.questions ?? {}) as [DecisionQuestionName, { profileId: string; model: string } | null][]) {
    if (!DECISION_QUESTIONS.includes(question)) throw new HttpError(`unknown question: ${question}`, 400);
    checked.push([question, choice === null ? null : await checkedChoice("decision", choice)]);
  }
  for (const [question, choice] of checked) {
    if (choice === null) await db.delete(appSettings).where(eq(appSettings.key, questionModelKey(question)));
    else await putSetting(questionModelKey(question), JSON.stringify(choice));
  }
  if (patch.combine !== undefined) await putSetting(COMBINE_KEY, JSON.stringify(patch.combine));
  return await readDecisionRouting();
}

/** Which pair one question is asked of: its own, else the lane's. Throws
    `sideTarget`'s HttpError when neither resolves. */
export async function decisionTarget(question: DecisionQuestionName): Promise<{ profile: Profile; model: string }> {
  const own = await questionOverride(question);
  if (own) {
    const profile = await getProfile(own.profileId);
    if (profile) return { profile, model: own.model };
  }
  return await sideTarget("decision", {});
}
