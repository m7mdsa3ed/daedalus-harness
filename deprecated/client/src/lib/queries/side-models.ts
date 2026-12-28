/* A side lane's chosen (profile, model): the completion model that finishes the
   line being typed, and the decision model a typed question would go to
   (`server/src/side-models.ts`, docs/plans/fim-composer.md).

   Unlike the other AI helpers this is **not** a device-local pick. A completion
   or decision model is a row inside a profile, so the pair is a fact about the
   install's catalogue, and two devices disagreeing about which model finishes a
   line would be two different products. One value, stored server-side, and a
   write invalidates the key rather than patching the cache. */
import { api, type ServerSettings } from "@/lib/settings"
import { useServer } from "@/lib/server-context"
import { sideModelKey } from "./keys"
import { useApiMutation, useApiQuery } from "./helpers"

export type SideLane = "completion" | "decision" | "transcription" | "assistant"

/** One (profile, model) pair the lane could use. */
export interface SideChoice {
  profileId: string
  profileName: string
  model: string
  label: string
}

/** What the lane answers with: the choice in force, where it came from, and
    everything it could be. */
export interface SideModel {
  default: SideChoice | null
  /** `fallback` = nobody has chosen, so the server picked the first candidate.
      It runs either way; the word says whether a person decided. */
  source: "explicit" | "fallback" | null
  candidates: SideChoice[]
}

/** The door each lane answers on. The completion lane's is also its call. */
const PATH: Record<SideLane, string> = {
  completion: "/api/fim",
  decision: "/api/decision",
  transcription: "/api/transcription",
  assistant: "/api/assistant-model",
}

const EMPTY: SideModel = { default: null, source: null, candidates: [] }

/** `enabled: false` for a lane the server may not have (`transcription` on
    an older one): its GET would 404 on every mount, and "not asked" already
    draws as EMPTY. */
export function useSideModel(lane: SideLane, options?: { enabled?: boolean }): SideModel {
  const settings = useServer()
  const { data } = useApiQuery<SideModel>(sideModelKey(settings, lane), PATH[lane], {
    staleTime: 30_000,
    enabled: options?.enabled ?? true,
  })
  /* A persisted dump can hold a body of the wrong shape (`queries/persist.ts`);
     empty is what "not yet" already draws. */
  if (!data || typeof data !== "object") return EMPTY
  return {
    default: data.default ?? null,
    source: data.source ?? null,
    candidates: Array.isArray(data.candidates) ? data.candidates : [],
  }
}

/** Set the lane's pair, or clear it back to the fallback with `null`. */
export function useSetSideModel(lane: SideLane) {
  const settings = useServer()
  return useApiMutation<{ profileId: string; model: string } | null, Omit<SideModel, "candidates">>(
    [sideModelKey(settings, lane)],
    (s: ServerSettings, input) =>
      input === null
        ? api<Omit<SideModel, "candidates">>(s, PATH[lane], { method: "DELETE" })
        : api<Omit<SideModel, "candidates">>(s, PATH[lane], { method: "PUT", body: JSON.stringify(input) }),
  )
}

/* Each first-message question's thresholds (`GET/PUT /api/decision/:question`,
   `server/src/classify/judge.ts`): how sure, and how far ahead of the runner-up,
   the decision model must be before a new thread's first message moves its
   persona or its model. They belong to the install like the lane's pair, so
   they are server state, not a device pick. */
export type DecisionQuestion = "persona" | "model" | "project"

export interface DecisionThresholds {
  minProbability: number
  margin: number
}

/** The server's own defaults (`DECISION_DEFAULTS`), drawn until it answers.
    The model question is stricter: a wrong model costs every turn after it. */
const DEFAULTS: Record<DecisionQuestion, DecisionThresholds> = {
  persona: { minProbability: 0.5, margin: 0.15 },
  model: { minProbability: 0.6, margin: 0.2 },
  project: { minProbability: 0.65, margin: 0.25 },
}

const thresholdsPath = (question: DecisionQuestion) => `/api/decision/${question}`

export function useDecisionThresholds(question: DecisionQuestion): DecisionThresholds {
  const settings = useServer()
  const { data } = useApiQuery<DecisionThresholds>(
    sideModelKey(settings, `${question}-decision`),
    thresholdsPath(question),
    { staleTime: 30_000 },
  )
  const ok = (n: unknown, fallback: number) => (typeof n === "number" && Number.isFinite(n) ? n : fallback)
  return {
    minProbability: ok(data?.minProbability, DEFAULTS[question].minProbability),
    margin: ok(data?.margin, DEFAULTS[question].margin),
  }
}

export function useSetDecisionThresholds(question: DecisionQuestion) {
  const settings = useServer()
  return useApiMutation<Partial<DecisionThresholds>, DecisionThresholds>(
    [sideModelKey(settings, `${question}-decision`)],
    (s: ServerSettings, input) =>
      api<DecisionThresholds>(s, thresholdsPath(question), { method: "PUT", body: JSON.stringify(input) }),
  )
}

/* Which decision model each question is asked of (`GET/PUT
   /api/decision/routing`, feature `decisionRouting`): null is auto, the
   decision lane's pair. `combine` asks questions that share a model in one
   call; off, every question is its own call. Server state, like the lane. */
export interface DecisionRouting {
  combine: boolean
  questions: Record<DecisionQuestion, SideChoice | null>
}

export type DecisionRoutingPatch = {
  combine?: boolean
  questions?: Partial<Record<DecisionQuestion, { profileId: string; model: string } | null>>
}

const ROUTING_EMPTY: DecisionRouting = { combine: true, questions: { persona: null, model: null, project: null } }

export function useDecisionRouting(enabled: boolean): DecisionRouting {
  const settings = useServer()
  const { data } = useApiQuery<DecisionRouting>(sideModelKey(settings, "decision-routing"), "/api/decision/routing", {
    enabled,
    staleTime: 30_000,
  })
  if (!data || typeof data !== "object") return ROUTING_EMPTY
  return {
    combine: data.combine !== false,
    questions: { ...ROUTING_EMPTY.questions, ...(data.questions ?? {}) },
  }
}

export function useSetDecisionRouting() {
  const settings = useServer()
  return useApiMutation<DecisionRoutingPatch, DecisionRouting>(
    [sideModelKey(settings, "decision-routing")],
    (s: ServerSettings, input) => api<DecisionRouting>(s, "/api/decision/routing", { method: "PUT", body: JSON.stringify(input) }),
  )
}

/* What the classifier sends its decision model, read only while someone is
   looking: built from the persona library and the routable models, so it is
   always re-read when shown. A server with both questions answers on
   `/api/decision/prompt`; an older one only knew the persona's. */
export function useDecisionPrompt(enabled: boolean, both: boolean) {
  const settings = useServer()
  return useApiQuery<unknown>(
    sideModelKey(settings, both ? "decision-prompt" : "persona-prompt"),
    both ? "/api/decision/prompt" : "/api/decision/persona/prompt",
    { enabled, staleTime: 0 },
  )
}
