/* A thread's plan as the server keeps it (`GET /api/sessions/:id/plan`, feature
   `planBoard`): the task it lives on, its prose and its todos. The composer's
   checklist reading prefers it whenever a thread has one — that is the plan a
   person follows on the board and a restarted thread picks back up — and falls
   back to the transcript's own list (a runtime's todo tool, or ACP's plan) when
   the thread has no board plan yet. */
import { useQueryClient } from "@tanstack/react-query"

import { scope, sessionPlanKey } from "./keys"
import { useApiQuery } from "./helpers"
import { useFeature } from "./surfaces"
import { useServer } from "@/lib/server-context"

export interface PlanTodo {
  id: string
  text: string
  status: "pending" | "in_progress" | "completed"
}

export interface ThreadPlan {
  task: { id: string; key: string; title: string; status: string } | null
  markdown: string
  todos: PlanTodo[]
  rev: string
  progress: { done: number; total: number }
}

/** A thread's board plan. Off for a draft (no session row yet) or a server
    without `planBoard`; a thread that has never written a plan answers
    `{task: null, todos: []}` — the reading falls back to the transcript's list. */
export function useThreadPlan(sessionId: string, enabled: boolean): { plan: ThreadPlan | undefined; pending: boolean } {
  const settings = useServer()
  const offered = useFeature("planBoard")
  const query = useApiQuery<ThreadPlan>(
    sessionPlanKey(settings, sessionId),
    `/api/sessions/${sessionId}/plan`,
    { enabled: enabled && offered, staleTime: 5_000, retry: false }
  )
  return { plan: query.data, pending: query.isPending }
}

/** Refetch every plan an event says moved — a board write can land on any
    thread's plan, and only the threads mounted have one to read. */
export function useRefreshPlans() {
  const settings = useServer()
  const qc = useQueryClient()
  return () => {
    void qc.invalidateQueries({ queryKey: scope(settings).concat(["plan"]) })
  }
}
