/*
 * The template gallery: each a definition installed as a draft on the owner
 * the installer picks (project, profile, agent). Nothing runs until it is
 * published and activated; a webhook trigger also needs its credential minted.
 * Every definition here must validate (`test/signals/templates.test.ts`).
 */
import { DEFINITION_SCHEMA_VERSION, type SignalDefinition } from "./types.js";
import type { Scenario } from "./scenarios.js";
import { SDR_TEMPLATES } from "./templates-sdr.js";
import { withSections } from "./templates-sections.js";

export type SignalTemplate = {
  slug: string;
  name: string;
  description: string;
  /** Gallery section: what kind of work it automates. */
  category: TemplateCategory;
  /** Markdown for the About tab: what it does and what to set up. */
  details: string;
  /** What has to exist before it works, in words the gallery shows. */
  setup: string[];
  definition: SignalDefinition;
  settings?: Record<string, unknown>;
  /**
   * Trigger ids whose secret install must ask for and store (the sender
   * generates it — Zoom's webhook Secret Token, a GitHub webhook secret).
   * The New signal dialog prompts for each listed trigger that is an hmac
   * webhook; the value is supplied to the trigger's stored credential at
   * install and never enters the definition. Absent: nothing is asked.
   */
  askSecrets?: string[];
  /**
   * Other templates this one runs as subflows. Install brings along the ones
   * the workspace does not have yet, on the same project and with their own
   * default settings, so a flow split across several signals arrives whole.
   */
  requires?: string[];
  /**
   * Scenarios installed with the signal (signal_simulations): what its
   * Simulate panel offers from the first open. Every one runs to the end its
   * description names (`test/signals/template-scenarios.test.ts`).
   */
  scenarios?: Scenario[];
};

export type TemplateCategory = "code" | "agents" | "board" | "ops" | "inbox" | "personal" | "sales";

/** A template and everything it requires, each once, the template itself first. */
export function templateClosure(slug: string, all: SignalTemplate[] = SIGNAL_TEMPLATES): SignalTemplate[] {
  const out: SignalTemplate[] = [];
  const queue = [slug];
  while (queue.length > 0) {
    const next = queue.shift()!;
    if (out.some((t) => t.slug === next)) continue;
    const template = all.find((t) => t.slug === next);
    if (!template) continue;
    out.push(template);
    queue.push(...(template.requires ?? []));
  }
  return out;
}

/** The steps of a template in words, in order, for the gallery: each node's name and its `notes`. */
export function templateSteps(t: SignalTemplate): Array<{ name: string; type: string; notes: string }> {
  return t.definition.nodes.filter((n) => n.type !== "note").map((n) => ({ name: n.name ?? n.type, type: n.type, notes: n.notes ?? "" }));
}

const VERDICT_SCHEMA = {
  type: "object",
  properties: {
    verdict: { type: "string", enum: ["approve", "changes", "comment"] },
    summary: { type: "string" },
  },
  required: ["verdict", "summary"],
};

/**
 * PR review: GitHub calls the webhook when a pull request opens or moves. The
 * run reviews it, posts nothing itself (the agent does, with its tools), then
 * waits for new commits to review again; closing the PR ends the run.
 */
const PR_REVIEW: SignalTemplate = {
  slug: "pr-review",
  name: "PR review",
  category: "code",
  description: "Review every pull request when it opens, again on each push, until it closes.",
  details: [
    "Reviews a pull request in its own thread and keeps that thread for the PR's life: each push is reviewed in the same conversation.",
    "",
    "**Set up**: publish, mint the trigger's HMAC secret, then add a GitHub webhook (content type JSON, events *Pull requests*) pointing at the trigger URL with that secret.",
  ].join("\n"),
  setup: ["A GitHub MCP server linked to the signal (or `gh` on the agent's PATH)", "A GitHub webhook with the trigger's HMAC secret"],
  askSecrets: ["github"],
  definition: {
    schemaVersion: DEFINITION_SCHEMA_VERSION,
    triggers: [
      {
        id: "github",
        type: "webhook",
        auth: "hmac",
        secretPrompt: { label: "GitHub webhook secret", hint: "Any long random string you invent here — then paste the same value into the GitHub webhook's Secret field. Leave empty to mint one later on the Triggers tab." },
        subject: { type: "pr", id: "{{body.repository.full_name}}#{{body.pull_request.number}}" },
        input: "={ repo: body.repository.full_name, number: body.pull_request.number, title: body.pull_request.title, action: body.action, head: body.pull_request.head.sha }",
        onExisting: "signal",
      },
    ],
    interrupts: [{ id: "closed", event: "webhook.github", when: "event.action == \"closed\"", action: "cancel" }],
    nodes: [
      {
        id: "review",
        type: "agent.run",
        name: "Review",
        notes: "Reads the diff and the code around it, posts a review on the PR and answers with a verdict.",
        config: {
          thread: "run",
          prompt: "Review the pull request in Context: read its diff and the code around it, then post your review on the PR. Answer with your verdict.",
          context: "={ repo: input.repo, number: input.number, title: input.title, head: input.head }",
          schema: VERDICT_SCHEMA,
        },
      },
      { id: "wait", type: "wait.event", name: "Wait for a push", notes: "Parks the run until GitHub reports the next change to this PR.", config: { event: "webhook.github" } },
      {
        id: "pushed",
        type: "if",
        name: "New commits?",
        notes: "Only a push (synchronize) is worth a second review; anything else goes back to waiting.",
        config: { condition: "event.action == \"synchronize\"" },
      },
      {
        id: "again",
        type: "agent.run",
        name: "Review again",
        notes: "Reviews what changed since the last review, in the same thread, and posts a follow-up.",
        config: {
          thread: "run",
          prompt: "New commits were pushed to the pull request. Review what changed since your last review and post a follow-up. Answer with your verdict.",
          context: "={ head: event.pull_request.head.sha }",
          schema: VERDICT_SCHEMA,
        },
      },
      { id: "failed", type: "notify", name: "Tell me", notes: "Notifies you when a review turn fails, with the error.", config: { level: "error", title: "PR review failed", body: "{{subject.id}}: {{last.error}}" } },
    ],
    edges: [
      { id: "e1", source: "review", sourcePort: "completed", target: "wait" },
      { id: "e2", source: "review", sourcePort: "failed", target: "failed" },
      { id: "e3", source: "wait", target: "pushed" },
      { id: "e4", source: "pushed", sourcePort: "true", target: "again" },
      { id: "e5", source: "pushed", sourcePort: "false", target: "wait" },
      { id: "e6", source: "again", sourcePort: "completed", target: "wait" },
      { id: "e7", source: "again", sourcePort: "failed", target: "failed" },
    ],
  },
};

/**
 * Bug triage: a new issue is classified on the decision lane; a real bug gets
 * a fix attempt, and a person approves before the agent opens the PR.
 */
const BUG_TRIAGE: SignalTemplate = {
  slug: "bug-triage",
  name: "Bug triage",
  category: "code",
  description: "Classify each new issue; try a fix for real bugs and ask before opening the PR.",
  details: [
    "Runs when GitHub reports a new issue. The decision model sorts it; a bug gets a fix attempt on a branch, and nothing is pushed until you approve it on the Asks tab.",
    "",
    "**Handles**: edits and comments are ignored; closing the issue cancels the run at any step; an approval left for 3 days expires without pushing; a failed fix or PR step notifies you with the error.",
    "",
    "**Set up**: publish, mint the trigger's HMAC secret, add a GitHub webhook for *Issues*. Pick a decision model in Settings > Models.",
  ].join("\n"),
  setup: ["A decision model (Settings > Models)", "A GitHub webhook for Issues with the trigger's HMAC secret"],
  askSecrets: ["github"],
  definition: {
    schemaVersion: DEFINITION_SCHEMA_VERSION,
    triggers: [
      {
        id: "github",
        type: "webhook",
        auth: "hmac",
        secretPrompt: { label: "GitHub webhook secret", hint: "Any long random string you invent here — then paste the same value into the GitHub webhook's Secret field. Leave empty to mint one later on the Triggers tab." },
        subject: { type: "issue", id: "{{body.repository.full_name}}#{{body.issue.number}}" },
        input: "={ repo: body.repository.full_name, number: body.issue.number, title: body.issue.title, body: body.issue.body, action: body.action }",
        onExisting: "signal",
      },
    ],
    interrupts: [{ id: "closed", event: "webhook.github", when: "event.action == \"closed\"", action: "cancel" }],
    nodes: [
      { id: "opened", type: "if", name: "Opened?", notes: "Ignores edits, labels and comments: only a newly opened issue is triaged.", config: { condition: "input.action == \"opened\"" } },
      {
        id: "classify",
        type: "ai.classify",
        name: "What is it?",
        notes: "The decision model sorts the issue into bug, feature or question.",
        config: {
          state: "={ title: input.title, body: input.body }",
          questions: [
            {
              id: "kind",
              type: "choice",
              question: "What kind of issue is this?",
              options: [
                { value: "bug", description: "Something that worked or should work is broken" },
                { value: "feature", description: "A request for new behaviour" },
                { value: "question", description: "A usage question or support request" },
              ],
            },
          ],
        },
      },
      {
        id: "route",
        type: "switch",
        name: "Route",
        notes: "Bugs go on to a fix attempt; features and questions end here.",
        config: { value: "last.kind.value", cases: [{ port: "bug", label: "bug", equals: "bug" }] },
      },
      {
        id: "fix",
        type: "agent.run",
        name: "Try a fix",
        notes: "Reproduces the bug, fixes it on a branch and commits, without pushing.",
        config: {
          thread: "run",
          prompt: "Reproduce the bug described in Context, fix it on a new branch and commit. Do not push or open a pull request yet. Answer with a summary of the cause and the fix.",
          context: "={ repo: input.repo, number: input.number, title: input.title, body: input.body }",
        },
      },
      {
        id: "approve",
        type: "ask",
        name: "Open the PR?",
        notes: "Waits on the Asks tab for you to approve or reject the fix.",
        config: { kind: "approval", title: "{{subject.id}}: open the fix PR?", body: "{{last.text}}", timeoutMinutes: 4320 },
      },
      {
        id: "pr",
        type: "agent.run",
        name: "Open the PR",
        notes: "Pushes the branch and opens a pull request linking the issue.",
        config: { thread: "run", prompt: "Push your branch and open a pull request for the fix, linking the issue. Answer with the PR URL." },
      },
      { id: "opened-pr", type: "notify", name: "Report the PR", notes: "Tells you the fix PR is open, with its URL.", config: { level: "info", title: "Fix PR opened for {{subject.id}}", body: "{{last.text}}" } },
      { id: "expired", type: "notify", name: "Approval expired", notes: "Three days without an answer: the branch stays local, nothing is pushed.", config: { level: "warn", title: "Fix for {{subject.id}} was never approved", body: "The branch is committed locally and was not pushed." } },
      { id: "done", type: "end", name: "Done", notes: "Ends the run.", config: {} },
    ],
    edges: [
      { id: "e1", source: "opened", sourcePort: "true", target: "classify" },
      { id: "e2", source: "opened", sourcePort: "false", target: "done" },
      { id: "e3", source: "classify", target: "route" },
      { id: "e4", source: "route", sourcePort: "bug", target: "fix" },
      { id: "e5", source: "route", sourcePort: "default", target: "done" },
      { id: "e6", source: "fix", sourcePort: "completed", target: "approve" },
      { id: "e7", source: "approve", sourcePort: "approve", target: "pr" },
      { id: "e8", source: "approve", sourcePort: "reject", target: "done" },
      { id: "e9", source: "approve", sourcePort: "timeout", target: "expired" },
      { id: "e10", source: "pr", sourcePort: "completed", target: "opened-pr" },
    ],
  },
};

/**
 * Inbox reply: poll a mail MCP server for unread threads; each one that needs
 * an answer gets a draft, and a person approves before it is sent.
 */
const INBOX_REPLY: SignalTemplate = {
  slug: "inbox-reply",
  name: "Inbox reply",
  category: "inbox",
  description: "Poll the inbox, draft replies to what needs one, send after you approve.",
  details: [
    "Every 10 minutes asks a mail MCP server for unread threads. Each thread is one run: the decision model says whether it needs a reply, the agent drafts one, and it is sent only when you approve it.",
    "",
    "**Handles**: a thread you read or answer yourself leaves the unread list and cancels its run; a draft unapproved for 24 hours is dropped; a thread that changes again restarts with the new message; a failed send notifies you.",
    "",
    "**Set up**: a mail MCP server in the library named in settings (`mailServer`, default `gmail`) with a search tool and a send tool; adjust the tool names in the poll trigger and the send step to the server's.",
  ].join("\n"),
  setup: ["A mail MCP server in the library (Settings > MCP servers)", "A decision model (Settings > Models)"],
  settings: { mailServer: "gmail" },
  definition: {
    schemaVersion: DEFINITION_SCHEMA_VERSION,
    triggers: [
      {
        id: "inbox",
        type: "poll",
        everyMinutes: 10,
        source: { server: "{{settings.mailServer}}", tool: "search_threads", args: { query: "is:unread in:inbox" } },
        items: "result.threads",
        subject: { type: "mail", id: "{{item.id}}" },
        revision: "item.historyId",
        signalMissing: true,
      },
    ],
    interrupts: [{ id: "read", event: "subject.missing", action: "cancel" }],
    settingsSchema: { type: "object", properties: { mailServer: { type: "string" } }, required: ["mailServer"] },
    nodes: [
      {
        id: "needs",
        type: "ai.classify",
        name: "Needs a reply?",
        notes: "Scores whether the thread needs a personal reply from you.",
        config: {
          state: "={ from: input.from, subject: input.subject, snippet: input.snippet }",
          questions: [{ id: "reply", type: "noul", question: "Does this message need a personal reply from me?", threshold: 0.6 }],
        },
      },
      { id: "gate", type: "if", name: "Reply?", notes: "Threads under the threshold end here untouched.", config: { condition: "last.reply.flag" } },
      {
        id: "draft",
        type: "agent.run",
        name: "Draft",
        notes: "Drafts a short reply in your voice.",
        config: {
          thread: "run",
          prompt: "Draft a reply to the mail thread in Context, in my voice: short and specific. Answer with the reply body only.",
          context: "={ thread: input }",
          schema: { type: "object", properties: { body: { type: "string" } }, required: ["body"] },
        },
      },
      {
        id: "approve",
        type: "ask",
        name: "Send it?",
        notes: "Shows you the draft; nothing is sent until you approve.",
        config: { kind: "approval", title: "{{input.subject}}", body: "{{last.object.body}}", timeoutMinutes: 1440 },
      },
      {
        id: "send",
        type: "tool",
        name: "Send",
        notes: "Sends the approved reply through the mail server.",
        config: {
          server: "{{settings.mailServer}}",
          tool: "send_reply",
          args: { threadId: "=subject.id", body: "=nodes.draft.object.body" },
          sideEffect: true,
        },
      },
      { id: "done", type: "end", name: "Done", notes: "Ends the run.", config: {} },
    ],
    edges: [
      { id: "e1", source: "needs", target: "gate" },
      { id: "e2", source: "gate", sourcePort: "true", target: "draft" },
      { id: "e3", source: "gate", sourcePort: "false", target: "done" },
      { id: "e4", source: "draft", sourcePort: "completed", target: "approve" },
      { id: "e5", source: "approve", sourcePort: "approve", target: "send" },
      { id: "e6", source: "approve", sourcePort: "reject", target: "done" },
      { id: "e7", source: "send", target: "done" },
      { id: "e8", source: "approve", sourcePort: "timeout", target: "done" },
    ],
  },
};


