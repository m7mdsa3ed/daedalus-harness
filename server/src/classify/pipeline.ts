/* ── Classifying a new thread's first message ──
 *
 * One pipeline, every question. A first message can pick the persona that
 * answers it (`classify/persona.ts`) and the model it runs on
 * (`classify/model.ts`), and can *suggest* the project it belongs to
 * (`classify/project.ts`, never applied); each question brings its own labels, gate and
 * thresholds — a `choice` per question, a probability per label, no generation.
 *
 * Each question is asked of its own decision model when Settings › AI names one,
 * else of the decision lane's ("auto", `side-models.ts` `decisionTarget`), and
 * of nothing else: no decision model, no call, and never a fallback to a chat
 * generation. Questions that land on the same model share **one** call unless
 * the install turned combining off, in which case each is its own call; calls
 * to different models run side by side, so the slowest one is the wait.
 * Failure is not an error path: a timeout, a refusal, garbage or a pick that is
 * not clearly ahead all come back as no pick, and the thread opens on what the
 * draft already had. Never a guess.
 *
 * When it runs is `classify/ahead.ts`'s business, not this file's: ahead of the
 * send, on a pause in typing, so the send reads a settled answer instead of
 * waiting on one. A first message is the only one ever classified — a
 * follow-up is not a new question, and a started thread's picks are staged,
 * never taken, so nothing here touches the queue, the steer or a staged change.
 */
import { decide, readsImages, type DecisionImage, type DecisionQuestion } from "../decide.js";
import { HttpError } from "../http-error.js";
import { personas as personaLibrary } from "../library.js";
import type { Profile } from "../profiles.js";
import { decisionTarget, readDecisionCombine, readDecisionImages, readDecisionThresholds, sideTarget, type DecisionQuestionName } from "../side-models.js";
import { commandReason, questionGate, unworthyReason, type GateSkip } from "./gate.js";
import { judgeChoice, type ChoiceLabel, type DecisionThresholds, type JudgeWords } from "./judge.js";
import { MODEL_WORDS, modelCandidates, modelQuestion, routableModels } from "./model.js";
import { PERSONA_WORDS, personaLabels, personaQuestion, type PersonaChoice } from "./persona.js";
import { PROJECT_WORDS, projectQuestion } from "./project.js";

/** Long enough for a warm decision model. Ahead of the send nobody waits on it,
    so it may take longer than the legacy inline read did. */
export const AHEAD_TIMEOUT_MS = 5_000;
/** The inline read an older client's send still waits on — see `ahead.ts`. */
export const INLINE_TIMEOUT_MS = 2_500;
/** The decision model reads this much; the agent still gets the whole message. */
const MAX_TEXT = 2_000;

/** What one question came to. `picked` is the id to apply, or null for none;
    `said` is the line the thread shows (`Persona: …`, `Model: …`), or null when
    there is nothing the reader needs to hear; `from` is the name of what a pick
    replaced. */
export interface QuestionOutcome {
  picked: string | null;
  said: string | null;
  from?: string;
  /** The pick's probability, for a surface that shows it on hover. */
  probability?: number;
}

export type Classification = Record<DecisionQuestionName, QuestionOutcome>;

const quiet: QuestionOutcome = { picked: null, said: null };

/** Everything the pipeline needs to know about the draft. Read by the caller,
    so this module never resolves a profile or a project itself. */
export interface DraftFacts {
  profile: Profile;
  projectName: string;
  projectDefaults?: { personaId?: string; model?: string; classifyPersona?: boolean; classifyModel?: boolean };
  globalSwitches: { persona?: boolean; model?: boolean; project?: boolean };
  draftPersonaId: string | null;
  /** The draft's own model pick; "" = the profile's default. */
  draftModel: string;
  /** Which picks the reader made by hand on this draft (`persona`, `model`).
      Absent from an older client, which falls back to the default comparison. */
  handPicked?: readonly string[];
  /** What was typed — `gate.ts`'s `typedText`, never the send's expansion. */
  text: string;
  /** An image is attached. */
  image: boolean;
  /** The attached images, made small. Read only when a decision model will be
      shown them. */
  pictures?: () => Promise<DecisionImage[]>;
  /** The other projects this message might belong to, when the caller wants a
      project *suggestion* (`classify/project.ts`) — only the ahead read does,
      because the send never moves a project. Absent = the question is not
      asked. */
  projects?: { currentName: string; candidates: readonly { id: string; name: string; criteria: string }[] };
}

