/* What can happen to a thread that already exists: naming it, moving it to
   Trash and back, purging it, rolling it back and branching it.

   Split out of the one 1500-line `useActions` memo; see `lib/actions.ts`. */

import { uuid } from "../uuid"
import { api, threadNotifies, type AskProfiles } from "../settings"
import { forgetDraft, patchDraft } from "../draft-sessions"
import { cancelPrewarm } from "../prewarm"
import { postJson, type ActionsCore } from "./core"

export function lifecycleActions(core: ActionsCore) {
  const { dispatch, getState, threads, recordError, refreshSessions, reconnectThread, serverOf } = core
  /* The server a draft is stored under: the one it will be created on. */
  const draftServerId = (sessionId: string) => serverOf(sessionId).id

  return {
    /** Name a thread by hand.
     *
     * A draft has no server row, so its name lives in the store until the
     * first message carries it into `POST /api/sessions` — which is why the
     * create call sends the title at all. For a started thread the server is
     * asked first and the store follows its answer, because the server is
     * what trims and caps it and a row saying something else is a list that
     * disagrees with the thread it names. */
    async renameThread(sessionId: string, title: string) {
      const next = title.trim()
      if (!next) return
      // Unknown reads as a draft too — see `deleteThread`.
      const known = getState().sessions.find((s) => s.id === sessionId)
      if (!known || known.draft) {
        dispatch({ type: "rename-session", id: sessionId, title: next })
        patchDraft(draftServerId(sessionId), sessionId, { title: next })
        return
      }
      const { title: named } = await api<{ title: string }>(
        serverOf(sessionId),
        `/api/sessions/${sessionId}`,
        { method: "PATCH", body: JSON.stringify({ title: next }) }
      )
      dispatch({ type: "rename-session", id: sessionId, title: named })
    },

    /** Pin a thread to the top of the sidebar, or take the pin back.
     *
     * The server owns it (`sessions.pinned_at`), so the pin follows the thread
     * to every device; the store is moved with the answer rather than by a
     * list refetch, which is the same bargain `renameThread` makes. A draft has
     * no row to pin — it is not in any list either (`isListed`), so there is
     * nothing to do. */
    async togglePin(sessionId: string) {
      const session = getState().sessions.find((s) => s.id === sessionId)
      if (!session || session.draft) return
      const { pinnedAt } = await api<{ pinnedAt: number | null }>(
        serverOf(sessionId),
        `/api/sessions/${sessionId}`,
        { method: "PATCH", body: JSON.stringify({ pinned: !session.pinnedAt }) }
      )
      dispatch({ type: "pin-session", id: sessionId, pinnedAt })
    },

    /** Hide a thread from the sidebar's default list, or show it again.
     *
     * Server-owned like a pin (`sessions.hidden_at`) and moved in the store with
     * the answer. Hiding is not deleting: the thread keeps running and the
     * sidebar's "Hidden" filter lists it. */
    async toggleHidden(sessionId: string) {
      const session = getState().sessions.find((s) => s.id === sessionId)
      if (!session || session.draft) return
      const { hiddenAt } = await api<{ hiddenAt: number | null }>(
        serverOf(sessionId),
        `/api/sessions/${sessionId}`,
        { method: "PATCH", body: JSON.stringify({ hidden: !session.hiddenAt }) }
      )
      dispatch({ type: "hide-session", id: sessionId, hiddenAt })
    },

    /** Close a thread, or reopen it. Server-owned like a pin (`sessions.
     * closed_at`): closing stops the process and takes the thread out of the
     * open lists without trashing it — the `closed` tag derives from the
     * timestamp. The server refuses while a turn runs; the caller says why. */
    async toggleClosed(sessionId: string) {
      const session = getState().sessions.find((s) => s.id === sessionId)
      if (!session || session.draft) return
      const { closedAt } = await api<{ closedAt: number | null }>(
        serverOf(sessionId),
        `/api/sessions/${sessionId}`,
        { method: "PATCH", body: JSON.stringify({ closed: !session.closedAt }) }
      )
      dispatch({ type: "close-session", id: sessionId, closedAt })
    },

    /** Replace a thread's stored tags. The server answers the effective set
     * (stored plus derived), and the store takes it whole — a tag toggled
     * here is drawn before the next list read, like a pin. */
    async setThreadTags(sessionId: string, tagIds: string[]) {
      const session = getState().sessions.find((s) => s.id === sessionId)
      if (!session || session.draft) return
      const { tagIds: effective } = await api<{ tagIds: string[] }>(
        serverOf(sessionId),
        `/api/sessions/${sessionId}`,
        { method: "PATCH", body: JSON.stringify({ tags: tagIds }) }
      )
      dispatch({ type: "tags-session", id: sessionId, tagIds: effective })
    },

    /** Turn a thread's notifications off, or back on.
     *
     * Server-owned (`sessions.notify`) and moved in the store with the answer.
     * The toggle flips what the reader sees now — a hidden thread with no choice
     * made reads as muted — and stores it as an explicit choice. */
    async toggleNotify(sessionId: string) {
      const session = getState().sessions.find((s) => s.id === sessionId)
      if (!session || session.draft) return
      const { notify } = await api<{ notify: boolean | null }>(
        serverOf(sessionId),
        `/api/sessions/${sessionId}`,
        { method: "PATCH", body: JSON.stringify({ notify: !threadNotifies(session) }) }
      )
      dispatch({ type: "notify-session", id: sessionId, notify })
    },

    /** Choose which profile and model this thread's `agent` tool uses per
     * agent. Read by the server at ask time, so it is not a spawn input and
     * never stages: the answer moves the store, the way a pin does. */
    async setAskProfiles(sessionId: string, askProfiles: AskProfiles) {
      const session = getState().sessions.find((s) => s.id === sessionId)
      if (!session || session.draft) return
      const res = await api<{ askProfiles: AskProfiles }>(serverOf(sessionId), `/api/sessions/${sessionId}`, {
        method: "PATCH",
        body: JSON.stringify({ askProfiles }),
      })
      dispatch({ type: "ask-profiles-session", id: sessionId, askProfiles: res.askProfiles })
    },

    /** Remove an isolated thread's git worktree (the branch is kept). The
        server refuses uncommitted work unless `force`, naming what would be
        lost — the caller shows that and asks again. */
    async removeWorktree(sessionId: string, force = false) {
      const server = serverOf(sessionId)
      await api(server, `/api/sessions/${sessionId}/worktree${force ? "?force=1" : ""}`, {
        method: "DELETE",
      })
      await refreshSessions(server)
    },

    /** Reversible: the agent process dies, the thread moves to Trash.
        A draft has neither, and nothing to be restored from — closing it just
        forgets it. */
    async deleteThread(sessionId: string) {
      /* A row the store does not know is not a row the *server* knows either —
         and it is reached: `getState` is the last *committed* state (the ref is
         written in a layout effect), so a draft minted and dropped inside one
         commit — the landing console's own layout effect, which mints on mount
         and forgets on the cleanup right behind it — is invisible here. It used
         to fall through to the DELETE, which 404s on an id the server was never
         told about. Same guard `togglePin` makes. */
      const session = getState().sessions.find((s) => s.id === sessionId)
      if (!session || session.draft) {
        const server = serverOf(sessionId)
        dispatch({ type: "drop-draft-session", id: sessionId })
        forgetDraft(server.id, sessionId)
        /* Unconditional and unknown-inclusive: the branch above is exactly the
           set of ids a prewarm could be holding, and asking about one the
           server never warmed is a 404 nobody reads. */
        cancelPrewarm(server, sessionId)
        return
      }
      const server = serverOf(sessionId)
      threads.destroy(sessionId)
      await api(server, `/api/sessions/${sessionId}`, { method: "DELETE" })
      await refreshSessions(server)
    },

    /** The same, for several at once — a project's list, where deleting the
        threads one row at a time is the operation nobody wants to perform
        twenty times. Sequential, because each DELETE stops a process, and one
        refresh at the end: the session list is the same read however many
        rows moved, and a refresh per thread would have them racing. A failure
        part way leaves the threads it already deleted deleted, which is what
        the caller's error report has to say. */
    async deleteThreads(sessionIds: string[]) {
      const drafts = new Set(
        getState()
          .sessions.filter((s) => s.draft)
          .map((s) => s.id)
      )
      const touched = new Map<string, ReturnType<typeof serverOf>>()
      try {
        for (const id of sessionIds) {
          const server = serverOf(id)
          if (drafts.has(id)) {
            dispatch({ type: "drop-draft-session", id })
            forgetDraft(server.id, id)
            cancelPrewarm(server, id)
            continue
          }
          threads.destroy(id)
          touched.set(server.id, server)
          await api(server, `/api/sessions/${id}`, { method: "DELETE" })
        }
      } finally {
        /* One refresh per server the deletes reached — the session list is the
           same read however many rows moved on it. */
        await Promise.all([...touched.values()].map((server) => refreshSessions(server)))
      }
    },

    /** Back out of Trash. The thread returns process-less; opening it revives. */
    async restoreThread(sessionId: string) {
      const server = serverOf(sessionId)
      await api(server, `/api/sessions/${sessionId}/restore`, { method: "POST" })
      await refreshSessions(server)
    },

    /** The irreversible one — after this only the agent's own store has it. */
    async purgeThread(sessionId: string) {
      const server = serverOf(sessionId)
      if (getState().sessions.find((s) => s.id === sessionId)?.draft) {
        dispatch({ type: "drop-draft-session", id: sessionId })
        forgetDraft(server.id, sessionId)
        cancelPrewarm(server, sessionId)
        return
      }
      threads.destroy(sessionId)
      await api(server, `/api/sessions/${sessionId}?purge=1`, { method: "DELETE" })
      await refreshSessions(server)
    },

    /**
     * Roll the thread back to before `turnId`, discarding that turn and
     * everything after it. The server does fork, restore, respawn and
     * journal truncation in one call, so a tab closing mid-rewind cannot leave a
     * half-rewound thread — and the journal ends up cut at the turn, its seq
     * counter restarting there, so the caller reattaches from 0 exactly as it
     * does after a non-live config change (see `changeThreadConfig` in `config.ts`).
     *
     * - `conversation` = fork the agent session at the previous turn's last
     *   message and respawn onto it. Needs the agent's rewind door
     *   (`rewindVia`), otherwise the server answers 400.
     * - `files` = restore the worktree to the turn's start tree, leaving the
     *   transcript whole. Needs a file snapshot (404 without one).
     * - `both` = the usual pick: cut the conversation AND restore the files.
     *
     * Refusals land in the thread, next to the turn that asked: a running
     * turn is a 409 (cancel it first), a workflow step cannot be rewound at
     * all, and an unknown turn is a 404.
     */
    async rewindThread(
      sessionId: string,
      turnId: string,
      scope: "conversation" | "files" | "both"
    ): Promise<void> {
      const server = serverOf(sessionId)
      const conn = threads.for(sessionId)
      const attached = conn.live?.connected === true
      let announced = false
      try {
        const reply = await postJson<{ announced?: boolean }>(server, `/api/sessions/${sessionId}/rewind`, { turnId, scope })
        announced = reply.announced === true
      } catch (error) {
        recordError(sessionId, error, "Couldn't rewind this thread")
        throw error
      }
      const listed = await refreshSessions(server)
      /* Every attached device is told to rebuild (`restart`), this one with
         them; driving a second reattach from here would close the socket the
         first is opening. Read off the answer, so an older server that says
         nothing still gets the reattach below. */
      if (announced && attached && conn.live) return
      /* The journal was cut under this device, so the saved cursor is
         past the end of a log that has just started again — drop the socket
         and the cursor with it, exactly as the respawn tail above does, and
         rebuild from 0. */
      conn.forgetJournal()
      conn.markReviving()
      try {
        const rewound = listed.find((session) => session.id === sessionId)
        if (rewound) await conn.open(rewound, { revive: true })
        else await reconnectThread(sessionId)
      } catch (error) {
        recordError(sessionId, error, "Rewound, but the thread couldn't be reopened — revive it")
        throw error
      }
    },

    /** The person's own `agent` call: launch a one-step run on this thread
        without the thread's agent deciding to (feature `directAsk`). Naming
        `agent` and `profile` makes it an ask of that pair — the thread's "Ask
        agents" choice for the agent still wins — and naming neither runs it as
        a subagent on the thread's own pair. The child is drawn under the
        thread like any ask, and its answer reaches the thread's agent as a
        <task-notification>. A refusal is recorded into the thread and
        rethrown, so the caller only clears its busy state. */
    async askAgent(
      sessionId: string,
      body: { prompt: string; agent?: string; profile?: string; description?: string }
    ): Promise<void> {
      try {
        await postJson(serverOf(sessionId), `/api/sessions/${sessionId}/steps`, body)
      } catch (error) {
        recordError(sessionId, error, body.agent ? `Couldn't ask ${body.agent}` : "Couldn't start the subagent")
        throw error
      }
    },

    /** Branch the thread at a turn. The server cuts the conversation at that
        turn's own last message, loads the fork into a brand-new thread and
        leaves the parent exactly as it is — same process, same journal, same
        socket — so unlike a rewind there is no revive, no reattach and no
        cursor to drop. The id is minted here for the same reason
        `createSession` mints one: the route and the row exist before the
        round trip, and the caller can navigate on the answer. */
    async forkThread(sessionId: string, turnId: string): Promise<string> {
      const id = uuid()
      /* A branch is made where its parent lives — and lives there after. */
      const server = serverOf(sessionId)
      try {
        await postJson(server, `/api/sessions/${sessionId}/fork`, { turnId, id })
      } catch (error) {
        recordError(sessionId, error, "Couldn't fork this thread")
        throw error
      }
      const listed = await refreshSessions(server)
      const forked = listed.find((session) => session.id === id)
      if (!forked) {
        throw new Error("The branch was created but never listed — reopen it from the sidebar.")
      }
      await threads.for(id).open(forked)
      return id
    },
  }
}