// ─── More presets ────────────────────────────────────────────────────────────
// Each step carries `notes`: the gallery lists them as the template's steps,
// and the builder shows them on the card.

const D = DEFINITION_SCHEMA_VERSION;

/** Daily standup: every weekday morning, an agent summarises yesterday's commits and threads. */
const DAILY_STANDUP: SignalTemplate = {
  slug: "daily-standup",
  name: "Daily standup",
  category: "agents",
  description: "Each weekday morning, summarise what changed yesterday and post it to your inbox.",
  details: "At 09:00 on weekdays an agent reads yesterday's commits and threads in the project and writes a short standup: done, in progress, blocked. The summary arrives as a notification.\n\n**Set up**: publish and activate. Change the cron and timezone on the trigger to your morning.",
  setup: ["A project with a git repository"],
  definition: {
    schemaVersion: D,
    triggers: [{ id: "morning", type: "schedule", cron: "0 9 * * 1-5", tz: "UTC" }],
    nodes: [
      {
        id: "summarise",
        type: "agent.run",
        name: "Summarise yesterday",
        notes: "Reads yesterday's commits and threads and writes a three-part standup.",
        config: {
          thread: "run",
          prompt: "Write my standup for today from what happened in this project yesterday: read `git log --since=yesterday` and the threads that changed. Three short sections: Done, In progress, Blocked. Answer with the standup only.",
          schema: { type: "object", properties: { standup: { type: "string" } }, required: ["standup"] },
        },
      },
      { id: "post", type: "notify", name: "Post it", notes: "Puts the standup in your inbox as a notification.", config: { level: "info", title: "Standup", body: "{{last.object.standup}}" } },
      { id: "failed", type: "notify", name: "Tell me", notes: "Says the summary could not be written, with the error.", config: { level: "warn", title: "Standup failed", body: "{{last.error}}" } },
    ],
    edges: [
      { id: "e1", source: "summarise", sourcePort: "completed", target: "post" },
      { id: "e2", source: "summarise", sourcePort: "failed", target: "failed" },
    ],
  },
};

/**
 * Weekly planner: one Sunday run plans the week, lays down internal jobs for
 * every active day and every departure, then parks. Each due job wakes the
 * same run for that day's briefing (or a departure recheck), after which it
 * parks again; the timeout port ends the week. The run's thread is continued
 * all week (`thread: "run"`), so the week's conversation stays together, and
 * the Planner profile knowledge entry is the durable memory across weeks.
 */
const WEEKLY_PLANNER: SignalTemplate = {
  slug: "weekly-planner",
  name: "Weekly planner",
  category: "personal",
  description: "Plan the coming week on Sunday evening: one run reads your calendar, lays down a briefing job for each busy day and a departure check for each trip, then parks until each job is due.",
  details: [
    "**One run owns the week.** Sunday at 19:00 a run starts for subject `week:<Monday YYYY-MM-DD>` and reads the calendar for the week ahead. The agent classifies every event (doctor, match, movie, other) and returns structured jobs: one `day_briefing` per day that has events, one `departure_check` shortly before anything that needs travel or traffic. A script step feeds those jobs to `schedule.add` one at a time under stable keys (`day:YYYY-MM-DD`, `dep:<eventId>`), so replanning replaces a pending job instead of duplicating it. The run then parks on `wait.event` with `schedule: true`: when a job is due it wakes on the due port, runs that day's agent briefing (or the departure recheck) in the same thread, notifies you, and plans the next job from state. When no jobs remain, the timeout port ends the week. Parked runs and pending jobs live in Postgres and survive restarts.",
    "",
    "**Empty days are proposed, never booked.** The Sunday briefing lists genuinely empty days and suggests fits from your Planner profile; a job for an empty day is only planned when you confirm.",
    "",
    "**Set up**: create a dedicated personal project (its knowledge base holds the Planner profile entry this signal reads and rewrites), link a calendar MCP server, a maps MCP server, web search and knowledge to this signal, and set `timezone`, `briefingTime` and `departureLeadMinutes` in Settings. Publish, run it as a dry run for one week first, then activate. Change the cron on the trigger to your Sunday planning time; the subject is computed from the trigger time, so any evening works.",
  ].join("\n"),
  setup: [
    "A dedicated personal project (the Planner profile knowledge entry lives in its knowledge base)",
    "A calendar MCP server linked to this signal, with the calendar read tools the agent should use",
    "A maps MCP server linked to this signal, whose directions tool accepts a departure time",
    "Web search and the knowledge base linked to this signal (match and movie news, Planner profile)",
  ],
  settings: { timezone: "UTC", briefingTime: "07:00", departureLeadMinutes: 45 },
  definition: {
    schemaVersion: D,
    settingsSchema: {
      type: "object",
      properties: {
        timezone: { type: "string", minLength: 1, title: "Timezone", description: "IANA zone for the week subject, briefing times and job times, e.g. Africa/Cairo." },
        briefingTime: { type: "string", minLength: 1, title: "Briefing time", description: "Local HH:MM each planned day's briefing is due." },
        departureLeadMinutes: { type: "number", minimum: 5, maximum: 240, title: "Departure check lead (minutes)", description: "Minutes before departure that the traffic recheck fires." },
      },
      required: ["timezone", "briefingTime", "departureLeadMinutes"],
    },
    maxAgeDays: 14,
    triggers: [
      {
        id: "sunday",
        type: "schedule",
        cron: "0 19 * * 0",
        tz: "UTC",
        catchup: "once",
        subject: { type: "week", id: "=formatDate(addLocalDays(localDate($now, settings.timezone), 1 - localWeekday($now, settings.timezone) + 7), settings.timezone, 'YYYY-MM-DD')" },
      },
    ],
    nodes: [
      {
        id: "plan",
        type: "agent.run",
        name: "Plan the week",
        notes: "Sunday: reads the Planner profile and the week's calendar, classifies every event, and returns the week's jobs, starting with the overview notification. Empty days are only proposed.",
        config: {
          thread: "run",
          title: "{{subject.id}}",
          prompt: [
            "You are my weekly planner. Plan the coming week (Monday to Sunday) in Context.",
            "1. Read the Planner profile knowledge entry first (knowledge_search for \"Planner profile\"). It holds my areas, travel buffers, interests, and what never to suggest. Corrections I have made there outrank anything you infer.",
            "2. Read the calendar for Monday-Sunday through the calendar tools linked to this signal. Classify every event: doctor/medical, match, movie, travel, work, other. Note each event's id, start, end, title and location.",
            "3. For anything that needs travel (doctor, away match, cinema), ask the maps tool for the route with a departure time at the event's start minus the buffer the profile teaches, and note the live leave-by time.",
            "4. Return jobs with stable keys: one day_briefing per day that has events (key day:YYYY-MM-DD, due that day at briefingTime in the timezone, title like \"Mon 13 Jul — Doctor day\"), and one departure_check per trip (key dep:<event id>, due departureLeadMinutes before the leave-by time, title like \"Leaving for the doctor\"). Days with no events get NO job: list at most three concrete suggestions for them in dayProposals, drawn from the profile, and take no action on them.",
            "5. Learn only durable facts (a new place I go, a buffer that proved wrong, a team or genre I follow, a correction). If you learn one, rewrite the Planner profile entry: knowledge_delete the old entry, then knowledge_add the merged profile under the same title, and say what changed in profileChanges. One-off events of this week are never interests.",
            "Answer with the schema only.",
          ].join("\n"),
          context: "={ weekStart: subject.id, weekEnd: addLocalDays(subject.id, 6), timezone: settings.timezone, briefingTime: settings.briefingTime, departureLeadMinutes: settings.departureLeadMinutes, now: now() }",
          schema: {
            type: "object",
            properties: {
              overview: { type: "string" },
              jobs: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    action: { type: "string", enum: ["day_briefing", "departure_check"] },
                    key: { type: "string" },
                    at: { type: "string" },
                    date: { type: "string" },
                    title: { type: "string" },
                    detail: { type: "string" },
                  },
                  required: ["action", "key", "at", "date", "title"],
                },
              },
              dayProposals: { type: "array", items: { type: "string" } },
              plannerProfile: { type: "string" },
              profileChanges: { type: "array", items: { type: "string" } },
            },
            required: ["overview", "jobs"],
          },
          timeoutMinutes: 30,
        },
      },
      {
        id: "overview",
        type: "notify",
        name: "Week overview",
        notes: "Posts the Sunday overview: what the week holds, when each briefing will land, and the proposals for empty days.",
        config: { level: "info", push: true, title: "Week of {{subject.id}}", body: "{{nodes.plan.object.overview}}" },
      },
      {
        id: "begin",
        type: "script",
        name: "Begin job loop",
        notes: "Takes the planner's jobs sorted by due time and parks the loop cursor at the first one.",
        config: {
          source: [
            "const jobs = ((last && last.object && last.object.jobs) || []).filter(function (j) { return j && j.at && j.key && j.action; }).slice().sort(function (a, b) { return Date.parse(a.at) - Date.parse(b.at); });",
            "return { jobs: jobs, index: 0 };",
          ].join("\n"),
        },
      },
      {
        id: "seed-loop",
        type: "set",
        name: "Seed the job loop",
        notes: "Stores the sorted jobs and a cursor at 0 in run state, where the loop reads them on every pass, including after a restart.",
        config: { ops: [{ path: "planLoop.jobs", value: "=nodes.begin.jobs" }, { path: "planLoop.index", value: 0 }] },
      },
      {
        id: "due-job",
        type: "script",
        name: "Next job",
        notes: "The next planned job, or null when the week's jobs are used up. Reads the cursor this loop keeps in state.",
        config: {
          source: [
            "const loop = state.planLoop || {};",
            "const jobs = Array.isArray(loop.jobs) ? loop.jobs : [];",
            "return { job: loop.index < jobs.length ? jobs[loop.index] : null };",
          ].join("\n"),
        },
      },
      {
        id: "has-job",
        type: "if",
        name: "Job left?",
        notes: "No job left means the week is planned out: the run parks and the timeout port ends it.",
        config: { condition: "last.job != null" },
      },
      {
        id: "arm",
        type: "schedule.add",
        name: "Arm the job",
        notes: "Plans the job under its stable key, so replanning the week replaces the pending job instead of firing it twice. Skips quietly when the time has already passed.",
        config: {
          action: "{{last.job.action}}",
          at: "=last.job.at",
          key: "{{last.job.key}}",
          data: "={ action: last.job.action, key: last.job.key, date: last.job.date, title: last.job.title, detail: last.job.detail }",
          policy: "={ tz: settings.timezone }",
        },
      },
      {
        id: "save-loop",
        type: "set",
        name: "Save the cursor",
        notes: "Keeps the jobs list and the cursor in run state, so the loop survives restarts while parked.",
        config: { ops: [{ path: "planLoop.index", op: "inc" }] },
      },
      {
        id: "park",
        type: "wait.event",
        name: "Park until a job is due",
        notes: "Parks the run; a due job wakes it on the due port. While jobs are pending it never takes the timeout port, so the week runs until the last job has fired and the next park finds nothing.",
        config: { event: "week.replanned", schedule: true },
      },
      {
        id: "which-due",
        type: "switch",
        name: "What is due?",
        notes: "Routes the woken run by the due job's action: a morning briefing or a departure recheck. Anything else just re-parks.",
        config: { value: "=coalesce(last.action, event.action)", cases: [{ port: "day_briefing", label: "Day briefing", equals: "day_briefing" }, { port: "departure_check", label: "Departure check", equals: "departure_check" }] },
      },
      {
        id: "day-agent",
        type: "agent.run",
        name: "Brief the day",
        notes: "That morning: re-reads today's calendar, checks routes and news for today's events only, and writes the day briefing. Refreshes the Planner profile only on a durable correction.",
        config: {
          thread: "run",
          prompt: [
            "It is the morning of the day in Context. Brief me on today only.",
            "1. Re-read today's calendar events. For anything that needs travel, ask the maps tool again for the route departing now and give me the current leave-by time (fall back to the profile's buffer if traffic is unavailable).",
            "2. For a match today, search for the latest news: kickoff time, venue, team news. For a movie, note showtime and runtime. Keep it to what changes what I do today.",
            "3. If a durable fact changed (a buffer that was wrong, a place I now go, a correction from me), rewrite the Planner profile entry as instructed on Sunday: search, replace the one entry, keep exactly one.",
            "Answer with the briefing only, short enough to read on a phone.",
          ].join("\n"),
          context: "={ date: coalesce(last.data.date, event.data.date), title: coalesce(last.data.title, event.data.title), detail: coalesce(last.data.detail, event.data.detail), today: localDate(now(), settings.timezone), timezone: settings.timezone }",
          schema: { type: "object", properties: { briefing: { type: "string" }, plannerProfile: { type: "string" }, profileChanges: { type: "array", items: { type: "string" } } }, required: ["briefing"] },
          timeoutMinutes: 20,
        },
      },
      {
        id: "day-notify",
        type: "notify",
        name: "Send the briefing",
        notes: "Pushes the morning briefing to your devices.",
        config: { level: "info", push: true, title: "{{nodes['which-due'].data.title}}", body: "{{last.object.briefing}}" },
      },
      {
        id: "dep-agent",
        type: "agent.run",
        name: "Departure recheck",
        notes: "45 minutes before leaving: one live traffic check for this trip only, and a leave-now time. Morning traffic for a later appointment is a guess; this is the number to act on.",
        config: {
          thread: "run",
          prompt: [
            "A departure is due soon (Context). Recheck the route with the maps tool departing now, with live traffic, and answer with: leave-by time, drive duration, and anything that changed since the morning briefing.",
            "If the maps tool has no traffic, say so plainly and give the distance-based estimate plus the profile's buffer instead of inventing traffic.",
            "Answer with the recheck only.",
          ].join("\n"),
          context: "={ title: coalesce(last.data.title, event.data.title), detail: coalesce(last.data.detail, event.data.detail), date: coalesce(last.data.date, event.data.date), timezone: settings.timezone }",
          schema: { type: "object", properties: { recheck: { type: "string" } }, required: ["recheck"] },
          timeoutMinutes: 10,
        },
      },
      {
        id: "dep-notify",
        type: "notify",
        name: "Send the recheck",
        notes: "Pushes the leave-by recheck so it reaches you before you walk out.",
        config: { level: "warn", push: true, title: "{{nodes['which-due'].data.title}}", body: "{{last.object.recheck}}" },
      },
      { id: "plan-failed", type: "notify", name: "Planning failed", notes: "The Sunday planning turn failed: tells you the week was not planned, with the error.", config: { level: "error", title: "Week of {{subject.id}} could not be planned", body: "{{last.error}}" } },
      {
        id: "week-end",
        type: "notify",
        name: "Week done",
        notes: "The last job has fired and nothing is pending: says the week is done and what was learned, if anything.",
        config: { level: "info", title: "Week of {{subject.id}} done", body: "{{nodes.plan.object.profileChanges ? join(nodes.plan.object.profileChanges, '; ') : 'Nothing new learned this week.'}}" },
      },
      { id: "done", type: "end", name: "Done", notes: "Ends the week's run. Next Sunday's trigger starts the next one.", config: {} },
      { id: "plan-failed-end", type: "end", name: "Done (failed)", notes: "Ends the run after reporting that planning failed.", config: {} },
    ],
    edges: [
      { id: "e1", source: "plan", sourcePort: "completed", target: "overview" },
      { id: "e2", source: "plan", sourcePort: "failed", target: "plan-failed" },
      { id: "e3", source: "overview", target: "begin" },
      { id: "e4", source: "begin", target: "seed-loop" },
      { id: "e25", source: "seed-loop", target: "due-job" },
      { id: "e5", source: "due-job", target: "has-job" },
      { id: "e6", source: "has-job", sourcePort: "true", target: "arm" },
      { id: "e7", source: "has-job", sourcePort: "false", target: "week-end" },
      { id: "e8", source: "arm", target: "save-loop" },
      { id: "e9", source: "arm", sourcePort: "rejected", target: "save-loop" },
      { id: "e10", source: "save-loop", target: "park" },
      { id: "e11", source: "park", sourcePort: "due", target: "which-due" },
      { id: "e12", source: "park", sourcePort: "timeout", target: "week-end" },
      { id: "e14", source: "which-due", sourcePort: "day_briefing", target: "day-agent" },
      { id: "e15", source: "which-due", sourcePort: "departure_check", target: "dep-agent" },
      { id: "e16", source: "which-due", sourcePort: "default", target: "due-job" },
      { id: "e17", source: "day-agent", sourcePort: "completed", target: "day-notify" },
      { id: "e18", source: "day-agent", sourcePort: "failed", target: "due-job" },
      { id: "e19", source: "day-notify", target: "due-job" },
      { id: "e20", source: "dep-agent", sourcePort: "completed", target: "dep-notify" },
      { id: "e21", source: "dep-agent", sourcePort: "failed", target: "due-job" },
      { id: "e22", source: "dep-notify", target: "due-job" },
      { id: "e23", source: "week-end", target: "done" },
      { id: "e24", source: "plan-failed", target: "plan-failed-end" },
    ],
  },
};