/** One question ready to be asked. */
interface Asked {
  name: DecisionQuestionName;
  question: DecisionQuestion;
  labels: ChoiceLabel[];
  words: JudgeWords;
  thresholds: DecisionThresholds;
  /** The line for a pick, given its label name and the judge's reason. */
  pickedLine: (id: string, reason: string) => QuestionOutcome;
}

type Target = { profile: Profile; model: string };

export interface PipelineDeps {
  call: typeof decide;
  /** The pair one question is asked of, or null when none resolves. */
  lane: (question: DecisionQuestionName) => Promise<Target | null>;
  /** Whether questions on the same pair share one call. */
  combine: () => Promise<boolean>;
  /** Whether a decision model that reads images is shown the attached ones. */
  images: () => Promise<boolean>;
  personas: () => Promise<PersonaChoice[]>;
  thresholds: (name: DecisionQuestionName) => Promise<DecisionThresholds>;
}

/** The decision lane's (profile, model), or null when none is chosen or it
    cannot be reached — `sideTarget` refuses with an `HttpError`, and "no
    decision model" is the ordinary state of an install, not a failure. */
export async function decisionLane(): Promise<Target | null> {
  return await orNull(() => sideTarget("decision", {}));
}

/** One question's pair — its own, else the lane's — or null, as `decisionLane`. */
export async function questionLane(question: DecisionQuestionName): Promise<Target | null> {
  return await orNull(() => decisionTarget(question));
}

async function orNull(read: () => Promise<Target>): Promise<Target | null> {
  try {
    return await read();
  } catch (err) {
    if (err instanceof HttpError) return null;
    throw err;
  }
}

const DEFAULT_DEPS: PipelineDeps = {
  call: decide,
  lane: questionLane,
  combine: readDecisionCombine,
  images: readDecisionImages,
  personas: () => personaLibrary.list(),
  thresholds: readDecisionThresholds,
};

/** What the decision is about: the project and the message, capped. A message
    with no words is only ever asked about beside its pictures. */
export function classifyState(projectName: string, text: string): string {
  return `Project: ${projectName}\n\n${text.trim().slice(0, MAX_TEXT) || "(No words: the message is what is attached.)"}`;
}

const notClassified = (skip: GateSkip): QuestionOutcome => (skip.silent ? quiet : { picked: null, said: `not classified — ${skip.reason}` });

/**
 * Classify a first message. Never throws: every way it can come to nothing is
 * an outcome with a reason, per question.
 */
