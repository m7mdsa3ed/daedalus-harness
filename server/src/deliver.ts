import { getProfile } from "./profiles.js";
import { getProject } from "./projects.js";
import type { SessionManager } from "./sessions.js";

/**
 * Say something to a thread's agent from the harness's side: a finished run's
 * notice (`workflows/engine.ts`) or a question from its inbox (`routes/inbox.ts`).
 *
 * A retired thread is revived first. A running turn is joined at its next step
 * boundary (`steerDelayMs: 0`: there is no composer row to take back); a held
 * one is waiting for a person, so there the words queue. Throws when the agent
 * could not be reached; answers false for a thread that is gone. `keepClosed`
 * leaves a closed thread closed: a notice's, never a person's question.
 */
export async function deliverToThread(manager: SessionManager, sessionId: string, text: string, opts: { keepClosed?: boolean } = {}): Promise<boolean> {
  const session = manager.get(sessionId);
  if (!session || session.deletedAt !== null) return false;
  if (!session.bridge || session.exited) {
    const profile = await getProfile(session.profileId);
    const project = await getProject(session.projectId);
    if (!profile || !project) throw new Error("the thread's profile or project no longer exists");
    await manager.respawn(sessionId, profile, session.agentId, project, session.model, session.effort, { revive: true });
  }
  const live = manager.get(sessionId);
  if (!live?.bridge || live.exited) throw new Error("the thread could not be revived");
  // A live bridge may still be booting; `ready` is the handshake's own promise.
  await live.bridge.ready;
  const steer = live.bridge.promptActive && !live.bridge.paused;
  await manager.prompt(sessionId, text, undefined, { ...opts, ...(steer ? { steer: true, steerDelayMs: 0 } : {}) });
  return true;
}