/** Test on push: every new commit on the project runs the tests; a failure gets a diagnosis. */
const TEST_ON_PUSH: SignalTemplate = {
  slug: "test-on-push",
  name: "Test on every commit",
  category: "code",
  description: "Run the tests whenever HEAD moves; when they fail, diagnose and notify.",
  details: "Starts when the project's HEAD moves (a commit, a pull, a checkout). An agent runs the test suite; if anything fails it finds the cause and you get a notification with the diagnosis. Nothing is changed in the repository.\n\n**Set up**: publish and activate. The agent uses the project's own test command (it reads AGENT.md / package.json).",
  setup: ["A project with a git repository and a test command"],
  definition: {
    schemaVersion: D,
    triggers: [
      {
        id: "head",
        type: "event",
        event: "git.head_moved",
        subject: { type: "repo", id: "{{event.projectId}}" },
        input: "={ head: event.head, branch: event.branch, paths: event.paths }",
        onExisting: "restart",
      },
    ],
    nodes: [
      {
        id: "test",
        type: "agent.run",
        name: "Run the tests",
        notes: "Runs the project's test suite at the new commit and reports pass or fail.",
        config: {
          thread: "run",
          prompt: "Run this project's test suite (find the command in AGENT.md or the package manifest). Do not change any file. Answer with whether everything passed and, if not, which tests failed and why.",
          context: "={ head: input.head, branch: input.branch, changed: input.paths }",
          schema: { type: "object", properties: { passed: { type: "boolean" }, failures: { type: "string" } }, required: ["passed"] },
        },
      },
      { id: "green", type: "if", name: "All green?", notes: "A clean run ends quietly; a failure is reported.", config: { condition: "last.object.passed == true" } },
      { id: "report", type: "notify", name: "Report the failure", notes: "Sends the failing tests and the likely cause.", config: { level: "error", title: "Tests failed on {{input.branch}}", body: "{{nodes.test.object.failures}}" } },
      { id: "done", type: "end", name: "Done", notes: "Ends the run.", config: {} },
    ],
    edges: [
      { id: "e1", source: "test", sourcePort: "completed", target: "green" },
      { id: "e2", source: "test", sourcePort: "failed", target: "report" },
      { id: "e3", source: "green", sourcePort: "true", target: "done" },
      { id: "e4", source: "green", sourcePort: "false", target: "report" },
    ],
  },
};

/** Release notes: a manual start with a version; the agent writes notes from the log since the last tag. */
const RELEASE_NOTES: SignalTemplate = {
  slug: "release-notes",
  name: "Release notes",
  category: "code",
  description: "Start it with a version: draft notes from the commits since the last tag, approve, then save them.",
  details: "Start it by hand with the version you are releasing. An agent writes release notes from the commits since the last tag; you approve them on the Asks tab, then the agent adds them to CHANGELOG.md.\n\n**Handles**: send the draft back with feedback as often as needed; an approval left 3 days ends without writing; a failed step notifies you.\n\n**Set up**: publish, then use Start with `{ \"version\": \"1.4.0\" }`.",
  setup: ["A project with git tags"],
  definition: {
    schemaVersion: D,
    triggers: [{ id: "start", type: "manual", inputSchema: { type: "object", properties: { version: { type: "string" } }, required: ["version"] } }],
    nodes: [
      {
        id: "draft",
        type: "agent.run",
        name: "Draft the notes",
        notes: "Reads the commits since the last tag and groups them into Added, Changed and Fixed.",
        config: {
          thread: "run",
          prompt: "Write release notes for the version in Context from the commits since the last git tag. Group them as Added, Changed and Fixed, one line each, in plain words. Do not edit any file yet. Answer with the notes in Markdown.",
          context: "={ version: input.version }",
          schema: { type: "object", properties: { notes: { type: "string" } }, required: ["notes"] },
        },
      },
      {
        id: "approve",
        type: "ask",
        name: "Approve the notes",
        notes: "Approve, reject, or revise with feedback; revise loops back to a redraft. Expires after 3 days.",
        config: { kind: "form", title: "Release notes for {{input.version}}", body: "{{last.object.notes}}", fields: [{ key: "feedback", label: "Feedback (for revise)", kind: "textarea" }], outcomes: ["approve", "revise", "reject"], timeoutMinutes: 4320 },
      },
      {
        id: "redraft",
        type: "agent.run",
        name: "Revise the notes",
        notes: "Rewrites the notes to address your feedback.",
        config: { thread: "run", prompt: "Revise the release notes to address the feedback in Context. Answer with the full notes in Markdown.", context: "={ feedback: last.values.feedback }", schema: { type: "object", properties: { notes: { type: "string" } }, required: ["notes"] } },
      },
      { id: "written", type: "notify", name: "Report", notes: "Tells you CHANGELOG.md was updated.", config: { level: "info", title: "Release notes written for {{input.version}}", body: "{{last.text}}" } },
      {
        id: "write",
        type: "agent.run",
        name: "Write CHANGELOG.md",
        notes: "Adds the approved notes under the new version in CHANGELOG.md.",
        config: { thread: "run", prompt: "Add the release notes you drafted to CHANGELOG.md under a heading for the version, newest first. Do not commit. Answer with what you changed." },
      },
      { id: "done", type: "end", name: "Done", notes: "Ends the run.", config: {} },
    ],
    edges: [
      { id: "e1", source: "draft", sourcePort: "completed", target: "approve" },
      { id: "e2", source: "approve", sourcePort: "approve", target: "write" },
      { id: "e3", source: "approve", sourcePort: "reject", target: "done" },
      { id: "e4", source: "write", sourcePort: "completed", target: "written" },
      { id: "e5", source: "approve", sourcePort: "revise", target: "redraft" },
      { id: "e6", source: "redraft", sourcePort: "completed", target: "approve" },
      { id: "e7", source: "approve", sourcePort: "timeout", target: "done" },
      { id: "e8", source: "written", target: "done" },
    ],
  },
};

/** Dependency audit: weekly, an agent checks for outdated and vulnerable packages and reports. */
const DEPENDENCY_AUDIT: SignalTemplate = {
  slug: "dependency-audit",
  name: "Weekly dependency audit",
  category: "code",
  description: "Every Monday, check for vulnerable and outdated packages and send a short report.",
  details: "Each Monday at 08:00 an agent runs the package manager's audit and outdated checks and sorts the results: security fixes first, then major upgrades worth planning. You get one notification; nothing is upgraded.\n\n**Set up**: publish and activate.",
  setup: ["A project with a package manifest"],
  definition: {
    schemaVersion: D,
    triggers: [{ id: "weekly", type: "schedule", cron: "0 8 * * 1", tz: "UTC" }],
    nodes: [
      {
        id: "audit",
        type: "agent.run",
        name: "Audit packages",
        notes: "Runs the audit and outdated checks and ranks what it finds; changes nothing.",
        config: {
          thread: "run",
          prompt: "Audit this project's dependencies: run the package manager's audit and outdated commands. Do not upgrade anything. Answer with the vulnerabilities (most severe first) and the major upgrades worth planning, and say whether any is urgent.",
          schema: { type: "object", properties: { urgent: { type: "boolean" }, report: { type: "string" } }, required: ["urgent", "report"] },
        },
      },
      { id: "urgent", type: "if", name: "Anything urgent?", notes: "An urgent finding is sent as an error, the rest as information.", config: { condition: "last.object.urgent == true" } },
      { id: "alert", type: "notify", name: "Urgent report", notes: "A loud notification for a vulnerability that needs action now.", config: { level: "error", title: "Dependency audit: action needed", body: "{{nodes.audit.object.report}}" } },
      { id: "fyi", type: "notify", name: "Weekly report", notes: "The routine weekly summary.", config: { level: "info", title: "Dependency audit", body: "{{nodes.audit.object.report}}" } },
    ],
    edges: [
      { id: "e1", source: "audit", sourcePort: "completed", target: "urgent" },
      { id: "e2", source: "urgent", sourcePort: "true", target: "alert" },
      { id: "e3", source: "urgent", sourcePort: "false", target: "fyi" },
    ],
  },
};

/** Failed turn follow-up: when any agent turn fails, a fresh agent reads the thread and proposes a next step. */
const FAILED_TURN: SignalTemplate = {
  slug: "failed-turn-followup",
  name: "Follow up failed turns",
  category: "agents",
  description: "When an agent turn in any thread ends in an error, explain what went wrong and how to continue.",
  details: "Watches every thread. When a turn ends with an error, an agent reads the error and writes a short diagnosis with the next thing to try; you get it as a notification linked to the thread.\n\n**Set up**: publish and activate. Narrow the trigger's condition if you only want some projects.",
  setup: [],
  definition: {
    schemaVersion: D,
    triggers: [
      {
        id: "turn",
        type: "event",
        event: "thread.turn_ended",
        when: "event.error != null",
        subject: { type: "thread", id: "{{event.sessionId}}" },
        input: "={ sessionId: event.sessionId, title: event.title, error: event.error, stopReason: event.stopReason }",
        onExisting: "skip",
      },
    ],
    nodes: [
      {
        id: "diagnose",
        type: "agent.run",
        name: "Diagnose",
        notes: "Explains the failure in two sentences and suggests what to do next.",
        config: {
          thread: "new",
          prompt: "A coding agent's turn failed; the thread title, error and stop reason are in Context. In two sentences: the likely cause, and the next thing to try. Do not change any files.",
          context: "={ title: input.title, error: input.error, stopReason: input.stopReason }",
        },
      },
      { id: "tell", type: "notify", name: "Tell me", notes: "A notification with the diagnosis and the thread id.", config: { level: "warn", title: "Turn failed: {{input.title}}", body: "{{last.text}}", data: { sessionId: "=input.sessionId" } } },
    ],
    edges: [{ id: "e1", source: "diagnose", sourcePort: "completed", target: "tell" }],
  },
};

/** Approval watchdog: an agent waiting on a permission for 30 minutes pings you. */
const PERMISSION_WATCHDOG: SignalTemplate = {
  slug: "permission-watchdog",
  name: "Waiting-on-you watchdog",
  category: "agents",
  description: "When an agent asks for permission and nobody answers in 30 minutes, notify you.",
  details: "Starts whenever an agent asks a permission or a question. If the thread is still waiting after 30 minutes (no turn has ended), you get a notification so a blocked agent is not forgotten.\n\n**Set up**: publish and activate; change the wait to taste.",
  setup: [],
  definition: {
    schemaVersion: D,
    triggers: [
      {
        id: "asked",
        type: "event",
        event: "pending.asked",
        subject: { type: "thread", id: "{{event.sessionId}}" },
        input: "={ sessionId: event.sessionId, title: event.title, text: event.text }",
        onExisting: "skip",
      },
    ],
    nodes: [
      {
        id: "wait",
        type: "wait.event",
        name: "Wait for an answer",
        notes: "A turn ending in this thread means someone answered; 30 minutes without one times out.",
        config: { event: "thread.turn_ended", timeoutMinutes: 30 },
      },
      { id: "nudge", type: "notify", name: "Nudge me", notes: "Reminds you the agent is still blocked, with what it asked.", config: { level: "warn", title: "Still waiting on you: {{input.title}}", body: "{{input.text}}", data: { sessionId: "=input.sessionId" } } },
      { id: "done", type: "end", name: "Done", notes: "Answered in time: nothing to do.", config: {} },
    ],
    edges: [
      { id: "e1", source: "wait", sourcePort: "timeout", target: "nudge" },
      { id: "e2", source: "wait", sourcePort: "out", target: "done" },
    ],
  },
};

/** Board card to agent: a card moved into a column starts an agent on it. */
const BOARD_AGENT: SignalTemplate = {
  slug: "board-card-agent",
  name: "Card to agent",
  category: "board",
  description: "When a card moves to the column you pick, an agent works on it and reports back.",
  details: "Starts when a task card moves to another column. If it moved to the column named in settings (`column`, default `In progress`), an agent takes the card's title as its task and works on it; the result arrives as a notification.\n\n**Handles**: moving the card out of the column cancels the agent; moving it back in while it works does not start a second one; a failed turn notifies you.\n\n**Set up**: set `column` in Settings to the id of the column that means \"agent, take it\".",
  setup: ["A task board"],
  settings: { column: "in_progress" },
  definition: {
    schemaVersion: D,
    triggers: [
      {
        id: "moved",
        type: "event",
        event: "board.task_moved",
        when: "event.statusId == settings.column",
        subject: { type: "task", id: "{{event.taskId}}" },
        input: "={ taskId: event.taskId, title: event.title }",
        onExisting: "skip",
      },
    ],
    settingsSchema: { type: "object", properties: { column: { type: "string" } }, required: ["column"] },
    interrupts: [{ id: "moved-away", event: "board.task_moved", when: "event.statusId != settings.column", action: "cancel" }],
    nodes: [
      {
        id: "work",
        type: "agent.run",
        name: "Work the card",
        notes: "Treats the card's title as the task and carries it out in a thread of its own.",
        config: {
          thread: "run",
          title: "{{input.title}}",
          prompt: "Carry out the task in Context. When you are done, answer with a short summary of what you did and anything left open.",
          context: "={ task: input.title, card: input.taskId }",
        },
      },
      { id: "done", type: "notify", name: "Report", notes: "Tells you the card was worked, with the agent's summary.", config: { level: "info", title: "Done: {{input.title}}", body: "{{last.text}}" } },
      { id: "failed", type: "notify", name: "Report failure", notes: "Tells you the agent could not finish the card.", config: { level: "error", title: "Could not finish: {{input.title}}", body: "{{last.error}}" } },
    ],
    edges: [
      { id: "e1", source: "work", sourcePort: "completed", target: "done" },
      { id: "e2", source: "work", sourcePort: "failed", target: "failed" },
    ],
  },
};

