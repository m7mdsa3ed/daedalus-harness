/* ── The classifier's one door for both routes ──
 *
 * `POST /api/classify` (ahead, on a pause in typing) and `POST /api/sessions`
 * (the send) must derive the same facts from the same draft, or the send's key
 * never matches the ahead answer and every first message is classified twice.
 * So both build them here, and the cache they share lives here.
 */
import { listAttachments } from "../attachments.js";
import { getConfig } from "../config.js";
import type { Profile } from "../profiles.js";
import type { Project } from "../projects.js";
import { createAheadCache, type AheadFacts } from "./ahead.js";
import { typedText } from "./gate.js";
import { draftPictures, isPicture } from "./images.js";
import { projectCandidates } from "./project.js";
import { INLINE_TIMEOUT_MS, type DraftFacts } from "./pipeline.js";

/** One answer per draft being written. The grace is the inline read's timeout,
    so a send never waits on an ahead answer longer than it used to wait on its
    own; the TTL is a draft left open for a while, and the cap bounds a client
    that mints drafts without sending them. */
export const ahead = createAheadCache({ graceMs: INLINE_TIMEOUT_MS, ttlMs: 10 * 60_000, cap: 64 });

/** The picks a draft can name as made by hand. */
export const HAND_PICKS = ["persona", "model", "project"] as const;

export interface DraftInput {
  profile: Profile;
  agentId: string;
  project: Project;
  /** The draft's model pick; absent or "" = the profile's default. */
  model?: string;
  personaId: string | null;
  /** Absent from an older client. */
  handPicked?: readonly string[];
  text: string;
  attachmentIds: readonly string[];
  /** Ask the project question too. Only the ahead read does: the send never
      moves a project, so it never pays to label one. */
  suggestProject?: boolean;
}

/** The pipeline's facts and the cache key, from one draft. */
export async function draftFacts(input: DraftInput): Promise<{ draft: DraftFacts; key: AheadFacts }> {
  const text = typedText(input.text);
  const pictures = input.attachmentIds.length ? (await listAttachments([...input.attachmentIds])).filter(isPicture) : [];
  const handPicked = input.handPicked?.filter((name) => (HAND_PICKS as readonly string[]).includes(name));
  const config = getConfig();
  const draft: DraftFacts = {
    profile: input.profile,
    projectName: input.project.name,
    projectDefaults: input.project.defaults,
    globalSwitches: { persona: config.classifyPersona, model: config.classifyModel, project: config.classifyProject },
    draftPersonaId: input.personaId,
    draftModel: input.model ?? "",
    handPicked,
    text,
    image: pictures.length > 0,
    pictures: () => draftPictures(pictures),
    ...(input.suggestProject
      ? { projects: { currentName: input.project.name, candidates: await projectCandidates(input.project.id) } }
      : {}),
  };
  const key: AheadFacts = {
    profileId: input.profile.id,
    agentId: input.agentId,
    projectId: input.project.id,
    draftModel: draft.draftModel,
    draftPersonaId: input.personaId,
    handPicked,
    text,
    images: pictures.map((row) => row.sha256),
  };
  return { draft, key };
}
