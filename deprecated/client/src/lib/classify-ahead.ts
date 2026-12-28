/* ── Classifying a draft's first message behind the keystrokes ──
   A new thread's first message may pick its persona and its model
   (`server/src/classify/pipeline.ts`). It used to be asked inside the send, so
   every first message waited on the decision model before its agent spawned.
   `POST /api/classify` asks it while the draft is being written instead, and the
   send reads the answer (`server/src/classify/ahead.ts`).

   The same bargain as `lib/prewarm.ts`, and for the same reasons: nothing here
   may fail loudly or be waited on, the draft creates nothing, and the debounce is
   module-scoped because it belongs to the draft, not to a render. A send that
   finds no answer about its exact words is classified inline, as before — so an
   ask that did not happen, is still in flight or failed changes nothing a
   reader can see except how long the first send takes.

   The text sent is the one the send will classify: what was typed, with long
   pastes put back in place of their tokens — the same `expandPastes` the
   composer runs at send. The task and mention blocks a send appends are left
   off on both sides (the server strips them), so they never make two different
   messages out of one. */
import { api, type ServerSettings } from "./settings"
import { createStore } from "./local-store"

/** Another project the draft's words read as belonging to — the composer's
    chip (`server/src/classify/project.ts`). Never applied by anything but the
    reader pressing it. `text` is what was asked about, so a suggestion about
    words since rewritten is not drawn. */
export interface ProjectSuggestion {
  projectId: string
  /** The server's line: `Billing — 82% match …`. For the tooltip. */
  reason: string
  probability: number | null
  /** The draft's project when it was asked: a suggestion about another one
      is stale the moment the draft moves. */
  fromProjectId: string
  text: string
}

/** One suggestion per draft, in memory: it is about words that are still
    being typed, and a reload asks again on the next pause. */
const suggestions = createStore<Record<string, ProjectSuggestion>>({})

export const useProjectSuggestion = (id: string): ProjectSuggestion | undefined => suggestions.use()[id]

export function setProjectSuggestion(id: string, next: ProjectSuggestion | null): void {
  const all = { ...suggestions.get() }
  if (next) all[id] = next
  else if (id in all) delete all[id]
  else return
  suggestions.set(all)
}

/** Longer than the prewarm's: an answer is worth asking for once a thought is
    finished, not between words, and a decision call is billed where a spawn is
    not. Still well inside the time a reader takes to press send. */
export const CLASSIFY_DEBOUNCE_MS = 700

const timers = new Map<string, ReturnType<typeof setTimeout>>()

export function clearClassifyTimer(id: string): void {
  const timer = timers.get(id)
  if (!timer) return
  clearTimeout(timer)
  timers.delete(id)
}

/** Ask once the typing stops. One pending ask per draft: a keystroke replaces
    the last, and the server drops an answer whose words have moved on. */
export function scheduleClassify(id: string, fire: () => void): void {
  clearClassifyTimer(id)
  timers.set(
    id,
    setTimeout(() => {
      timers.delete(id)
      fire()
    }, CLASSIFY_DEBOUNCE_MS)
  )
}

/** Forget this draft's ask: the box was emptied, or the draft deleted. Best
    effort — the server's TTL is the guarantee and a 404 from an older server
    means nothing was held. */
export function cancelClassify(settings: ServerSettings, id: string): void {
  clearClassifyTimer(id)
  setProjectSuggestion(id, null)
  void api<{ ok: boolean }>(settings, `/api/classify/${encodeURIComponent(id)}`, { method: "DELETE" }).catch(() => {})
}