/** New card triage: every new board card is classified and summarised. */
const BOARD_TRIAGE: SignalTemplate = {
  slug: "board-card-triage",
  name: "Triage new cards",
  category: "board",
  description: "Classify each new card's type and urgency and flag anything urgent.",
  details: "Starts when a card is created. The decision model scores how urgent it is and what kind of work it is; an urgent card raises an error notification so it is seen first.\n\n**Set up**: pick a decision model in Settings > Models, then publish and activate.",
  setup: ["A task board", "A decision model (Settings > Models)"],
  definition: {
    schemaVersion: D,
    triggers: [
      {
        id: "created",
        type: "event",
        event: "board.task_created",
        subject: { type: "task", id: "{{event.taskId}}" },
        input: "={ taskId: event.taskId, title: event.title, priority: event.priority }",
        onExisting: "skip",
      },
    ],
    nodes: [
      {
        id: "classify",
        type: "ai.classify",
        name: "Classify",
        notes: "Scores urgency and sorts the card into bug, feature or chore.",
        config: {
          state: "={ title: input.title, priority: input.priority }",
          questions: [
            { id: "urgent", type: "noul", question: "Does this card describe something broken for users right now?", threshold: 0.7 },
            { id: "kind", type: "choice", question: "What kind of work is it?", options: [{ value: "bug" }, { value: "feature" }, { value: "chore" }] },
          ],
        },
      },
      { id: "gate", type: "if", name: "Urgent?", notes: "Only an urgent card interrupts you.", config: { condition: "last.urgent.flag" } },
      { id: "alert", type: "notify", name: "Flag it", notes: "An error notification with the card and its kind.", config: { level: "error", title: "Urgent card: {{input.title}}", body: "Kind: {{nodes.classify.kind.value}}" } },
      { id: "done", type: "end", name: "Done", notes: "Not urgent: nothing to do.", config: {} },
    ],
    edges: [
      { id: "e1", source: "classify", target: "gate" },
      { id: "e2", source: "gate", sourcePort: "true", target: "alert" },
      { id: "e3", source: "gate", sourcePort: "false", target: "done" },
    ],
  },
};

/** Uptime check: every 5 minutes, GET a URL; a failure notifies once until it recovers. */
const UPTIME_CHECK: SignalTemplate = {
  slug: "uptime-check",
  name: "Uptime check",
  category: "ops",
  description: "Every 5 minutes, request a URL; alert once when it goes down and once when it recovers.",
  details: "Requests the URL in settings (`url`) every five minutes and keeps the failure streak in a shared counter.\n\n**Handles**: a single blip is ignored until `failAfter` checks fail in a row; one alert per outage, not one every 5 minutes; a recovery notice with how many checks failed; a timeout or connection error counts as a failure.\n\n**Set up**: set `url` (and optionally `failAfter`) in Settings, publish and activate.",
  setup: [],
  settings: { url: "https://example.com/health", failAfter: 2 },
  definition: {
    schemaVersion: D,
    settingsSchema: { type: "object", properties: { url: { type: "string" }, failAfter: { type: "number", minimum: 1 } }, required: ["url"] },
    triggers: [{ id: "every5", type: "schedule", everyMinutes: 5 }],
    nodes: [
      { id: "ping", type: "http", name: "Request the URL", notes: "A plain GET; reads only the status.", config: { method: "GET", url: "{{settings.url}}" } },
      { id: "ok", type: "if", name: "Answered 2xx?", notes: "Any 200-299 status counts as up.", config: { condition: "last.status >= 200 && last.status < 300" } },
      { id: "streak", type: "counter", name: "Read the streak", notes: "How many checks failed before this healthy one.", config: { key: "uptime:{{settings.url}}", op: "get" } },
      { id: "was-down", type: "if", name: "Was it down?", notes: "Only a streak that had alerted earns a recovery notice.", config: { condition: "last.value >= settings.failAfter" } },
      { id: "recovered", type: "notify", name: "Recovered", notes: "Says the URL is back and how long the streak was.", config: { level: "info", title: "Back up: {{settings.url}}", body: "Recovered after {{nodes.streak.value}} failed checks" } },
      { id: "reset", type: "counter", name: "Reset the streak", notes: "Healthy: the streak starts over.", config: { key: "uptime:{{settings.url}}", op: "reset" } },
      { id: "bump", type: "counter", name: "Count the failure", notes: "Adds this failure to the streak.", config: { key: "uptime:{{settings.url}}", op: "inc" } },
      { id: "first", type: "if", name: "Just went down?", notes: "Alerts exactly once, when the streak reaches failAfter.", config: { condition: "last.value == settings.failAfter" } },
      { id: "down", type: "notify", name: "Alert", notes: "Says the URL is down and what it answered.", config: { level: "error", title: "Down: {{settings.url}}", body: "Status {{nodes.ping.status}} ({{nodes.bump.value}} failed checks in a row)" } },
      { id: "done", type: "end", name: "Done", notes: "Ends the check.", config: {} },
    ],
    edges: [
      { id: "e1", source: "ping", target: "ok" },
      { id: "e2", source: "ping", sourcePort: "error", target: "bump" },
      { id: "e3", source: "ok", sourcePort: "true", target: "streak" },
      { id: "e4", source: "ok", sourcePort: "false", target: "bump" },
      { id: "e5", source: "streak", target: "was-down" },
      { id: "e6", source: "was-down", sourcePort: "true", target: "recovered" },
      { id: "e7", source: "was-down", sourcePort: "false", target: "reset" },
      { id: "e8", source: "recovered", target: "reset" },
      { id: "e9", source: "reset", target: "done" },
      { id: "e10", source: "bump", target: "first" },
      { id: "e11", source: "first", sourcePort: "true", target: "down" },
      { id: "e12", source: "first", sourcePort: "false", target: "done" },
    ],
  },
};

/** Webhook to agent: any authenticated POST becomes an agent task. */
const WEBHOOK_AGENT: SignalTemplate = {
  slug: "webhook-agent",
  name: "Webhook to agent",
  category: "ops",
  description: "Turn any authenticated POST into an agent task and answer the caller with the result.",
  details: "A token-authenticated webhook: POST `{ \"task\": \"...\" }` and an agent carries it out. The request waits and is answered with the agent's reply, so scripts and other services can call an agent like an API.\n\n**Handles**: a body without `task` is refused with 422; failure, cancellation and a 10-minute timeout each answer `{ ok: false, error }` instead of hanging.\n\n**Set up**: publish, mint the trigger's token, call the trigger URL with `Authorization: Bearer <token>`.",
  setup: ["The trigger's bearer token (mint it on the Triggers panel)"],
  definition: {
    schemaVersion: D,
    triggers: [
      {
        id: "task",
        type: "webhook",
        auth: "token",
        payloadSchema: { type: "object", properties: { task: { type: "string" } }, required: ["task"] },
        subject: { type: "request", id: "{{body.id ?? now()}}" },
        input: "={ task: body.task }",
        onExisting: "parallel",
        sync: true,
      },
    ],
    nodes: [
      { id: "work", type: "agent.run", name: "Do the task", notes: "An agent carries out the posted task in its own thread; gives up after 10 minutes.", config: { thread: "run", prompt: "Carry out the task in Context and answer with the result.", context: "={ task: input.task }", timeoutMinutes: 10 } },
      { id: "stopped", type: "respond", name: "Answer the cancel", notes: "The turn was cancelled: the caller is told so.", config: { value: { ok: false, error: "cancelled" } } },
      { id: "answer", type: "respond", name: "Answer the caller", notes: "Returns the agent's reply as the HTTP response.", config: { value: { ok: true, result: "=last.text" } } },
      { id: "failed", type: "respond", name: "Answer the failure", notes: "Returns the error so the caller knows it failed.", config: { value: { ok: false, error: "=last.error" } } },
    ],
    edges: [
      { id: "e1", source: "work", sourcePort: "completed", target: "answer" },
      { id: "e2", source: "work", sourcePort: "failed", target: "failed" },
      { id: "e3", source: "work", sourcePort: "cancelled", target: "stopped" },
    ],
  },
};

/** Docs check: when HEAD moves, check whether the change needs a docs update and draft one. */
const DOCS_DRIFT: SignalTemplate = {
  slug: "docs-drift",
  name: "Docs drift check",
  category: "code",
  description: "After each commit, check whether the docs still match the code and ask before updating them.",
  details: "Starts when HEAD moves. An agent compares the changed files with the docs that describe them; if something is now wrong it drafts the fix and asks you before writing it.\n\n**Handles**: a newer commit restarts the check; an approval left 24 hours lapses; a failed check notifies you.\n\n**Set up**: publish and activate.",
  setup: ["A project with docs in the repository"],
  definition: {
    schemaVersion: D,
    triggers: [
      {
        id: "head",
        type: "event",
        event: "git.head_moved",
        subject: { type: "repo", id: "{{event.projectId}}" },
        input: "={ head: event.head, paths: event.paths }",
        onExisting: "restart",
      },
    ],
    nodes: [
      {
        id: "check",
        type: "agent.run",
        name: "Compare docs and code",
        notes: "Reads the changed files and the docs that mention them; changes nothing.",
        config: {
          thread: "run",
          prompt: "These files changed in the latest commit. Find the docs (README, docs/, AGENT.md) that describe them and say whether any is now wrong. Do not edit anything. Answer with whether an update is needed and what it is.",
          context: "={ changed: input.paths, head: input.head }",
          schema: { type: "object", properties: { needed: { type: "boolean" }, plan: { type: "string" } }, required: ["needed"] },
        },
      },
      { id: "needed", type: "if", name: "Update needed?", notes: "Docs that still match end the run quietly.", config: { condition: "last.object.needed == true" } },
      { id: "approve", type: "ask", name: "Update the docs?", notes: "Shows you the planned change before anything is written.", config: { kind: "approval", title: "Docs out of date after {{input.head}}", body: "{{nodes.check.object.plan}}", timeoutMinutes: 1440 } },
      { id: "write", type: "agent.run", name: "Write the update", notes: "Edits the docs as planned, without committing.", config: { thread: "run", prompt: "Make the docs update you planned. Do not commit. Answer with the files you changed." } },
      { id: "done", type: "end", name: "Done", notes: "Ends the run.", config: {} },
    ],
    edges: [
      { id: "e1", source: "check", sourcePort: "completed", target: "needed" },
      { id: "e2", source: "needed", sourcePort: "true", target: "approve" },
      { id: "e3", source: "needed", sourcePort: "false", target: "done" },
      { id: "e4", source: "approve", sourcePort: "approve", target: "write" },
      { id: "e5", source: "approve", sourcePort: "reject", target: "done" },
      { id: "e6", source: "write", sourcePort: "completed", target: "done" },
      { id: "e7", source: "approve", sourcePort: "timeout", target: "done" },
    ],
  },
};

/** Manual research: start with a question; an agent researches and you get a brief. */
const RESEARCH_BRIEF: SignalTemplate = {
  slug: "research-brief",
  name: "Research brief",
  category: "agents",
  description: "Start it with a question: an agent researches it and sends you a sourced brief.",
  details: "Start it by hand with `{ \"question\": \"...\" }`. An agent researches the question with its tools and writes a short brief with sources, delivered as a notification and kept in the run's thread.\n\n**Set up**: publish; give the agent a web search MCP server for best results.",
  setup: ["A web search MCP server (optional, recommended)"],
  definition: {
    schemaVersion: D,
    triggers: [{ id: "start", type: "manual", inputSchema: { type: "object", properties: { question: { type: "string" } }, required: ["question"] } }],
    nodes: [
      {
        id: "research",
        type: "agent.run",
        name: "Research",
        notes: "Looks the question up with its tools and writes a five-bullet brief with sources.",
        config: {
          thread: "run",
          prompt: "Research the question in Context. Answer with a brief: five bullets at most, each with its source link, then one line of what remains uncertain.",
          context: "={ question: input.question }",
        },
      },
      { id: "deliver", type: "notify", name: "Deliver", notes: "Sends you the brief.", config: { level: "info", title: "Brief: {{input.question}}", body: "{{last.text}}" } },
    ],
    edges: [{ id: "e1", source: "research", sourcePort: "completed", target: "deliver" }],
  },
};

// ─── Advanced presets ────────────────────────────────────────────────────────
// Multi-step flows: loops bounded by run state, shared counters, worktrees,
// form asks with timeouts, HTTP polling with a credential, onFailure steps.

const FIX_SCHEMA = {
  type: "object",
  properties: { passed: { type: "boolean" }, summary: { type: "string" } },
  required: ["passed", "summary"],
};