export async function classifyFirstMessage(
  facts: DraftFacts,
  opts: { timeoutMs?: number; signal?: AbortSignal } = {},
  deps: PipelineDeps = DEFAULT_DEPS,
): Promise<Classification> {
  const out: Classification = { persona: quiet, model: quiet, project: quiet };
  const wordless = !facts.text.trim();
  if (wordless && !facts.image) return out;

  /* Which questions apply at all, before anything is read: their switches,
     their hand-pick guard, and — for the model — whether the profile has opted
     in. A profile with no routable model has not asked for routing, so saying
     "not classified" on every thread would be noise. */
  const currentModel = facts.draftModel || facts.profile.defaultModel || "";
  const gates: Record<DecisionQuestionName, GateSkip | null> = {
    persona: questionGate({
      name: "persona",
      globalSwitch: facts.globalSwitches.persona,
      projectSwitch: facts.projectDefaults?.classifyPersona,
      handPicked: facts.handPicked,
      draftValue: facts.draftPersonaId,
      projectValue: facts.projectDefaults?.personaId,
    }),
    model:
      routableModels(facts.profile).length === 0
        ? { reason: "no routable models", silent: true }
        : questionGate({
            name: "model",
            globalSwitch: facts.globalSwitches.model,
            projectSwitch: facts.projectDefaults?.classifyModel,
            handPicked: facts.handPicked,
            draftValue: facts.draftModel,
            projectValue: facts.projectDefaults?.model,
          }),
    /* Only suggested, so its gate has no default to compare against: a
       project the reader moved to by hand — the chip included — is theirs, and
       a server with one project has nothing to suggest. All quiet: the chip
       simply does not appear. */
    project:
      !facts.projects || facts.projects.candidates.length === 0
        ? { reason: "no other project", silent: true }
        : facts.globalSwitches.project === false
          ? { reason: "turned off", silent: true }
          : facts.handPicked?.includes("project")
            ? { reason: "project picked by hand", silent: true }
            : null,
  };
  const open = (Object.keys(gates) as DecisionQuestionName[]).filter((name) => gates[name] === null);
  for (const name of Object.keys(gates) as DecisionQuestionName[]) {
    const skip = gates[name];
    if (skip) out[name] = notClassified(skip);
  }
  if (open.length === 0) return out;

  /* The message's own gate is shared: a shell line is not worth asking about
     for a persona or for a model. */
  const unworthy = unworthyReason(facts.text);
  /* What a question comes to when the words alone say too little: nothing at
     all for no words, and the reason for a few. */
  const tooLittle: QuestionOutcome | null = wordless ? quiet : unworthy ? { picked: null, said: `not classified — ${unworthy}` } : null;

  try {
    const showing = facts.image && !!facts.pictures && !commandReason(facts.text) && (await deps.images());
    if (tooLittle && !showing) {
      for (const name of open) out[name] = tooLittle;
      return out;
    }

    const lanes = new Map<DecisionQuestionName, Target>();
    await Promise.all(
      open.map(async (name) => {
        const lane = await deps.lane(name);
        if (lane) lanes.set(name, lane);
        else out[name] = { picked: null, said: "not classified — no decision model is available (Settings › AI)" };
      }),
    );

    /* The pictures are for the models that read them; a text-only one is asked
       what it always was. Making them small comes out of the call's own time,
       so a send never waits longer for having something attached. */
    let timeoutMs = opts.timeoutMs ?? AHEAD_TIMEOUT_MS;
    const sighted = (lane: Target) => readsImages(lane.profile.models.find((m) => m.id === lane.model));
    let pictures: DecisionImage[] = [];
    if (showing && [...lanes.values()].some(sighted)) {
      const started = Date.now();
      pictures = await facts.pictures!();
      timeoutMs = Math.max(1, timeoutMs - (Date.now() - started));
    }
    if (tooLittle) {
      for (const name of open) {
        const lane = lanes.get(name);
        if (lane && pictures.length > 0 && sighted(lane)) continue;
        lanes.delete(name);
        out[name] = tooLittle;
      }
    }

    const asked: Asked[] = [];
    if (lanes.has("persona")) {
      const catalogue = await deps.personas();
      const nameOf = (id: string | null) => (id && catalogue.find((p) => p.id === id)?.name) || "None";
      if (!catalogue.some((p) => p.id !== facts.draftPersonaId)) {
        out.persona = { picked: null, said: "not classified — there is no other persona to choose from" };
      } else {
        asked.push({
          name: "persona",
          question: personaQuestion(catalogue),
          labels: personaLabels(catalogue),
          words: PERSONA_WORDS,
          thresholds: await deps.thresholds("persona"),
          pickedLine: (id, reason) => ({ picked: id, said: `${nameOf(id)} — ${reason}`, from: nameOf(facts.draftPersonaId) }),
        });
      }
    }
    if (lanes.has("model")) {
      const found = modelCandidates(facts.profile, currentModel, { chars: facts.text.length, image: facts.image });
      if ("none" in found) {
        out.model = { picked: null, said: `not classified — ${found.none}` };
      } else {
        const current = facts.profile.models.find((m) => m.id === currentModel);
        const currentName = current ? current.label || current.id : currentModel || "the profile's default";
        asked.push({
          name: "model",
          question: modelQuestion(found.models, currentName),
          labels: found.labels,
          words: MODEL_WORDS,
          thresholds: await deps.thresholds("model"),
          pickedLine: (id, reason) => ({
            picked: id,
            said: `${found.labels.find((l) => l.id === id)?.name ?? id} — ${reason}`,
            from: currentName,
          }),
        });
      }
    }
    if (lanes.has("project") && facts.projects) {
      const { candidates, currentName } = facts.projects;
      asked.push({
        name: "project",
        question: projectQuestion(candidates, currentName),
        labels: candidates.map((c) => ({ id: c.id, name: c.name })),
        words: PROJECT_WORDS,
        thresholds: await deps.thresholds("project"),
        pickedLine: (id, reason) => ({
          picked: id,
          said: `${candidates.find((c) => c.id === id)?.name ?? id} — ${reason}`,
          from: currentName,
        }),
      });
    }
    if (asked.length === 0) return out;

    /* One call per pair when combining, else one per question. The pair is
       the grouping key, so two questions that name the same model as their
       override still share a call with each other. */
    const combine = await deps.combine();
    const groups = new Map<string, { lane: Target; asked: Asked[] }>();
    for (const one of asked) {
      const lane = lanes.get(one.name)!;
      const key = combine ? `${lane.profile.id}\u0000${lane.model}` : one.name;
      const group = groups.get(key) ?? { lane, asked: [] };
      group.asked.push(one);
      groups.set(key, group);
    }
    await Promise.all(
      [...groups.values()].map(async (group) => {
        const images = sighted(group.lane) ? pictures : [];
        const result = await askAll(group.lane, facts, group.asked, { timeoutMs, signal: opts.signal, images }, deps.call);
        for (const one of group.asked) {
          if ("failed" in result) {
            out[one.name] = { picked: null, said: `kept — ${result.failed}` };
            continue;
          }
          const verdict = judgeChoice(result.answers[one.name]?.choice, one.labels, result.model, one.thresholds, one.words);
          out[one.name] =
            verdict.picked === null
              ? { picked: null, said: `kept — ${verdict.reason}` }
              : { ...one.pickedLine(verdict.picked, verdict.reason), probability: verdict.probability };
        }
      }),
    );
    return out;
  } catch (err) {
    /* A bug of our own is still no pick: logged, and said as an internal
       error, so it never costs the send. */
    console.error("[classify] unexpected failure", err);
    for (const name of open) out[name] = { picked: null, said: "kept — classification hit an internal error" };
    return out;
  }
}

/** The one call, or why it failed. A provider that refused (the free tier's
    429), timed out or answered nothing is `decide`'s HttpError, and our own
    abort is an AbortError/TimeoutError: all expected, and said in the thread
    rather than logged. Anything else is re-thrown for the caller's log. */
async function askAll(
  lane: Target,
  facts: DraftFacts,
  asked: Asked[],
  opts: { timeoutMs: number; signal?: AbortSignal; images: readonly DecisionImage[] },
  call: typeof decide,
): Promise<{ answers: Record<string, { choice?: Record<string, number> }>; model: string } | { failed: string }> {
  try {
    return await call(lane.profile, {
      model: lane.model,
      state: classifyState(facts.projectName, facts.text),
      questions: Object.fromEntries(asked.map((one) => [one.name, one.question])),
      ...(opts.images.length > 0 ? { images: opts.images } : {}),
      timeoutMs: opts.timeoutMs,
      signal: opts.signal,
    });
  } catch (err) {
    if (err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError")) {
      return { failed: "the decision model timed out" };
    }
    if (err instanceof HttpError) return { failed: `the decision model failed (${err.message.slice(0, 120)})` };
    throw err;
  }
}
