/* ── The landing page ──
   `/` with no thread open, and it *is* a new-thread page: the same centred
   welcome and the same composer an empty thread has always drawn, because they
   are the same component. Every "New thread" gesture mints a draft thread of
   its own instead (`actions.startThreadIn`); this is what the dock lands on
   when the last tab closes, and the thread it starts begins to exist when it is
   sent.

   The draft is minted on arrival and forgotten on the way out if nothing was
   sent. That is the whole trick: a draft is a client-side row with a real id
   and no server behind it (`actions.newDraftThread`), so the composer gets a
   session to be keyed by — its text, its pastes, its attachments, its project
   and tool pickers all work — while the harness stays told nothing. No list
   draws it (`isListed`), which is what makes minting one per visit harmless.

   The page is a stack of three things and nothing else: the greeting, the box,
   and one strip of everything else the tab can open (`landing-actions.tsx`,
   under it). The greeting earns its mark on a page somebody arrives at rather
   than a thread they are already in, and the strip is one surface instead of a
   row of floating chips — but neither is a second subject competing with the
   composer.

   What was here before and is not coming back: a headline and a paragraph
   pitching the product to someone who has already connected a server; a band of
   four counts that were inventory rather than news; six feature cards whose
   whole function was to navigate to Settings; a 720px hero of glows and dot
   grid; and — briefly — a bespoke input that copied the composer's shape
   without its shelf, its scope row or any of its pickers. */
import * as React from "react"
import { useNavigate, useSearchParams } from "react-router"

import { LandingActions } from "@/components/landing/landing-actions"
import { LandingConsoleContext, type LandingConsole } from "@/components/landing/landing-console"
import { LandingSetup } from "@/components/landing/landing-setup"
import { useSetupState } from "@/lib/agent-setup"
import { LandingSkeleton } from "@/components/landing/landing-skeleton"
import { ThreadDock } from "@/components/workspace/thread-dock"
import type { Actions } from "@/lib/actions"
import { useAllProjects, useProfilesOn } from "@/lib/queries/catalog"
import { ThreadServerProvider, useServer } from "@/lib/server-context"
import { serverById } from "@/lib/settings"
import { PageFrame } from "@/components/page-primitives"
import { threadPath } from "@/lib/router"
import { useSessionMeta } from "@/lib/store"
import { endVoiceCall } from "@/lib/voice-call"
import { emptyDefaults, loadThreadDefaults, resolveThreadStart } from "@/lib/thread-defaults"
import type { SettingsSectionId } from "@/components/settings/sections"

export function LandingPage({
  loading,
  ready,
  actions,
  onOpenSettings,
}: {
  loading: boolean
  ready: boolean
  actions: Actions
  onOpenSettings: (section?: SettingsSectionId) => void
}) {
  const setupState = useSetupState()

  if (loading) return <LandingSkeleton />
  if (!ready) {
    /* Nothing can run yet, so there is no composer to draw: the page is the
       steps standing in the way. Its own container, because the setup list is
       a document to read and the composer below is a box to be centred. */
    return (
      <PageFrame width="full">
        <LandingSetup
          state={setupState}
          onOpenProjects={() => onOpenSettings("projects")}
          onOpenProfiles={() => onOpenSettings("profiles")}
        />
      </PageFrame>
    )
  }
  /* A component of its own, and this is the only reason: the draft-minting
     effect must not exist until there is a project to mint against, and hooks
     cannot be skipped. Mounting it behind the two gates above says that once,
     structurally, instead of every hook below re-stating it as a guard. */
  return <LandingComposer actions={actions} />
}