/** Fix until green: an agent fixes failing tests in a worktree, re-running them, up to N attempts. */
const FIX_UNTIL_GREEN: SignalTemplate = {
  slug: "fix-until-green",
  name: "Fix until green",
  category: "code",
  description: "When tests fail after a commit, fix them in a worktree and retry up to N times, then ask before merging.",
  details: "Starts when HEAD moves. An agent runs the tests in a git worktree; on failure it fixes the cause and runs them again, counting attempts in run state up to `maxAttempts`. Green asks you to merge the branch; out of attempts hands the problem to you with what was tried. A newer commit restarts the run.\n\n**Set up**: publish and activate; tune `maxAttempts` in Settings.",
  setup: ["A project with a git repository and a test command"],
  settings: { maxAttempts: 3 },
  definition: {
    schemaVersion: D,
    maxAgeDays: 2,
    settingsSchema: { type: "object", properties: { maxAttempts: { type: "number", minimum: 1, maximum: 10 } } },
    triggers: [
      {
        id: "head",
        type: "event",
        event: "git.head_moved",
        subject: { type: "repo", id: "{{event.projectId}}" },
        input: "={ head: event.head, branch: event.branch }",
        onExisting: "restart",
      },
    ],
    onFailure: [{ id: "crashed", type: "notify", name: "Run failed", notes: "Says the fix loop itself failed, and where.", config: { level: "error", title: "Fix until green failed", body: "{{event.error}}" } }],
    nodes: [
      {
        id: "test",
        type: "agent.run",
        name: "Run the tests",
        notes: "Runs the suite in a worktree at the new commit; changes nothing yet.",
        config: {
          thread: "run",
          worktree: true,
          prompt: "Run this project's test suite (the command is in AGENT.md or the package manifest). Do not change any file. Answer with whether everything passed and a summary of any failures.",
          context: "={ head: input.head, branch: input.branch }",
          schema: FIX_SCHEMA,
        },
      },
      { id: "green", type: "if", name: "Green?", notes: "Already passing: nothing to fix.", config: { condition: "last.object.passed == true" } },
      { id: "count", type: "set", name: "Count the attempt", notes: "Adds one to state.attempts.", config: { ops: [{ path: "attempts", op: "inc", value: 1 }] } },
      { id: "budget", type: "if", name: "Attempts left?", notes: "Stops looping once maxAttempts fixes were tried.", config: { condition: "state.attempts <= settings.maxAttempts" } },
      {
        id: "fix",
        type: "agent.run",
        name: "Fix and re-test",
        notes: "Finds the cause, fixes it in the worktree, commits, and runs the suite again.",
        config: {
          thread: "run",
          worktree: true,
          prompt: "The tests failed. Find the root cause, fix it (never by skipping or weakening a test), commit on the worktree branch, and run the full suite again. Answer with whether it now passes and what you changed.",
          schema: FIX_SCHEMA,
        },
      },
      { id: "fixed", type: "if", name: "Passing now?", notes: "Green goes to review; still red loops back to count another attempt.", config: { condition: "last.object.passed == true" } },
      { id: "merge", type: "ask", name: "Merge the fix?", notes: "Shows the fix; nothing lands on the branch until you approve.", config: { kind: "approval", title: "Tests fixed on {{input.branch}}: merge?", body: "{{nodes.fix.object.summary}}", timeoutMinutes: 1440 } },
      { id: "land", type: "agent.run", name: "Merge", notes: "Merges the worktree branch into the original branch without pushing.", config: { thread: "run", prompt: "Merge your worktree branch into the branch in Context. Do not push. Answer with the merge commit." , context: "={ branch: input.branch }" } },
      { id: "giveup", type: "notify", name: "Hand it over", notes: "Out of attempts: tells you what failed and what was tried.", config: { level: "error", title: "Could not fix tests on {{input.branch}}", body: "{{nodes.fix.object.summary}}" } },
      { id: "done", type: "end", name: "Done", notes: "Ends the run.", config: {} },
    ],
    edges: [
      { id: "e1", source: "test", sourcePort: "completed", target: "green" },
      { id: "e2", source: "green", sourcePort: "true", target: "done" },
      { id: "e3", source: "green", sourcePort: "false", target: "count" },
      { id: "e4", source: "count", target: "budget" },
      { id: "e5", source: "budget", sourcePort: "true", target: "fix" },
      { id: "e6", source: "budget", sourcePort: "false", target: "giveup" },
      { id: "e7", source: "fix", sourcePort: "completed", target: "fixed" },
      { id: "e8", source: "fix", sourcePort: "failed", target: "giveup" },
      { id: "e9", source: "fixed", sourcePort: "true", target: "merge" },
      { id: "e10", source: "fixed", sourcePort: "false", target: "count" },
      { id: "e11", source: "merge", sourcePort: "approve", target: "land" },
      { id: "e12", source: "merge", sourcePort: "reject", target: "done" },
      { id: "e13", source: "merge", sourcePort: "timeout", target: "done" },
      { id: "e14", source: "land", sourcePort: "completed", target: "done" },
    ],
  },
};

const FINDINGS_SCHEMA = {
  type: "object",
  properties: { blocking: { type: "number" }, findings: { type: "string" } },
  required: ["blocking", "findings"],
};

/** Review panel: security and correctness reviewers in separate threads, then one synthesised review. */
const PR_REVIEW_PANEL: SignalTemplate = {
  slug: "pr-review-panel",
  name: "PR review panel",
  category: "code",
  description: "Three passes on every PR: security, correctness, then one synthesised review posted on the PR.",
  details: "A GitHub pull request webhook starts the run. A security reviewer and a correctness reviewer each read the PR in a fresh thread, so neither anchors on the other; a lead reviewer merges their findings, drops duplicates and posts one review. Blocking findings notify you. Closing the PR cancels the run.\n\n**Set up**: publish, mint the trigger's HMAC secret, add a GitHub webhook for *Pull requests*. Set a different Agent/Profile on each reviewer step for a real second opinion.",
  setup: ["A GitHub MCP server linked to the signal (or `gh` on the agent's PATH)", "A GitHub webhook with the trigger's HMAC secret"],
  askSecrets: ["github"],
  definition: {
    schemaVersion: D,
    triggers: [
      {
        id: "github",
        type: "webhook",
        auth: "hmac",
        secretPrompt: { label: "GitHub webhook secret", hint: "Any long random string you invent here — then paste the same value into the GitHub webhook's Secret field. Leave empty to mint one later on the Triggers tab." },
        subject: { type: "pr", id: "{{body.repository.full_name}}#{{body.pull_request.number}}" },
        input: "={ repo: body.repository.full_name, number: body.pull_request.number, title: body.pull_request.title, action: body.action }",
        onExisting: "restart",
      },
    ],
    interrupts: [{ id: "closed", event: "webhook.github", when: "event.action == \"closed\"", action: "cancel" }],
    nodes: [
      { id: "relevant", type: "if", name: "Opened or pushed?", notes: "Only a new PR or new commits are reviewed.", config: { condition: "input.action == \"opened\" || input.action == \"synchronize\" || input.action == \"reopened\"" } },
      {
        id: "security",
        type: "agent.run",
        name: "Security pass",
        notes: "A fresh thread reads the diff for injection, auth, secrets and unsafe input only.",
        config: {
          thread: "new",
          prompt: "Review the pull request in Context for security only: injection, auth and permission checks, secrets, unsafe deserialisation, untrusted input reaching a shell, path or query. Do not post anything. Answer with the count of blocking findings and each finding with file:line.",
          context: "={ repo: input.repo, number: input.number }",
          schema: FINDINGS_SCHEMA,
        },
      },
      {
        id: "correctness",
        type: "agent.run",
        name: "Correctness pass",
        notes: "A second fresh thread reads for bugs, edge cases, regressions and missing tests.",
        config: {
          thread: "new",
          prompt: "Review the pull request in Context for correctness only: logic bugs, unhandled edge cases, regressions, race conditions, missing tests. Do not post anything. Answer with the count of blocking findings and each finding with file:line.",
          context: "={ repo: input.repo, number: input.number }",
          schema: FINDINGS_SCHEMA,
        },
      },
      {
        id: "synth",
        type: "agent.run",
        name: "Synthesise and post",
        notes: "Verifies both reviewers' findings, drops duplicates and false positives, posts one review.",
        config: {
          thread: "run",
          prompt: "Two reviewers looked at the pull request in Context. Verify each of their findings against the code, drop duplicates and false positives, then post one review on the PR, worst first. Answer with your verdict.",
          context: "={ repo: input.repo, number: input.number, security: nodes.security.object.findings, correctness: nodes.correctness.object.findings }",
          schema: VERDICT_SCHEMA,
        },
      },
      { id: "blocking", type: "if", name: "Changes requested?", notes: "A changes verdict interrupts you; anything else ends quietly.", config: { condition: "last.object.verdict == \"changes\"" } },
      { id: "alert", type: "notify", name: "Flag it", notes: "Tells you the PR has blocking findings.", config: { level: "warn", title: "Changes requested: {{input.title}}", body: "{{nodes.synth.object.summary}}" } },
      { id: "failed", type: "notify", name: "Tell me", notes: "A review pass failed, with the error.", config: { level: "error", title: "PR review panel failed", body: "{{subject.id}}: {{last.error}}" } },
      { id: "done", type: "end", name: "Done", notes: "Ends the run.", config: {} },
    ],
    edges: [
      { id: "e1", source: "relevant", sourcePort: "true", target: "security" },
      { id: "e2", source: "relevant", sourcePort: "false", target: "done" },
      { id: "e3", source: "security", sourcePort: "completed", target: "correctness" },
      { id: "e4", source: "security", sourcePort: "failed", target: "failed" },
      { id: "e5", source: "correctness", sourcePort: "completed", target: "synth" },
      { id: "e6", source: "correctness", sourcePort: "failed", target: "failed" },
      { id: "e7", source: "synth", sourcePort: "completed", target: "blocking" },
      { id: "e8", source: "synth", sourcePort: "failed", target: "failed" },
      { id: "e9", source: "blocking", sourcePort: "true", target: "alert" },
      { id: "e10", source: "blocking", sourcePort: "false", target: "done" },
    ],
  },
};

/** Incident response: debounced uptime alerts, an agent investigation and a human-chosen action with escalation. */
const INCIDENT_RESPONSE: SignalTemplate = {
  slug: "incident-response",
  name: "Incident response",
  category: "ops",
  description: "Alert only after N failed checks in a row, investigate with an agent, then let you pick the remedy.",
  details: "Checks `url` every 2 minutes and counts consecutive failures in a shared counter, so one blip is ignored. At `threshold` failures an agent investigates (logs, recent commits, process state) without changing anything and proposes a remedy. You pick on the Asks tab: run the remedy, roll back the last deploy, or ignore. No answer within 15 minutes escalates with a louder notification. A healthy check resets the counter.\n\n**Set up**: set `url` and `threshold` in Settings; give the agent shell or MCP access to the host.",
  setup: ["Shell or MCP access to the service host for the agent"],
  settings: { url: "https://example.com/health", threshold: 3 },
  definition: {
    schemaVersion: D,
    settingsSchema: { type: "object", properties: { url: { type: "string" }, threshold: { type: "number", minimum: 1 } }, required: ["url"] },
    triggers: [{ id: "every2", type: "schedule", everyMinutes: 2 }],
    nodes: [
      { id: "ping", type: "http", name: "Check health", notes: "A plain GET on the health URL.", config: { method: "GET", url: "{{settings.url}}" } },
      { id: "ok", type: "if", name: "Healthy?", notes: "2xx is healthy.", config: { condition: "last.status >= 200 && last.status < 300" } },
      { id: "reset", type: "counter", name: "Reset the streak", notes: "A healthy answer clears the failure streak.", config: { key: "incident:{{settings.url}}", op: "reset" } },
      { id: "bump", type: "counter", name: "Count the failure", notes: "Adds one to the consecutive failure streak.", config: { key: "incident:{{settings.url}}", op: "inc" } },
      { id: "trip", type: "if", name: "Threshold reached?", notes: "Fires exactly once per streak, when it reaches the threshold.", config: { condition: "last.value == settings.threshold" } },
      {
        id: "investigate",
        type: "agent.run",
        name: "Investigate",
        notes: "Reads logs, recent commits and process state; proposes a remedy, changes nothing.",
        config: {
          thread: "new",
          prompt: "The service in Context has failed its health check several times in a row. Investigate without changing anything: logs, recent commits and deploys, process and resource state. Answer with the likely cause and one concrete remedy command.",
          context: "={ url: settings.url, streak: nodes.bump.value }",
          schema: { type: "object", properties: { cause: { type: "string" }, remedy: { type: "string" } }, required: ["cause", "remedy"] },
          timeoutMinutes: 15,
        },
      },
      {
        id: "decide",
        type: "ask",
        name: "Pick the remedy",
        notes: "You choose: run the proposed remedy, roll back, or ignore. 15 minutes without an answer escalates.",
        config: { kind: "approval", title: "Down: {{settings.url}}", body: "Cause: {{last.object.cause}}\n\nRemedy: {{last.object.remedy}}", outcomes: ["remedy", "rollback", "ignore"], timeoutMinutes: 15 },
      },
      { id: "apply", type: "agent.run", name: "Apply the remedy", notes: "Runs the remedy it proposed and re-checks health.", config: { thread: "run", prompt: "Apply the remedy you proposed, then request the health URL again. Answer with what you ran and whether it is healthy now.", context: "={ remedy: nodes.investigate.object.remedy, url: settings.url }" } },
      { id: "rollback", type: "agent.run", name: "Roll back", notes: "Reverts to the previous deploy and re-checks health.", config: { thread: "run", prompt: "Roll the service back to its previous deploy, then request the health URL again. Answer with what you ran and whether it is healthy now.", context: "={ url: settings.url }" } },
      { id: "report", type: "notify", name: "Report", notes: "Says what was done and the result.", config: { level: "info", title: "Incident action taken: {{settings.url}}", body: "{{last.text}}" } },
      { id: "escalate", type: "notify", name: "Escalate", notes: "Nobody answered: a louder alert with the diagnosis.", config: { level: "error", title: "UNANSWERED incident: {{settings.url}}", body: "{{nodes.investigate.object.cause}}" } },
      { id: "blind", type: "notify", name: "Alert without diagnosis", notes: "The investigation failed: alert with the raw status.", config: { level: "error", title: "Down: {{settings.url}}", body: "Status {{nodes.ping.status}}; investigation failed: {{last.error}}" } },
      { id: "done", type: "end", name: "Done", notes: "Ends the run.", config: {} },
    ],
    edges: [
      { id: "e1", source: "ping", target: "ok" },
      { id: "e2", source: "ping", sourcePort: "error", target: "bump" },
      { id: "e3", source: "ok", sourcePort: "true", target: "reset" },
      { id: "e4", source: "ok", sourcePort: "false", target: "bump" },
      { id: "e5", source: "reset", target: "done" },
      { id: "e6", source: "bump", target: "trip" },
      { id: "e7", source: "trip", sourcePort: "true", target: "investigate" },
      { id: "e8", source: "trip", sourcePort: "false", target: "done" },
      { id: "e9", source: "investigate", sourcePort: "completed", target: "decide" },
      { id: "e10", source: "investigate", sourcePort: "failed", target: "blind" },
      { id: "e11", source: "decide", sourcePort: "remedy", target: "apply" },
      { id: "e12", source: "decide", sourcePort: "rollback", target: "rollback" },
      { id: "e13", source: "decide", sourcePort: "ignore", target: "done" },
      { id: "e14", source: "decide", sourcePort: "timeout", target: "escalate" },
      { id: "e15", source: "apply", sourcePort: "completed", target: "report" },
      { id: "e16", source: "rollback", sourcePort: "completed", target: "report" },
    ],
  },
};

/** Feature pipeline: plan, human review with feedback loop, build in a worktree, independent review loop. */
const FEATURE_PIPELINE: SignalTemplate = {
  slug: "feature-pipeline",
  name: "Spec, build, review",
  category: "agents",
  description: "Start with a feature: plan it, revise with your feedback, build in a worktree, review independently, iterate.",
  details: "Start it with `{ \"feature\": \"...\" }`. An agent writes an implementation plan; you approve it, reject it, or send it back with feedback on a form, as many times as needed. The approved plan is built on a git worktree branch. A reviewer in a fresh thread checks the branch against the plan; a changes verdict goes back to the builder, at most `maxRounds` times. Nothing is merged or pushed.\n\n**Set up**: publish, then Start with a feature description.",
  setup: ["A project with a git repository"],
  settings: { maxRounds: 3 },
  definition: {
    schemaVersion: D,
    maxAgeDays: 14,
    settingsSchema: { type: "object", properties: { maxRounds: { type: "number", minimum: 1, maximum: 10 } } },
    triggers: [{ id: "start", type: "manual", inputSchema: { type: "object", properties: { feature: { type: "string" } }, required: ["feature"] } }],
    nodes: [
      {
        id: "plan",
        type: "agent.run",
        name: "Plan",
        notes: "Reads the codebase and writes a step-by-step plan: files, approach, tests, risks.",
        config: {
          thread: "run",
          prompt: "Plan the feature in Context: read the relevant code, then write a step-by-step implementation plan naming the files to change, the approach, the tests to add and the risks. Do not edit anything. Answer with the plan in Markdown.",
          context: "={ feature: input.feature }",
          schema: { type: "object", properties: { plan: { type: "string" } }, required: ["plan"] },
        },
      },
      {
        id: "review-plan",
        type: "ask",
        name: "Review the plan",
        notes: "Approve, reject, or revise with feedback; revise loops back to the planner.",
        config: {
          kind: "form",
          title: "Plan: {{input.feature}}",
          body: "{{last.object.plan}}",
          fields: [{ key: "feedback", label: "Feedback (for revise)", kind: "textarea" }],
          outcomes: ["approve", "revise", "reject"],
        },
      },
      {
        id: "replan",
        type: "agent.run",
        name: "Revise the plan",
        notes: "Rewrites the plan to address your feedback.",
        config: {
          thread: "run",
          prompt: "Revise your plan to address the feedback in Context. Answer with the full revised plan in Markdown.",
          context: "={ feedback: last.values.feedback }",
          schema: { type: "object", properties: { plan: { type: "string" } }, required: ["plan"] },
        },
      },
      {
        id: "build",
        type: "agent.run",
        name: "Build",
        notes: "Implements the approved plan on a worktree branch, with tests, and commits.",
        config: {
          thread: "run",
          worktree: true,
          prompt: "Implement the approved plan on your worktree branch, add the tests it names, run the suite, and commit. Do not push. If Context carries review findings, address every one. Answer with the branch name and a summary.",
          context: "={ findings: nodes.review.object.summary }",
        },
      },
      { id: "round", type: "set", name: "Count the round", notes: "Adds one to state.rounds.", config: { ops: [{ path: "rounds", op: "inc", value: 1 }] } },
      {
        id: "review",
        type: "agent.run",
        name: "Independent review",
        notes: "A fresh thread reviews the branch against the feature request and reports a verdict.",
        config: {
          thread: "new",
          prompt: "Review the most recent worktree branch in this repository against the feature in Context: correctness, tests, and fit with the codebase's conventions. Do not edit anything. Answer with your verdict and the findings worst first.",
          context: "={ feature: input.feature, build: nodes.build.text }",
          schema: VERDICT_SCHEMA,
        },
      },
      { id: "verdict", type: "if", name: "Changes needed?", notes: "A changes verdict goes back to the builder while rounds remain.", config: { condition: "last.object.verdict == \"changes\" && state.rounds < settings.maxRounds" } },
      { id: "ready", type: "notify", name: "Ready", notes: "Tells you the branch is built and reviewed.", config: { level: "info", title: "Built: {{input.feature}}", body: "{{nodes.review.object.summary}}" } },
      { id: "failed", type: "notify", name: "Tell me", notes: "A step failed, with the error.", config: { level: "error", title: "Feature pipeline failed", body: "{{last.error}}" } },
      { id: "done", type: "end", name: "Done", notes: "Ends the run.", config: {} },
    ],
    edges: [
      { id: "e1", source: "plan", sourcePort: "completed", target: "review-plan" },
      { id: "e2", source: "plan", sourcePort: "failed", target: "failed" },
      { id: "e3", source: "review-plan", sourcePort: "approve", target: "build" },
      { id: "e4", source: "review-plan", sourcePort: "revise", target: "replan" },
      { id: "e5", source: "review-plan", sourcePort: "reject", target: "done" },
      { id: "e6", source: "replan", sourcePort: "completed", target: "review-plan" },
      { id: "e7", source: "build", sourcePort: "completed", target: "round" },
      { id: "e8", source: "build", sourcePort: "failed", target: "failed" },
      { id: "e9", source: "round", target: "review" },
      { id: "e10", source: "review", sourcePort: "completed", target: "verdict" },
      { id: "e11", source: "review", sourcePort: "failed", target: "failed" },
      { id: "e12", source: "verdict", sourcePort: "true", target: "build" },
      { id: "e13", source: "verdict", sourcePort: "false", target: "ready" },
    ],
  },
};

/** Nightly tech-debt sweep: one risk-classified improvement per night, low risk fixed, high risk filed. */
const TECH_DEBT_SWEEP: SignalTemplate = {
  slug: "tech-debt-sweep",
  name: "Nightly tech-debt sweep",
  category: "code",
  description: "Each night pick one improvement; fix low-risk ones in a worktree, file the rest as cards, log it all.",
  details: "At 02:00 an agent picks the single most valuable piece of tech debt it can find (dead code, a missing test, a confusing function). The decision model rates its risk: low risk is fixed on a worktree branch and filed as a card to review; high risk is filed as a card with the analysis only. Every finding is saved to the project's knowledge base so the next night does not pick it again. A night the server was off is skipped, not caught up.\n\n**Set up**: pick a decision model, then publish and activate.",
  setup: ["A decision model (Settings > Models)", "A task board"],
  definition: {
    schemaVersion: D,
    triggers: [{ id: "nightly", type: "schedule", cron: "0 2 * * *", tz: "UTC", catchup: "none" }],
    nodes: [
      {
        id: "find",
        type: "agent.run",
        name: "Find one improvement",
        notes: "Searches the knowledge base for past sweeps, then picks one new improvement; edits nothing.",
        config: {
          thread: "run",
          prompt: "Search the project knowledge base for entries tagged tech-debt so you do not repeat one. Then find the single most valuable tech-debt improvement in this codebase. Do not edit anything. Answer with a title, where it is, why it matters and how to fix it.",
          schema: { type: "object", properties: { title: { type: "string" }, analysis: { type: "string" } }, required: ["title", "analysis"] },
        },
      },
      {
        id: "risk",
        type: "ai.classify",
        name: "Rate the risk",
        notes: "Is the fix safe to make unattended?",
        config: {
          state: "={ title: last.object.title, analysis: last.object.analysis }",
          questions: [{ id: "safe", type: "noul", question: "Is this a small, behaviour-preserving change that is safe to make without a human designing it?", threshold: 0.75 }],
        },
      },
      { id: "remember", type: "knowledge.add", name: "Remember it", notes: "Saves the finding so later sweeps skip it.", config: { title: "Tech debt: {{nodes.find.object.title}}", content: "=nodes.find.object.analysis", tags: ["tech-debt", "signal"] } },
      { id: "gate", type: "if", name: "Safe?", notes: "Safe fixes are made; risky ones are only filed.", config: { condition: "nodes.risk.safe.flag" } },
      { id: "fix", type: "agent.run", name: "Fix it", notes: "Makes the change on a worktree branch, runs the tests and commits.", config: { thread: "run", worktree: true, prompt: "Make the improvement you found on your worktree branch, run the test suite, and commit if it passes. Do not push. Answer with the branch and the test result." } },
      { id: "card-fix", type: "task.create", name: "File for review", notes: "A card pointing at the branch to review and merge.", config: { title: "Review tech-debt fix: {{nodes.find.object.title}}", description: "{{nodes.fix.text}}", labels: ["tech-debt", "signal"] } },
      { id: "card-plan", type: "task.create", name: "File for a human", notes: "A card with the analysis for someone to design.", config: { title: "Tech debt: {{nodes.find.object.title}}", description: "{{nodes.find.object.analysis}}", labels: ["tech-debt", "signal"] } },
      { id: "done", type: "end", name: "Done", notes: "Ends the run.", config: {} },
    ],
    edges: [
      { id: "e1", source: "find", sourcePort: "completed", target: "risk" },
      { id: "e2", source: "risk", target: "remember" },
      { id: "e3", source: "remember", target: "gate" },
      { id: "e4", source: "gate", sourcePort: "true", target: "fix" },
      { id: "e5", source: "gate", sourcePort: "false", target: "card-plan" },
      { id: "e6", source: "fix", sourcePort: "completed", target: "card-fix" },
      { id: "e7", source: "fix", sourcePort: "failed", target: "card-plan" },
      { id: "e8", source: "card-fix", target: "done" },
      { id: "e9", source: "card-plan", target: "done" },
    ],
  },
};

/** Stale PR shepherd: polls GitHub's API for open PRs, nudges ones idle past a threshold. */
const STALE_PR_SHEPHERD: SignalTemplate = {
  slug: "stale-pr-shepherd",
  name: "Stale PR shepherd",
  category: "code",
  description: "Poll GitHub for open PRs; when one sits idle, an agent works out what blocks it and tells you.",
  details: "Every 30 minutes polls the GitHub REST API for the repository's open pull requests, authenticated with the `githubToken` setting (never stored in the definition). Each PR is a run; it waits `idleHours` for the PR to change (a new revision restarts the wait). If it does not change, an agent reads the PR, its checks and comments and says what is blocking it and who should act. A PR that leaves the list (merged or closed) ends its run.\n\n**Set up**: set `repo` (owner/name), `githubToken` and `idleHours` in Settings.",
  setup: ["A GitHub token with read access, in the `githubToken` setting"],
  settings: { repo: "owner/name", githubToken: "", idleHours: 48 },
  definition: {
    schemaVersion: D,
    settingsSchema: {
      type: "object",
      properties: { repo: { type: "string" }, githubToken: { type: "string", format: "password" }, idleHours: { type: "number", minimum: 1 } },
      required: ["repo", "githubToken"],
    },
    triggers: [
      {
        id: "open",
        type: "poll",
        everyMinutes: 30,
        source: { kind: "http", method: "GET", url: "https://api.github.com/repos/{{settings.repo}}/pulls?state=open&per_page=100", headers: { Accept: "application/vnd.github+json" }, credential: { setting: "githubToken", scheme: "bearer" } },
        items: "result",
        subject: { type: "pr", id: "{{settings.repo}}#{{item.number}}" },
        input: "={ number: item.number, title: item.title, author: item.user.login, url: item.html_url, updated: item.updated_at }",
        revision: "item.updated_at",
        signalMissing: true,
      },
    ],
    interrupts: [{ id: "gone", event: "subject.missing", action: "cancel" }],
    nodes: [
      { id: "idle", type: "wait", name: "Wait for idleness", notes: "Waits idleHours; any change to the PR restarts the run and the wait.", config: { until: "=addMinutes(now(), settings.idleHours * 60)" } },
      {
        id: "diagnose",
        type: "agent.run",
        name: "What is blocking it?",
        notes: "Reads the PR, its checks and comments; names the blocker and who should act.",
        config: {
          thread: "run",
          prompt: "The pull request in Context has had no activity for a while. Read it, its CI checks and its review comments. Do not comment on it. Answer in two sentences: what is blocking it, and who should act next.",
          context: "={ repo: settings.repo, number: input.number, title: input.title, author: input.author }",
        },
      },
      { id: "nudge", type: "notify", name: "Nudge me", notes: "Sends the blocker with a link to the PR.", config: { level: "warn", title: "Stale PR: {{input.title}}", body: "{{last.text}}\n\n{{input.url}}" } },
    ],
    edges: [
      { id: "e1", source: "idle", target: "diagnose" },
      { id: "e2", source: "diagnose", sourcePort: "completed", target: "nudge" },
    ],
  },
};

/** Security sweep: weekly scan; criticals go through a form-gated fix in a worktree. */
const SECURITY_SWEEP: SignalTemplate = {
  slug: "security-sweep",
  name: "Weekly security sweep",
  category: "code",
  description: "Weekly code and dependency scan; pick which critical findings to fix, fixed on a worktree branch.",
  details: "Sundays at 03:00 an agent scans the code (secrets, injection, auth gaps) and the dependency audit. Nothing critical: a quiet info notification. Critical findings open a form on the Asks tab where you list which to fix; the agent fixes exactly those on a worktree branch with tests and files a card to review. No answer within 3 days ends the run with a reminder.\n\n**Set up**: publish and activate.",
  setup: ["A task board"],
  definition: {
    schemaVersion: D,
    triggers: [{ id: "weekly", type: "schedule", cron: "0 3 * * 0", tz: "UTC", catchup: "once" }],
    onFailure: [{ id: "crashed", type: "notify", name: "Sweep failed", notes: "Says the sweep failed, and where.", config: { level: "error", title: "Security sweep failed", body: "{{event.error}}" } }],
    nodes: [
      {
        id: "scan",
        type: "agent.run",
        name: "Scan",
        notes: "Scans code and dependencies; numbers each finding and counts the critical ones. Edits nothing.",
        config: {
          thread: "run",
          prompt: "Do a security sweep of this repository: committed secrets, injection (shell, SQL, path), missing auth or permission checks, unsafe deserialisation, and the package manager's audit. Do not edit anything. Answer with the number of critical findings and a numbered list of every finding with severity and file:line.",
          schema: { type: "object", properties: { critical: { type: "number" }, report: { type: "string" } }, required: ["critical", "report"] },
        },
      },
      { id: "any", type: "if", name: "Anything critical?", notes: "No criticals: just the report.", config: { condition: "last.object.critical > 0" } },
      { id: "fyi", type: "notify", name: "Weekly report", notes: "The routine summary.", config: { level: "info", title: "Security sweep: nothing critical", body: "{{nodes.scan.object.report}}" } },
      {
        id: "pick",
        type: "ask",
        name: "Pick what to fix",
        notes: "A form: list the finding numbers to fix. Three days without an answer ends the run.",
        config: {
          kind: "form",
          title: "Security sweep: {{nodes.scan.object.critical}} critical",
          body: "{{nodes.scan.object.report}}",
          fields: [{ key: "fix", label: "Finding numbers to fix (e.g. 1, 3)", kind: "text", required: true }],
          timeoutMinutes: 4320,
        },
      },
      { id: "fix", type: "agent.run", name: "Fix the picked ones", notes: "Fixes exactly the chosen findings on a worktree branch, with tests, and commits.", config: { thread: "run", worktree: true, prompt: "Fix exactly the findings whose numbers are in Context, on your worktree branch, adding a test for each where possible. Run the suite and commit. Do not push. Answer with the branch and what you fixed.", context: "={ fix: last.values.fix }" } },
      { id: "card", type: "task.create", name: "File for review", notes: "A card to review and merge the security fixes.", config: { title: "Review security fixes", description: "{{last.text}}", labels: ["security", "signal"] } },
      { id: "remind", type: "notify", name: "Remind me", notes: "The criticals were never triaged.", config: { level: "warn", title: "Security findings untriaged", body: "{{nodes.scan.object.report}}" } },
      { id: "done", type: "end", name: "Done", notes: "Ends the run.", config: {} },
    ],
    edges: [
      { id: "e1", source: "scan", sourcePort: "completed", target: "any" },
      { id: "e2", source: "any", sourcePort: "true", target: "pick" },
      { id: "e3", source: "any", sourcePort: "false", target: "fyi" },
      { id: "e4", source: "pick", sourcePort: "submit", target: "fix" },
      { id: "e5", source: "pick", sourcePort: "timeout", target: "remind" },
      { id: "e6", source: "fix", sourcePort: "completed", target: "card" },
      { id: "e7", source: "card", target: "done" },
    ],
  },
};

/** Ports that mean a step did not do its job, per node type. */
const FAILURE_PORTS: Record<string, string> = { "agent.run": "failed", http: "error", tool: "error", "knowledge.add": "error", "task.create": "error" };

/**
 * Every preset reports its failures: a failure port left unconnected (which
 * ends the run silently) is routed to one shared notify step, and a run that
 * fails outright gets an onFailure notify. Explicit wiring in a template wins.
 */