function LandingComposer({ actions }: { actions: Actions }) {
  /* Every connected server's projects: the remembered project may live on
     any of them (picking another server's project in the scope row remembers
     it), and the console has to open where the reader last chose. */
  const projects = useAllProjects()
  const navigate = useNavigate()
  /* Which project this console's thread starts in, when the console was
     reached by a deep link that aims one (`?project=`, `landingPath`). A
     search param and not a remembered default, because aiming one console is
     not a statement about every thread you start after it — and it is only the
     *starting* project either way: the composer's own scope row moves it. */
  const wantedProject = useSearchParams()[0].get("project")
  /* Read once, on arrival. Picking a project in the scope row writes this same
     default (`saveThreadDefaults`), and the next projects-cache refresh (every
     agent or model pick publishes one) would re-run the memo below with the
     *new* value, change `projectId`, and so re-mint the draft — a new session
     id, an empty composer, and the pick that caused it lost with the old row.
     The remembered project is where the console starts, not where it follows. */
  const [rememberedProject] = React.useState(() => loadThreadDefaults().projectId)
  const projectId = React.useMemo(
    () =>
      projects.find((p) => p.id === wantedProject)?.id ??
      projects.find((p) => p.id === rememberedProject)?.id ??
      projects[0]?.id,
    [projects, wantedProject, rememberedProject]
  )
  /* The draft resolves against its project's own server's profiles — a
     profile id means nothing on another server. Read here, not from the
     cache, so another server's list is fetched when nothing else has. */
  const primary = useServer()
  const project = projects.find((p) => p.id === projectId)
  const profiles = useProfilesOn(serverById(project?.serverId) ?? primary)
  const profilesReady = profiles.length > 0

  /* A thread that has been sent is not this page's to forget. The send is what
     unmounts this component (`beforeSend` navigates), and it navigates *before*
     `actions.send` runs — so at cleanup the row is still flagged a draft and
     dropping it would delete the thread out from under the POST that was about
     to create it. A ref and not state: nothing renders differently, and the
     cleanup has to see the answer in the same tick it was written. */
  const sent = React.useRef(false)

  /* One draft per visit to the front door, dropped on the way out unless it was
     sent — `deleteThread` on a draft is a dispatch and no request at all
     (lib/actions.ts). Re-run on a change of project rather than re-pointing the
     existing draft: arriving from another project's + is a deliberate re-aim,
     and each id keeps its own composer text either way.

     Before paint (`useLayoutEffect`): the grid centres whatever is in the
     middle row, so a first frame with the welcome and no composer under it
     centres the welcome and then jerks it upward when the box arrives. */
  const [sessionId, setSessionId] = React.useState("")
  React.useLayoutEffect(() => {
    if (!project) return
    /* The console's own project — the deep-linked one, else the remembered
       one, else the first — resolved against *that project's* start defaults,
       so the composer below draws the same agent and model ⌘N would open on. */
    const start = resolveThreadStart(project.defaults ?? emptyDefaults(), profiles)
    if (!start) return
    const id = actions.newDraftThread({ project, ...start })
    setSessionId(id)
    return () => {
      if (!sent.current) void actions.deleteThread(id)
    }
    // `projects`/`profiles` are query-cache arrays and change identity on every
    // refresh; what this depends on is which project it is minting against, and
    // whether that project's server has answered with its profiles yet.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, profilesReady, actions])

  const meta = useSessionMeta(sessionId)

  /* Voice mode is the composer's own (its bar rides beside the pill). A first
     message *spoken* reaches `actions.send` without the box's `beforeSend`, so
     nothing has navigated: the draft simply stops being one. That is a send
     like any other — mark it, so the cleanup below does not delete the thread
     it created, and open it, which is where the conversation is drawn. */
  const created = !!meta && !meta.draft
  React.useEffect(() => {
    if (!sessionId || !created || sent.current) return
    sent.current = true
    void navigate(threadPath(sessionId))
  }, [created, sessionId, navigate])

  /* The call goes with this console's draft — except on the way out of a send,
     where the thread view mounting in that same commit takes it over.
     `useVoiceCallLifetime` cannot be the one tying them: it counts mounted
     views of the thread, and the count would reach zero in the frame between
     this page unmounting and that one mounting, ending a call mid-send. */
  React.useEffect(() => {
    const id = sessionId
    return () => {
      if (!sent.current) endVoiceCall(id)
    }
  }, [sessionId])

  /* The thread dock is what makes the panels (Source Control, a shell, the
     preview) reachable before a first message: the + over the transcript is the
     same one every thread has. The centring, the welcome and the composer are
     the empty thread's own (`ThreadView`); this page only supplies what makes
     it a console (`landing-console.ts`). */
  const landing = React.useMemo<LandingConsole>(
    () => ({
      strip: <LandingActions projects={projects} />,
      /* Awaited after the words have been taken and before the send, so the
         route changes while `actions.send` is still in flight — the order
         `startThread` has always used: the thread is already spawning while
         its transcript is opening. `sent` first, because the navigation is
         what runs the cleanup that would otherwise throw this draft away
         mid-send. */
      beforeSend: async () => {
        sent.current = true
        void navigate(threadPath(sessionId))
        return true
      },
    }),
    [projects, navigate, sessionId]
  )

  if (!sessionId) return null
  return (
    <LandingConsoleContext.Provider value={landing}>
      <ThreadServerProvider sessionId={sessionId}>
        <ThreadDock key={sessionId} sessionId={sessionId} actions={actions} />
      </ThreadServerProvider>
    </LandingConsoleContext.Provider>
  )
}