function withFailureHandling(t: SignalTemplate): SignalTemplate {
  const def = t.definition;
  const open = def.nodes.filter((n) => FAILURE_PORTS[n.type] && !def.edges.some((e) => e.source === n.id && e.sourcePort === FAILURE_PORTS[n.type]));
  const nodes = [...def.nodes];
  const edges = [...def.edges];
  if (open.length > 0) {
    nodes.push({ id: "step-failed", type: "notify", name: "Report the failure", notes: "Any step without its own failure path lands here: tells you which step failed and why.", config: { level: "error", title: `${t.name}: a step failed`, body: "{{subject.id}}: {{last.error}}" } });
    for (const n of open) edges.push({ id: `fail-${n.id}`, source: n.id, sourcePort: FAILURE_PORTS[n.type], target: "step-failed" });
  }
  const onFailure = def.onFailure ?? [{ id: "run-failed", type: "notify", name: "Run failed", notes: "The run itself failed (an expression, a limit, a crash): tells you where.", config: { level: "error", title: `${t.name} failed`, body: "{{event.node}}: {{event.error}}" } }];
  return { ...t, definition: { ...def, nodes, edges, onFailure } };
}

/**
 * One idea a day, three triggers, and the steps they can share.
 *
 * **Three triggers**, not one chain: X at 12:00, LinkedIn at 15:00, Facebook at
 * 18:00, each with its own `jitterMinutes`, each starting its own run. A run
 * that fails on one platform cannot take the other two with it, each is its own
 * row in the Runs tab, and a server restart affects only the run that was live.
 *
 * **What they share is the head**: every trigger enters `day`, which computes
 * the day's subject and angle once, and then `which` routes on the trigger's own
 * id (`input`) to that platform's branch. So the three platform branches are
 * three voices on one idea, with no duplicated compute.
 *
 * **The idea is derived, not stored.** A run cannot hand state to another run,
 * and the counter store is numeric, so a random draw per run would put three
 * unrelated subjects on one day. Instead both are a pure function of the local
 * date — `floor(dayStart / 86400000)` indexes `settings.subjects`, and a second
 * stride indexes `settings.angles` — so the 12:00, 15:00 and 18:00 runs
 * independently compute the same pair. The trade is that the sequence is fixed
 * by the calendar rather than shuffled; `settings.subjects` changes it, and a
 * manual start of a specific platform still runs on the same day's idea.
 *
 * **Nothing is published.** Every branch ends in a pushed notification holding
 * the draft, so the whole signal runs today with no credential and no account.
 */
const SOCIAL_DAILY_POST: SignalTemplate = {
  slug: "social-daily-post",
  name: "Daily social post",
  category: "ops",
  description: "Once a day per platform, at each platform's own hour, draft from a shared subject list and hand you each draft.",
  details: [
    "X at 12:00, LinkedIn at 15:00, Facebook at 18:00 by default, each with its own random window. The three share one idea for the day — computed, not drawn per run — and each drafts it in its own voice.",
    "",
    "**Handles**: a platform switched off ends before spending a turn; each trigger is an independent run, so one platform's failure is only that platform's; the day's subject and angle are the same in every run of that day.",
    "",
    "**Set up**: set `subjects`, `angles`, `subject`, `platformNames`, `tz` and the `platforms` switches on the signal's Settings page, and each trigger's hour in the builder. **Nothing is published anywhere**: every branch ends in a notification holding the draft.",
  ].join("\n"),
  setup: [
    "Subjects, angles, a subject line, platform labels, a timezone and the `platforms` switches (Settings page)",
    "Each trigger's hour (builder)",
    "Nothing else: a branch without credentials still runs and still drafts",
  ],
  settings: {
    subjects: [
      "a lesson learned this week",
      "a tool worth trying",
      "a mistake worth sharing",
      "a pattern worth naming",
    ],
    angles: [
      "Open on the concrete detail — the number, the command, the error — not the conclusion.",
      "Open on what you got wrong, then what fixed it.",
      "Say the thing flatly in one line, then spend the rest earning it.",
      "Name the obvious approach, then say why this one beat it.",
      "Answer the question people actually ask about this.",
      "Start from the moment it broke.",
    ],
    subject: "One concrete thing you learned or did.",
    tz: "Africa/Cairo",
    platformNames: {
      x: "X, where the limit is 280 characters and terse wins",
      linkedin: "LinkedIn, where people read a paragraph or two and respond to specifics",
      facebook: "a Facebook Page, where the voice is warmer and more conversational",
    },
    platforms: { x: true, linkedin: false, facebook: false },
  },
  definition: {
    schemaVersion: D,
    settingsSchema: {
      type: "object",
      properties: {
        subjects: { type: "array", items: { type: "string" }, description: "What a day's post may be about; the day picks one, the same for every platform." },
        angles: { type: "array", items: { type: "string" }, description: "How the post may open; the day picks one too, on its own stride." },
        subject: { type: "string", description: "The instruction given to every platform with the day's subject." },
        platformNames: {
          type: "object",
          description: "What each platform is called in the words the model sees.",
          properties: {
            x: { type: "string", description: "e.g. X: 280 characters, terse." },
            linkedin: { type: "string", description: "e.g. LinkedIn: a paragraph or two." },
            facebook: { type: "string", description: "e.g. a Facebook Page: warmer, conversational." },
          },
        },
        tz: { type: "string", description: "IANA timezone the day is read in, e.g. Africa/Cairo. Also the triggers' timezone." },
        platforms: {
          type: "object",
          description: "Which platforms draft. Off is a branch that ends before spending a turn.",
          properties: {
            x: { type: "boolean", description: "Draft for X." },
            linkedin: { type: "boolean", description: "Draft for LinkedIn." },
            facebook: { type: "boolean", description: "Draft for a Facebook Page." },
          },
        },
      },
      required: ["subjects", "subject"],
    },
    triggers: [
      { id: "x", type: "schedule", cron: "0 12 * * *", tz: "=settings.tz", catchup: "none", jitterMinutes: 120, entry: "day", input: "x" },
      { id: "linkedin", type: "schedule", cron: "0 15 * * *", tz: "=settings.tz", catchup: "none", jitterMinutes: 120, entry: "day", input: "linkedin" },
      { id: "facebook", type: "schedule", cron: "0 18 * * *", tz: "=settings.tz", catchup: "none", jitterMinutes: 120, entry: "day", input: "facebook" },
    ],
    nodes: [
      {
        id: "day",
        type: "compute",
        name: "The day's idea",
        notes: "Shared by every platform: drawn from the local date, not from a random walk, so the 12:00, 15:00 and 18:00 runs independently arrive at the same subject and angle without sharing any state.",
        config: {
          value: {
            subject: "=at(settings.subjects, floor(toMs(fromLocal(localDate(now(), settings.tz), \"00:00\", settings.tz)) / 86400000) % len(settings.subjects))",
            angle: "=at(settings.angles, (floor(toMs(fromLocal(localDate(now(), settings.tz), \"00:00\", settings.tz)) / 86400000) * 7 + 3) % len(settings.angles))",
          },
        },
      },
      {
        id: "which",
        type: "decision",
        name: "Which platform fired, and is its lane on?",
        notes: "Each trigger carries its own id as the run's input, so one shared head reaches three independent branches. settings.platforms switches a lane: off ends the run before spending an agent turn, and the other lanes are unaffected.",
        config: {
          inputs: [
            { id: "platform", label: "Platform", value: "=input" },
            { id: "on", label: "Lane on", value: "=settings.platforms[input] == true" },
          ],
          rules: [
            { label: "X, on", when: { platform: "x", on: true }, port: "x" },
            { label: "X, off", when: { platform: "x" }, port: "x_off" },
            { label: "LinkedIn, on", when: { platform: "linkedin", on: true }, port: "linkedin" },
            { label: "LinkedIn, off", when: { platform: "linkedin" }, port: "linkedin_off" },
            { label: "Facebook, on", when: { platform: "facebook", on: true }, port: "facebook" },
            { label: "Facebook, off", when: { platform: "facebook" }, port: "facebook_off" },
          ],
        },
      },
      {
        id: "x-write",
        type: "agent.run",
        name: "Write for X",
        notes: "Writes from the day's shared idea and publishes nothing. Read only, so the branch runs today with no credential.",
        config: {
          thread: "run",
          prompt: [
            "You are not summarising, announcing or recommending. You are one person telling another something they will use. Write it the way you would say it out loud to a colleague who asked.",
            "",
            "Write it for {{platform}} specifically: its length, its rhythm, who reads it there.",
            "",
            "The voice:",
            "- Start in the middle of the thing. The first sentence is the fact, the number, the mistake, the command — not a lead-in to it.",
            "- Short sentences. One idea each. Vary the length; a three-word sentence after two long ones is how speech works.",
            "- Concrete nouns and real specifics: the flag, the file, the time it cost, the error it printed. If you cannot name it, you do not know it well enough to write it.",
            "- State what happened and what you did. No enthusiasm adverbs: no \"powerful\", \"seamless\", \"game-changer\", \"unlock\", \"leverage\", \"delve\", \"crucial\", \"robust\".",
            "- No rhetorical scaffolding: no \"Here is the thing\", \"Let us be honest\", \"Here is the kicker\", \"Plot twist\", \"Spoiler:\", \"Let that sink in\", \"Read that again\".",
            "- No list-like rhythm in prose unless the subject genuinely is a sequence.",
            "- No closing sentence that repeats what you just said, and no engagement bait (\"Thoughts?\", \"Agree?\", \"Who else?\").",
            "- Do not ask a question just to invite replies.",
            "- No emoji, no hashtags, at most one exclamation mark in the whole post.",
            "",
            "Read the angle as the shape of the opening, not a template to fill in. If it does not suit what you have to say, follow it loosely.",
            "",
            "Within the platform's limit, and shorter is better. If you can cut a sentence without losing the fact, cut it.",
            "",
            "Then read your own draft once and answer honestly: does every sentence carry information, and would a person skim past it? If a sentence is there to sound good, delete it.",
            "",
            "**Write only.** Do not publish, schedule, send, reply, like or follow anything, and do not call any tool that does: whatever tools you have, this task ends with the text.",
            "",
            "Answer with the post's text, and one plain sentence naming the fact you would want a reader to take away.",
          ].join("\n"),
          context: "={ platform: settings.platformNames.x, subject: nodes.day.subject, angle: nodes.day.angle, instruction: settings.subject }",
          schema: { type: "object", properties: { text: { type: "string" }, why: { type: "string" } }, required: ["text"] },
        },
      },
      {
        id: "x-draft",
        type: "notify",
        name: "Hand you the X draft",
        notes: "The branch's output until its credentials exist and a Post step is wired. Pushes to devices.",
        config: { level: "info", title: "X: today's draft", body: "{{nodes[\"x-write\"].object.text}}", push: true },
      },
      { id: "x-end", type: "end", name: "X lane off", notes: "This platform is switched off; the others are unaffected.", config: { status: "completed" } },
      {
        id: "linkedin-write",
        type: "agent.run",
        name: "Write for LinkedIn",
        notes: "Writes from the day's shared idea and publishes nothing. Read only, so the branch runs today with no credential.",
        config: {
          thread: "run",
          prompt: [
            "You are not summarising, announcing or recommending. You are one person telling another something they will use. Write it the way you would say it out loud to a colleague who asked.",
            "",
            "Write it for {{platform}} specifically: its length, its rhythm, who reads it there.",
            "",
            "The voice:",
            "- Start in the middle of the thing. The first sentence is the fact, the number, the mistake, the command — not a lead-in to it.",
            "- Short sentences. One idea each. Vary the length; a three-word sentence after two long ones is how speech works.",
            "- Concrete nouns and real specifics: the flag, the file, the time it cost, the error it printed. If you cannot name it, you do not know it well enough to write it.",
            "- State what happened and what you did. No enthusiasm adverbs: no \"powerful\", \"seamless\", \"game-changer\", \"unlock\", \"leverage\", \"delve\", \"crucial\", \"robust\".",
            "- No rhetorical scaffolding: no \"Here is the thing\", \"Let us be honest\", \"Here is the kicker\", \"Plot twist\", \"Spoiler:\", \"Let that sink in\", \"Read that again\".",
            "- No list-like rhythm in prose unless the subject genuinely is a sequence.",
            "- No closing sentence that repeats what you just said, and no engagement bait (\"Thoughts?\", \"Agree?\", \"Who else?\").",
            "- Do not ask a question just to invite replies.",
            "- No emoji, no hashtags, at most one exclamation mark in the whole post.",
            "",
            "Read the angle as the shape of the opening, not a template to fill in. If it does not suit what you have to say, follow it loosely.",
            "",
            "Within the platform's limit, and shorter is better. If you can cut a sentence without losing the fact, cut it.",
            "",
            "Then read your own draft once and answer honestly: does every sentence carry information, and would a person skim past it? If a sentence is there to sound good, delete it.",
            "",
            "**Write only.** Do not publish, schedule, send, reply, like or follow anything, and do not call any tool that does: whatever tools you have, this task ends with the text.",
            "",
            "Answer with the post's text, and one plain sentence naming the fact you would want a reader to take away.",
          ].join("\n"),
          context: "={ platform: settings.platformNames.linkedin, subject: nodes.day.subject, angle: nodes.day.angle, instruction: settings.subject }",
          schema: { type: "object", properties: { text: { type: "string" }, why: { type: "string" } }, required: ["text"] },
        },
      },
      {
        id: "linkedin-draft",
        type: "notify",
        name: "Hand you the LinkedIn draft",
        notes: "The branch's output until its credentials exist and a Post step is wired. Pushes to devices.",
        config: { level: "info", title: "LinkedIn: today's draft", body: "{{nodes[\"linkedin-write\"].object.text}}", push: true },
      },
      { id: "linkedin-end", type: "end", name: "LinkedIn lane off", notes: "This platform is switched off; the others are unaffected.", config: { status: "completed" } },
      {
        id: "facebook-write",
        type: "agent.run",
        name: "Write for Facebook",
        notes: "Writes from the day's shared idea and publishes nothing. Read only, so the branch runs today with no credential.",
        config: {
          thread: "run",
          prompt: [
            "You are not summarising, announcing or recommending. You are one person telling another something they will use. Write it the way you would say it out loud to a colleague who asked.",
            "",
            "Write it for {{platform}} specifically: its length, its rhythm, who reads it there.",
            "",
            "The voice:",
            "- Start in the middle of the thing. The first sentence is the fact, the number, the mistake, the command — not a lead-in to it.",
            "- Short sentences. One idea each. Vary the length; a three-word sentence after two long ones is how speech works.",
            "- Concrete nouns and real specifics: the flag, the file, the time it cost, the error it printed. If you cannot name it, you do not know it well enough to write it.",
            "- State what happened and what you did. No enthusiasm adverbs: no \"powerful\", \"seamless\", \"game-changer\", \"unlock\", \"leverage\", \"delve\", \"crucial\", \"robust\".",
            "- No rhetorical scaffolding: no \"Here is the thing\", \"Let us be honest\", \"Here is the kicker\", \"Plot twist\", \"Spoiler:\", \"Let that sink in\", \"Read that again\".",
            "- No list-like rhythm in prose unless the subject genuinely is a sequence.",
            "- No closing sentence that repeats what you just said, and no engagement bait (\"Thoughts?\", \"Agree?\", \"Who else?\").",
            "- Do not ask a question just to invite replies.",
            "- No emoji, no hashtags, at most one exclamation mark in the whole post.",
            "",
            "Read the angle as the shape of the opening, not a template to fill in. If it does not suit what you have to say, follow it loosely.",
            "",
            "Within the platform's limit, and shorter is better. If you can cut a sentence without losing the fact, cut it.",
            "",
            "Then read your own draft once and answer honestly: does every sentence carry information, and would a person skim past it? If a sentence is there to sound good, delete it.",
            "",
            "**Write only.** Do not publish, schedule, send, reply, like or follow anything, and do not call any tool that does: whatever tools you have, this task ends with the text.",
            "",
            "Answer with the post's text, and one plain sentence naming the fact you would want a reader to take away.",
          ].join("\n"),
          context: "={ platform: settings.platformNames.facebook, subject: nodes.day.subject, angle: nodes.day.angle, instruction: settings.subject }",
          schema: { type: "object", properties: { text: { type: "string" }, why: { type: "string" } }, required: ["text"] },
        },
      },
      {
        id: "facebook-draft",
        type: "notify",
        name: "Hand you the Facebook draft",
        notes: "The branch's output until its credentials exist and a Post step is wired. Pushes to devices.",
        config: { level: "info", title: "Facebook: today's draft", body: "{{nodes[\"facebook-write\"].object.text}}", push: true },
      },
      { id: "facebook-end", type: "end", name: "Facebook lane off", notes: "This platform is switched off; the others are unaffected.", config: { status: "completed" } },
      { id: "unknown", type: "end", name: "No platform named", notes: "A manual start names no trigger, so there is no platform to draft for. Run one of the three triggers instead.", config: { status: "completed" } },
      { id: "failed", type: "notify", name: "The branch failed", notes: "Which step failed and why.", config: { level: "error", title: "Daily post failed", body: "{{last.error}}" } },
      { id: "done", type: "end", name: "Done", notes: "The day's branch for this platform finished.", config: { status: "completed" } },
    ],
    edges: [
      { id: "e1", source: "day", target: "which" },
      { id: "e2", source: "which", sourcePort: "x", target: "x-write" },
      { id: "e30", source: "which", sourcePort: "default", target: "unknown" },
      { id: "e4", source: "which", sourcePort: "x_off", target: "x-end" },
      { id: "e5", source: "x-write", sourcePort: "completed", target: "x-draft" },
      { id: "e6", source: "x-write", sourcePort: "failed", target: "failed" },
      { id: "e7", source: "x-draft", target: "done" },
      { id: "e8", source: "which", sourcePort: "linkedin", target: "linkedin-write" },
      { id: "e10", source: "which", sourcePort: "linkedin_off", target: "linkedin-end" },
      { id: "e11", source: "linkedin-write", sourcePort: "completed", target: "linkedin-draft" },
      { id: "e12", source: "linkedin-write", sourcePort: "failed", target: "failed" },
      { id: "e13", source: "linkedin-draft", target: "done" },
      { id: "e14", source: "which", sourcePort: "facebook", target: "facebook-write" },
      { id: "e16", source: "which", sourcePort: "facebook_off", target: "facebook-end" },
      { id: "e17", source: "facebook-write", sourcePort: "completed", target: "facebook-draft" },
      { id: "e18", source: "facebook-write", sourcePort: "failed", target: "failed" },
      { id: "e19", source: "facebook-draft", target: "done" },
    ],
  },
};

/**
 * Zoom Team Chat: every message posted in channels the app covers starts (or
 * wakes) a run per channel. The trigger is a generic webhook — Zoom's
 * timestamped signature and its URL-validation handshake are trigger config,
 * so the body reaches the run untouched and the script step does the parsing:
 * it normalizes the two payload shapes Zoom sends (classic `chat_message.*`
 * and `team_chat.*_message_posted`) into one message the handling steps read.
 * Proof of life is a notification per message; replace that step with triage.
 */
const ZOOM_TEAM_CHAT: SignalTemplate = {
  slug: "zoom-team-chat",
  name: "Zoom Team Chat",
  category: "inbox",
  description: "Run a Signal for every Zoom Team Chat message: channels and DMs arrive as webhook runs, parsed by a script step.",
  details: [
    "**Set up**: create a Zoom Marketplace app (Server-to-Server OAuth or General), add the `chat_message:*` scopes, then in **Features → Event Subscriptions** enable subscriptions and add one pointing at this signal's trigger URL (`/sg/<slug>/zoom-chat`) with the events *Chat Message Sent*, *Updated*, *Deleted* and *Replied*. Copy the app's **webhook Secret Token**, publish this signal, and supply that token as the trigger's HMAC secret (Triggers tab → hmac → use your own secret). Zoom validates the URL when you save (and about every 72 hours) — the trigger answers it. Until the secret matches Zoom's token, validation fails and no events arrive.",
    "",
    "**Handles**: channel messages run per channel (a new message while a run is live wakes it as `webhook.zoom-chat`); DMs run per contact. Edits, replies and deletions arrive as the same run with their own `action`. Message text up to Zoom's limit rides in `input`; the full Zoom body is the run's event. Bot/self messages are not filtered — exclude your own sender in the script step or the handling steps if the app posts as a user.",
    "",
    "A **script** step parses the body, so repointing this at another sender is trigger + script, not new server code. The shipped handling only notifies; swap the *Tell me* step for triage, an agent, or a reply via the Team Chat API (`POST /v2/chat/users/me/messages`).",
  ].join("\n"),
  setup: ["A Zoom Marketplace app with a webhook Secret Token and chat event subscriptions", "A public HTTPS URL for the trigger (Zoom validates it)"],
  askSecrets: ["zoom-chat"],
  settings: { publicUrl: "" },
  definition: {
    schemaVersion: DEFINITION_SCHEMA_VERSION,
    settingsSchema: { type: "object", properties: { publicUrl: { type: "string", minLength: 1, title: "Public HTTPS base URL", description: "Your server's public base URL (https://…), used to build the endpoint URL Zoom validates." } }, required: ["publicUrl"] },
    triggers: [
      {
        id: "zoom-chat",
        type: "webhook",
        auth: "hmac",
        signature: "timestamp-body",
        validationChallenge: { whenEvent: "endpoint.url_validation", tokenField: "plainToken", responseField: "encryptedToken" },
        secretPrompt: { label: "Zoom webhook Secret Token", hint: "From your Marketplace app (Features → Access). Zoom signs with it and validates your URL against it — so it must be stored here before you save the subscription in Zoom." },
        subject: { type: "zoom-channel", id: "{{body.payload.object.channel_id || body.payload.object.contact_id || body.payload.object.id}}" },
        input: "=body",
        onExisting: "signal",
      },
    ],
    nodes: [
      {
        id: "parse",
        type: "script",
        name: "Parse the Zoom message",
        notes: "Reads the raw Zoom body (input) and normalizes both payload shapes — classic chat_message.* and team_chat.*_message_posted — into one message: who, where, what, and what happened.",
        config: {
          source: [
            "const body = input || {};",
            "const object = (body.payload && body.payload.object) || {};",
            "const kind = String(body.event || 'message').replace(/^chat_message\\.|^team_chat\\.|_message_(posted|sent)$/g, '');",
            "const text = object.message || object.content || object.text || '';",
            "return {",
            "  action: kind || 'sent',",
            "  messageId: object.id || object.message_id || null,",
            "  text: String(text),",
            "  sender: body.payload && body.payload.operator ? body.payload.operator : (object.sender_email || object.operator || null),",
            "  senderId: (body.payload && body.payload.operator_id) || object.sender_id || null,",
            "  channelId: object.channel_id || null,",
            "  channelName: object.channel_name || null,",
            "  contactId: object.contact_id || null,",
            "  toChannel: object.type === 'to_channel' || !!object.channel_id,",
            "  at: object.date_time || null,",
            "  event: body.event || null,",
            "};",
          ].join("\n"),
        },
      },
      {
        id: "note",
        type: "notify",
        name: "Tell me",
        notes: "Notifies you with who said what, where. Replace this step with real handling (triage, an agent, a reply).",
        config: { level: "info", title: "{{last.channelName || last.contactId || 'Zoom DM'}}: {{last.sender || 'someone'}}", body: "{{last.action}}: {{last.text}}" },
      },
      {
        id: "wait",
        type: "wait.event",
        name: "Wait for the next message",
        notes: "Parks the run per channel; the next message in that channel wakes it here with the raw body as the event.",
        config: { event: "webhook.zoom-chat" },
      },
      {
        id: "again",
        type: "compute",
        name: "Parse again",
        notes: "Rebuilds the normalized message from the waking event's body, same shape as the Parse step's output.",
        config: {
          value: {
            action: "{{event.payload.object.type ? 'sent' : 'sent'}}",
            messageId: "{{event.payload.object.id}}",
            text: "{{event.payload.object.message}}",
            sender: "{{event.payload.operator}}",
            channelName: "{{event.payload.object.channel_name}}",
            channelId: "{{event.payload.object.channel_id}}",
          },
        },
      },
      {
        id: "note2",
        type: "notify",
        name: "Tell me again",
        notes: "Notifies you about the follow-up message in the same channel.",
        config: { level: "info", title: "{{last.channelName || 'Zoom'}}: {{last.sender || 'someone'}}", body: "{{last.text}}" },
      },
      {
        id: "end",
        type: "end",
        name: "Done",
        notes: "The run ends after a follow-up message; the next message starts a fresh run.",
        config: {},
      },
    ],
    edges: [
      { id: "e1", source: "parse", target: "note" },
      { id: "e2", source: "note", target: "wait" },
      { id: "e3", source: "wait", target: "again" },
      { id: "e4", source: "again", target: "note2" },
      { id: "e5", source: "note2", target: "end" },
      { id: "e6", source: "parse", sourcePort: "error", target: "end" },
    ],
  },
};

/** GitHub issues report: every 30 minutes, fetch open issues and keep one dashboard current. */
const GITHUB_ISSUES_REPORT: SignalTemplate = {
  slug: "github-issues-report",
  name: "GitHub issues report",
  category: "code",
  description: "Every 30 minutes, read a repository's open issues and rewrite one dashboard from them.",
  details: [
    "Fetches open issues from the GitHub REST API and writes them to the report `github-issues-<owner>-<name>` — one inbox row, rewritten in place, drawn at `/reports/<key>` as a table of number, title, labels and age. It never pushes a notification: look at the report when you want the picture.",
    "",
    "**Set up**: set `repo` (owner/name) and `githubToken` in Settings, publish and activate, then open the report from its inbox row.",
  ].join("\n"),
  setup: ["A GitHub token with read access, in the `githubToken` setting"],
  settings: { repo: "owner/name", githubToken: "", everyMinutes: 30 },
  definition: {
    schemaVersion: D,
    settingsSchema: {
      type: "object",
      properties: {
        repo: { type: "string" },
        githubToken: { type: "string", format: "password" },
        everyMinutes: { type: "number", minimum: 1 },
      },
      required: ["repo", "githubToken"],
    },
    triggers: [
      {
        id: "every",
        type: "schedule",
        everyMinutes: 30,
        subject: { type: "repo", id: "{{settings.repo}}" },
        input: "={ repo: settings.repo, reportKey: 'github-issues-' + replace(settings.repo, '/', '-') }",
      },
    ],
    nodes: [
      {
        id: "fetch",
        type: "http",
        name: "Read open issues",
        notes: "Fetches the repository's open issues from the GitHub REST API.",
        config: {
          method: "GET",
          url: "https://api.github.com/repos/{{settings.repo}}/issues?state=open&per_page=100",
          headers: { Accept: "application/vnd.github+json", Authorization: "Bearer {{settings.githubToken}}" },
        },
      },
      {
        id: "rows",
        type: "script",
        name: "Shape the rows",
        notes: "Sorts them by age and keeps only the fields the report draws: number, title, labels, author, age in days.",
        config: {
          source: [
            /* last is the http step's output: { status, body }. A pull request is
               not an issue, and the API answers both on this endpoint. */
            "const items = Array.isArray(last.body) ? last.body : [];",
            "const at = Date.parse(now);",
            "const rows = items",
            "  .filter(function (x) { return x && x.number != null && !x.pull_request; })",
            "  .map(function (x) {",
            "    const opened = Date.parse(x.created_at);",
            "    return {",
            "      number: String(x.number),",
            "      title: String(x.title || ''),",
            "      labels: (x.labels || []).map(function (l) { return String(l.name || l); }).join(', '),",
            "      author: String((x.user && x.user.login) || ''),",
            "      ageDays: isNaN(opened) ? null : Math.floor((at - opened) / 86400000),",
            "      url: String(x.html_url || '')",
            "    };",
            "  })",
            "  .sort(function (a, b) { return (b.ageDays || 0) - (a.ageDays || 0); });",
            "return { rows: rows };",
          ].join("\n"),
        },
      },
      {
        id: "write",
        type: "report.write",
        name: "Write the report",
        notes: "Upserts the one github-issues dashboard row: one table of open issues, rewritten on every pass.",
        config: {
          key: "{{input.reportKey}}",
          title: "Open issues: {{settings.repo}}",
          body: "{{last.rows}} open issues, newest first.",
          rows: "=last.rows",
          schema: {
            type: "object",
            properties: {
              number: { type: "string" },
              title: { type: "string" },
              labels: { type: "string" },
              author: { type: "string" },
              ageDays: { type: "number" },
            },
            required: ["number", "title"],
          },
          /* rows is not written here: the report page prepends `rows = [...]` from
             the document under it, so the same view draws whatever the last run wrote. */
          view: [
            'root = Stack([head, table])',
            'head = Text("" + @Count(rows) + " open issues")',
            'table = Table(["#", "Title", "Labels", "Age"], @Each(rows, "r", [r.number, r.title, r.labels, r.ageDays + "d"]), true)',
          ].join("\n"),
        },
      },
      { id: "done", type: "end", name: "Done", notes: "Ends the run; the report row is what is left behind.", config: {} },
    ],
    edges: [
      { id: "e1", source: "fetch", target: "rows" },
      { id: "e2", source: "rows", target: "write" },
      { id: "e3", source: "write", target: "done" },
    ],
  },
};

const ALL_TEMPLATES: SignalTemplate[] = [
  GITHUB_ISSUES_REPORT,
  FIX_UNTIL_GREEN,
  PR_REVIEW_PANEL,
  FEATURE_PIPELINE,
  INCIDENT_RESPONSE,
  TECH_DEBT_SWEEP,
  STALE_PR_SHEPHERD,
  SECURITY_SWEEP,
  PR_REVIEW,
  BUG_TRIAGE,
  TEST_ON_PUSH,
  RELEASE_NOTES,
  DEPENDENCY_AUDIT,
  DOCS_DRIFT,
  DAILY_STANDUP,
  WEEKLY_PLANNER,
  FAILED_TURN,
  PERMISSION_WATCHDOG,
  RESEARCH_BRIEF,
  BOARD_AGENT,
  BOARD_TRIAGE,
  UPTIME_CHECK,
  SOCIAL_DAILY_POST,
  WEBHOOK_AGENT,
  ZOOM_TEAM_CHAT,
  INBOX_REPLY,
  ...SDR_TEMPLATES,
];

// Sections last: withFailureHandling adds the step every unhandled failure lands on, and it belongs to one.
export const SIGNAL_TEMPLATES: SignalTemplate[] = ALL_TEMPLATES.map(withFailureHandling).map(withSections);
