/*
 * The AI SDR pack: an agent that works sales leads by phone the way a human
 * SDR does, and hands each lead to a person once a demo is booked or the lead
 * asks for one. Eleven signals, one per case of the business flow, so each
 * canvas says one thing:
 *
 *   sdr-lead-outreach     one run per lead: when to call next, and which case the call was
 *   sdr-call-attempt      one call: the queue for the line, calling hours, the callback after a drop
 *   sdr-no-answer         rang, no answer: Unreachable 1-6, the follow-up cadence, Ghosted
 *   sdr-busy-retry        busy / didn't ring: five tries a day, Not Connecting after 15 over 3 days
 *   sdr-conversation      an answered call: the lead record, the note, and what the lead wanted
 *   sdr-line-drop         a call that dropped and whose callback was not answered
 *   sdr-wrong-contact     not the right person: a new contact, directions, or a wrong number
 *   sdr-handoff           choosing the human SDR, the follow-up time, the note, the notification
 *   sdr-demo-booking      the slot work during a call: offer free slots, hold the chosen one
 *   sdr-inbound-call      someone calls the agent's number
 *   sdr-missed-call       a call that came in while the line was busy
 *
 * The lead's run (outreach) owns the memory: the retry counters, the time
 * zone, the calling calendar. The cases it hands a call to (no-answer,
 * busy-retry, conversation and, under it, line-drop and wrong-contact) run
 * with its state shared (the subflow step's State: shared), so a counter one
 * of them advances is the counter the next call reads. The rest take an input
 * and answer an output.
 *
 * Nothing here is specific to one CRM or one telephony stack: every outside
 * call is a tool on an MCP server named in the signal's settings, and a call
 * is a tool that starts a job and reports its result when the call ends. The
 * tools each signal expects are listed in its details.
 */
import { DEFINITION_SCHEMA_VERSION, type EdgeDef, type NodeDef, type RetryPolicy } from "./types.js";
import type { Scenario } from "./scenarios.js";
import { withExpect } from "./templates-sdr-expect.js";
import type { SignalTemplate } from "./templates.js";

const D = DEFINITION_SCHEMA_VERSION;
const CRM = "{{settings.crmServer}}";
const VOICE = "{{settings.voiceServer}}";

/** A CRM call that fails is tried again after 1, 4 and 16 minutes before the run gives up and says so. */
const RETRY: RetryPolicy = { max: 3, delaySeconds: 60, backoff: 4, on: ["throw", "errorPort"] };

function crm(id: string, name: string, notes: string, tool: string, args: Record<string, unknown>, write = false): NodeDef {
  return { id, type: "tool", name, notes, retry: RETRY, config: { server: CRM, tool, args, ...(write ? { sideEffect: true } : {}) } };
}

function link(source: string, target: string, port?: string, label?: string): EdgeDef {
  return { id: `${source}.${port ?? "out"}`, source, ...(port ? { sourcePort: port } : {}), target, ...(label ? { label } : {}) };
}

// ─── What the cadences are made of ───────────────────────────────────────────

/** Calling hours and the three parts of the day every retry rotates through, in the lead's local time. */
const CALENDAR = {
  window: { start: "11:00", end: "19:00" },
  slots: [
    { id: "late_morning", start: "11:00", end: "13:00" },
    { id: "early_afternoon", start: "13:00", end: "16:00" },
    { id: "late_afternoon", start: "16:00", end: "19:00" },
  ],
};

/** About two hours later; with less than that left before the window closes, halfway to its end and never sooner than 15 minutes; after 18:45, 15 minutes later even past the end. */
const SAME_DAY_RETRY = { kind: "sameDayRetry", preferredMinutes: 120, minMinutes: 15, lateAfter: "18:45" };

/** Busy / didn't ring: up to five tries a day (+5, +10, +20 minutes, then about three hours later in another part of the day), each day starting one slot later. */
const BUSY_CADENCE = {
  perDay: 5,
  after: "repeat",
  items: [
    { when: { kind: "offset", minutes: 0 } },
    { when: { kind: "offset", minutes: 5 } },
    { when: { kind: "offset", minutes: 10 } },
    { when: { kind: "offset", minutes: 20 } },
    { when: { kind: "prefer", rules: [{ kind: "offset", hours: 3 }, { kind: "slot", slot: "unused" }] } },
  ],
};

/** Follow-up not answered: ten attempts on days 1, 1, 2, 2, 3, 4, 6, 8, 11 and 14, each in a different slot from the one before. */
const FOLLOW_UP_CADENCE = {
  after: "exhausted",
  items: [
    { when: { kind: "offset", minutes: 0 } },
    { when: { kind: "prefer", rules: [{ kind: "slot", slot: "next" }, SAME_DAY_RETRY] } },
    { when: { kind: "slot", slot: "unused", dayOffset: 1 } },
    { when: { kind: "slot", slot: "next" } },
    { when: { kind: "slot", slot: "next", dayOffset: 1 } },
    { when: { kind: "slot", slot: "next", dayOffset: 1 } },
    { when: { kind: "slot", slot: "next", dayOffset: 2 } },
    { when: { kind: "slot", slot: "next", dayOffset: 2 } },
    { when: { kind: "slot", slot: "next", dayOffset: 3 } },
    { when: { kind: "slot", slot: "next", dayOffset: 3 } },
  ],
};

/**
 * Rang, no answer: the CRM's Unreachable 1-6 ladder. The day gaps are the
 * CRM's own (edit them here to match); what this adds is the slot: each retry
 * goes to the next part of the day, at that slot's start.
 */
const UNREACHABLE_CADENCE = {
  after: "exhausted",
  items: [
    { when: { kind: "offset", minutes: 0 } },
    ...[1, 1, 2, 2, 3, 3].map((days, i) => ({ status: `Unreachable ${i + 1}`, when: { kind: "slot", slot: "next", dayOffset: days } })),
  ],
};

const CRM_SETTING = { type: "string", title: "CRM MCP server", description: "The library server (Settings > MCP servers) whose tools read and write leads." };

// ─── Sample data the scenarios run on ────────────────────────────────────────

const LEAD = { id: "L-1042", name: "Mona Adel", company: "Nile Foods", phone: "+201001234567", country: "Egypt", status: "Fresh", subStatus: null, score: 70, industry: "Food", headcount: 180, source: "Website" };
const FOLLOW_UP_LEAD = { ...LEAD, status: "Follow Up" };
const CAIRO = "Africa/Cairo";
/** The state a part of the flow starts with when it is tried on its own: what the lead's run would have shared with it. */
const SHARED = { lead: LEAD, tz: CAIRO, calendar: CALENDAR, tier: 6 };
const POOL = {
  sdrs: [
    { id: "sdr-nour", name: "Nour Hassan", phone: "+20221234501", available: true, paused: false, onLeave: false, nextShiftAt: "2026-12-02T09:00:00+02:00", shift: { start: "09:00", end: "17:00", tz: CAIRO } },
    { id: "sdr-karim", name: "Karim Samir", phone: "+20221234502", available: true, paused: false, onLeave: false, nextShiftAt: "2026-12-02T09:00:00+02:00", shift: { start: "09:00", end: "17:00", tz: CAIRO } },
    { id: "sdr-salma", name: "Salma Fathy", phone: "+20221234503", available: false, paused: false, onLeave: true, nextShiftAt: "2026-12-06T09:00:00+02:00", shift: { start: "09:00", end: "17:00", tz: CAIRO } },
  ],
};
/** Everybody has gone home: Karim is back first. */
const POOL_OFF = {
  sdrs: [
    { ...POOL.sdrs[0], available: false, nextShiftAt: "2026-12-02T10:00:00+02:00" },
    { ...POOL.sdrs[1], available: false, nextShiftAt: "2026-12-02T09:00:00+02:00" },
    { ...POOL.sdrs[2] },
  ],
};
const DEMO = { at: "2026-12-03T14:00:00+02:00", closerId: "closer-omar", closerName: "Omar Lotfy", outline: "Overtime rules across three branches, then payroll export." };
const TALK = { summary: "Runs HR on spreadsheets for 180 people in three branches.", painPoints: ["Overtime is calculated by hand"], interest: "Attendance and payroll", keyFeature: "Overtime rules", language: "ar-EG", fields: { contactName: "Mona Adel", users: 180, branches: 3, industry: "Food" } };
const at = (clock: string, day = "2026-12-01") => `${day}T${clock}:00+02:00`;

// ─── 1. Lead outreach ────────────────────────────────────────────────────────

const OUTREACH_SCENARIOS: Scenario[] = [
  {
    name: "Answers the first call and books a demo",
    description: "Assigned at noon: one call, the demo is booked on it, an available SDR gets the lead as Demo Booked with the opportunity in their name, and the agent stops.",
    input: { leadId: LEAD.id },
    setup: { startAt: at("12:00"), subject: { type: "lead", id: LEAD.id } },
    overrides: {
      load: { results: [LEAD] },
      "sdr-call-attempt/dial": { results: [{ result: "answered", outcome: "demo_booked", demo: DEMO, ...TALK }] },
      "sdr-handoff/pool": { results: [POOL] },
    },
  },
  {
    name: "Assigned at night to a lead in Riyadh",
    description: "Assigned at 22:00 Cairo time with Saudi Arabia on the record: the first call waits for 11:00 in Riyadh, not in Cairo. The lead is not interested and is closed, tagged as closed by the AI agent.",
    input: { leadId: LEAD.id },
    setup: { startAt: at("22:00"), subject: { type: "lead", id: LEAD.id } },
    overrides: {
      load: { results: [{ ...LEAD, country: "Saudi Arabia", phone: "+966501234567" }] },
      "sdr-call-attempt/dial": { results: [{ result: "answered", outcome: "not_interested", subStatus: "Has a system", note: "We renewed with our current vendor last month.", ...TALK }] },
    },
  },
  {
    name: "Always busy: Not Connecting",
    description: "Every call comes back busy. Five tries a day at +5, +10 and +20 minutes and about three hours later, each day starting one slot later; after the 15th in a row, across at least three days, the lead becomes Not Connecting and goes to a human SDR.",
    input: { leadId: LEAD.id },
    setup: { startAt: at("11:10"), subject: { type: "lead", id: LEAD.id } },
    overrides: {
      load: { results: [LEAD] },
      // A busy signal comes back at once, so the gaps below are the cadence's own: 11:10, 11:15, 11:25, 11:45, 14:45.
      "sdr-call-attempt/dial": { afterMinutes: 0, results: [{ result: "busy" }] },
      "sdr-handoff/pool": { results: [POOL] },
    },
  },
  {
    name: "Never picks up: Unreachable 1 to 6",
    description: "The phone rings out every time. The lead climbs Unreachable 1 to 6, each retry at the start of the next part of the day, and the agent stops after the sixth.",
    input: { leadId: LEAD.id },
    setup: { startAt: at("11:30"), subject: { type: "lead", id: LEAD.id } },
    overrides: { load: { results: [LEAD] }, "sdr-call-attempt/dial": { results: [{ result: "no_answer" }] } },
  },
  {
    name: "Asks for a call tomorrow, then goes quiet: Ghosted",
    description: "The lead answers once and agrees a time for tomorrow at 15:00. From then on the phone rings out: ten follow-up attempts over fourteen days, never the same slot twice in a row, then Ghosted.",
    input: { leadId: LEAD.id },
    setup: { startAt: at("12:00"), subject: { type: "lead", id: LEAD.id } },
    overrides: {
      load: { results: [LEAD] },
      "sdr-call-attempt/dial": { results: [{ result: "answered", outcome: "call_later", followUpAt: at("15:00", "2026-12-02"), followUpExact: true, ...TALK }, { result: "no_answer" }] },
    },
  },
  {
    name: "Busy, then rings out, then answers",
    description: "A busy result holds the lead for five minutes without touching its status; a call that rings proves the number works and clears the busy count; the answered call closes the lead.",
    input: { leadId: LEAD.id },
    setup: { startAt: at("11:10"), subject: { type: "lead", id: LEAD.id } },
    overrides: {
      load: { results: [LEAD] },
      "sdr-call-attempt/dial": { results: [{ result: "busy" }, { result: "no_answer" }, { result: "answered", outcome: "not_interested", note: "Not this year.", ...TALK }] },
    },
  },
  {
    name: "The lead calls back while the agent waits",
    description: "The first call rings out. An hour later the lead calls the agent's number and books a demo on that call: the waiting run takes the conversation over instead of calling again.",
    input: { leadId: LEAD.id },
    setup: {
      startAt: at("11:30"),
      subject: { type: "lead", id: LEAD.id },
      events: [{ at: at("12:30"), event: { name: "lead.inbound_call", subject: { type: "lead", id: LEAD.id }, payload: { call: { result: "answered", outcome: "demo_booked", demo: DEMO, ...TALK } } } }],
    },
    overrides: { load: { results: [LEAD] }, "sdr-call-attempt/dial": { results: [{ result: "no_answer" }] }, "sdr-handoff/pool": { results: [POOL] } },
  },
  {
    name: "A human takes the lead over",
    description: "The first call rings out and the lead waits for tomorrow. The SDR manager reassigns it to a person: the run is cancelled and the agent never calls it again.",
    input: { leadId: LEAD.id },
    setup: {
      startAt: at("11:30"),
      subject: { type: "lead", id: LEAD.id },
      events: [{ at: at("16:00"), event: { name: "lead.assigned", subject: { type: "lead", id: LEAD.id }, payload: { leadId: LEAD.id, ownerId: "sdr-nour" } } }],
    },
    overrides: { load: { results: [LEAD] }, "sdr-call-attempt/dial": { results: [{ result: "no_answer" }] } },
  },
];

const OUTREACH: SignalTemplate = {
  slug: "sdr-lead-outreach",
  name: "AI SDR: lead outreach",
  category: "sales",
  description: "Work each lead assigned to the AI agent by phone: call inside the lead's calling hours, retry by the outcome, and stop once a person has it.",
  details: [
    "One run per lead, from the moment it is assigned to the AI agent until a human SDR owns it or it is closed. The run decides **when** the next call is and **which case** the last one was; each case is its own signal, opened from the step that runs it.",
    "",
    "**The loop**: wait for the next call time, place one call (*AI SDR: place a call*), then route on what came back: answered (*conversation outcome*), rang with no answer (*rang, no answer*), busy or didn't ring (*busy or didn't ring*). Each answers either *call again at this time, at this place in the queue* or *stop*.",
    "",
    "**Local time**: the lead's zone comes from the country on its record, or from the phone's country code when the country is empty (`tzOfCountry`, `tzOfPhone`). Calling hours, retry gaps and slots are all measured in it.",
    "",
    "**Events it listens for** (raise them with the lead as the subject): `lead.assigned` starts a run when the owner is the AI agent and cancels it when the owner becomes anyone else; `lead.inbound_call` hands it a conversation the lead started by calling in; `lead.missed_call` makes it call back next.",
    "",
    "**Set up**: a CRM MCP server with `get_lead`; the AI agent's CRM user id in settings; then install opens the other ten signals beside this one.",
  ].join("\n"),
  setup: ["A CRM MCP server in the library (Settings > MCP servers)", "A telephony MCP server whose place_call reports the call's result when it ends", "The AI agent's CRM user id in this signal's settings"],
  requires: ["sdr-call-attempt", "sdr-no-answer", "sdr-busy-retry", "sdr-conversation", "sdr-line-drop", "sdr-wrong-contact", "sdr-handoff", "sdr-demo-booking", "sdr-inbound-call", "sdr-missed-call"],
  settings: { crmServer: "crm", aiAgentId: "ai-sdr", defaultTz: CAIRO, calendar: CALENDAR },
  scenarios: withExpect("sdr-lead-outreach", OUTREACH_SCENARIOS),
  definition: {
    schemaVersion: D,
    settingsSchema: {
      type: "object",
      properties: {
        crmServer: CRM_SETTING,
        aiAgentId: { type: "string", title: "AI agent's CRM user", description: "Leads assigned to this user are worked; reassigning one to anybody else stops its run." },
        defaultTz: { type: "string", title: "Default time zone", description: "Used when neither the lead's country nor its phone says one." },
        calendar: { type: "object", title: "Calling calendar", description: "The calling window and the parts of the day retries rotate through, in the lead's local time." },
      },
    },
    triggers: [
      {
        id: "assigned",
        type: "event",
        event: "lead.assigned",
        when: 'event.ownerId == settings.aiAgentId && event.source != "Inbound call to AI agent"',
        subject: { type: "lead", id: "=event.leadId" },
        input: "={ leadId: event.leadId }",
        onExisting: "skip",
        entry: "load",
        notes: "The SDR manager assigns a lead to the AI agent, the same way as to a person. A lead the agent created from an inbound call is started by that call's own run, with the conversation it already had.",
      },
      { id: "manual", type: "manual", entry: "load", inputSchema: { type: "object", properties: { leadId: { type: "string" }, call: { type: "object" } }, required: ["leadId"] }, notes: "Start it for one lead by hand, or from the inbound-call signal with the conversation that created the lead." },
    ],
    interrupts: [
      { id: "taken-over", event: "lead.assigned", when: "event.ownerId != settings.aiAgentId", action: "cancel" },
      { id: "called-in", event: "lead.inbound_call", action: "goto", goto: "inbound" },
      { id: "missed", event: "lead.missed_call", when: 'instance.waiting == "timer"', action: "goto", goto: "callback" },
    ],
    nodes: [
      crm("load", "Read the lead", "The lead's record: company, country, phone, status, score, and any follow-up or next-attempt time already on it.", "get_lead", { id: "=input.leadId" }),
      {
        id: "init",
        type: "set",
        name: "Local time and first call",
        notes: "Works out the lead's time zone (country first, then the phone's country code), keeps the calling calendar, and sets when the first call is due and where it stands in the queue: a follow-up at its agreed time, anything else now.",
        config: {
          ops: [
            { path: "lead", value: "=last" },
            { path: "tz", value: "=tzFor(coalesce(tzOfCountry(last.country), tzOfPhone(last.phone), settings.defaultTz))" },
            { path: "calendar", value: "=settings.calendar" },
            { path: "tier", value: '=last.status == "Follow Up" ? (last.subStatus == "High Intent" ? 1 : 3) : 6' },
            { path: "due", value: "=coalesce(last.followUpAt, last.nextAttemptAt, now())" },
            { path: "anyTime", value: '=last.status == "Follow Up" && last.followUpAt != null' },
            { path: "reason", value: '=last.status == "Follow Up" ? "follow_up" : "fresh"' },
          ],
        },
      },
      { id: "first", type: "if", name: "Started by a call?", notes: "A lead created from an inbound call arrives with the conversation it just had: that is handled first, before any outbound call.", config: { condition: "input.call != null" } },
      { id: "until", type: "wait", name: "Wait for the call time", notes: "Parks the run until the next call is due: a follow-up's agreed time, a busy retry's next attempt time, an unreachable reminder.", config: { until: "=state.due" } },
      {
        id: "call",
        type: "subflow",
        name: "Place the call",
        notes: "One call on the agent's line: queued by priority, held to the lead's calling hours unless the lead chose the time, with one immediate callback if the line drops.",
        config: {
          signal: "sdr-call-attempt",
          wait: true,
          input: "={ lead: state.lead, tz: state.tz, tier: state.tier, dueAt: state.due, window: state.anyTime == true ? null : state.calendar.window, reason: state.reason, referredBy: state.referredBy }",
        },
      },
      {
        id: "result",
        type: "switch",
        name: "What happened?",
        notes: "The gateway reports the three results apart: the lead answered, the phone rang out, or the call never rang (busy, switched off, an operator recording).",
        config: {
          value: "last.result",
          cases: [
            { port: "answered", label: "answered", equals: "answered" },
            { port: "no_answer", label: "rang, no answer", equals: "no_answer" },
            { port: "busy", label: "busy / didn't ring", equals: ["busy", "no_ring"] },
          ],
        },
      },
      { id: "talk", type: "subflow", name: "Conversation outcome", notes: "The lead answered: update the record, write the note, and act on what the lead wanted.", config: { signal: "sdr-conversation", wait: true, state: "share", input: "={ call: nodes.call }" } },
      { id: "inbound", type: "subflow", name: "Conversation the lead started", notes: "The lead called the agent's number: the same handling as an answered outbound call, with the call the inbound signal passed on.", config: { signal: "sdr-conversation", wait: true, state: "share", input: "={ call: coalesce(event.call, input.call) }" } },
      { id: "noAnswer", type: "subflow", name: "Rang, no answer", notes: "Counts the attempt on the right ladder: Unreachable 1-6, or the follow-up cadence for a Follow Up lead.", config: { signal: "sdr-no-answer", wait: true, state: "share", input: "={ call: nodes.call }" } },
      { id: "busy", type: "subflow", name: "Busy or didn't ring", notes: "Counts the attempt on the busy cadence; the lead's status and score do not change.", config: { signal: "sdr-busy-retry", wait: true, state: "share", input: "={ call: nodes.call }" } },
      {
        id: "plan",
        type: "switch",
        name: "What next?",
        notes: "Each case answers one of: call again (when, and where in the queue), treat it as a no-answer or a busy result after all (a dropped line), or stop.",
        config: {
          value: "last.next",
          cases: [
            { port: "call", label: "call again", equals: "call" },
            { port: "no_answer", label: "count as no answer", equals: "no_answer" },
            { port: "busy", label: "count as busy", equals: "busy" },
          ],
        },
      },
      {
        id: "schedule",
        type: "set",
        name: "Set the next call",
        notes: "Keeps the next call's time, its place in the queue and whether it may be made outside calling hours (only when the lead chose the time, or after a late line drop).",
        config: {
          ops: [
            { path: "due", value: "=last.dueAt" },
            { path: "tier", value: "=coalesce(last.tier, state.tier)" },
            { path: "anyTime", value: "=last.anyTime == true" },
            { path: "reason", value: "=coalesce(last.reason, state.reason)" },
          ],
        },
      },
      {
        id: "callback",
        type: "set",
        name: "Missed call: call back next",
        notes: "The lead rang while the line was busy. The call back goes second in the queue, after due high-intent follow-ups, most recent missed call first.",
        config: { ops: [{ path: "due", value: "=coalesce(event.at, now())" }, { path: "tier", value: 2 }, { path: "anyTime", value: true }, { path: "reason", value: "missed_call" }] },
      },
      { id: "finish", type: "end", name: "Done with this lead", notes: "A person owns the lead now, or it is closed: the agent stops working it.", config: { status: "completed", output: "={ reason: last.reason }" } },
      { id: "broken", type: "end", name: "A part failed", notes: "One of the cases failed outright (the CRM stayed down through its retries). The run ends as failed and says so.", config: { status: "failed", reason: "A part of the outreach failed; open the run to see which step." } },
    ],
    edges: [
      link("load", "init"),
      link("init", "first"),
      link("first", "inbound", "true", "it called in"),
      link("first", "until", "false"),
      link("until", "call"),
      link("call", "result"),
      link("call", "broken", "error"),
      link("result", "talk", "answered"),
      link("result", "noAnswer", "no_answer"),
      link("result", "busy", "busy"),
      link("result", "busy", "default", "anything else counts as didn't ring"),
      link("talk", "plan"),
      link("talk", "broken", "error"),
      link("inbound", "plan"),
      link("inbound", "broken", "error"),
      link("noAnswer", "plan"),
      link("noAnswer", "broken", "error"),
      link("busy", "plan"),
      link("busy", "broken", "error"),
      link("plan", "schedule", "call"),
      link("plan", "noAnswer", "no_answer"),
      link("plan", "busy", "busy"),
      link("plan", "finish", "default", "stop"),
      link("schedule", "until"),
      link("callback", "call"),
    ],
  },
};

// ─── 2. One call ─────────────────────────────────────────────────────────────

const CALL_INPUT = { lead: LEAD, tz: CAIRO, tier: 6, dueAt: null, window: CALENDAR.window, reason: "fresh" };

const CALL_ATTEMPT: SignalTemplate = {
  slug: "sdr-call-attempt",
  name: "AI SDR: place a call",
  category: "sales",
  description: "One call on the agent's single line: queued by priority, inside the lead's calling hours, with one immediate callback when the line drops.",
  details: [
    "Places one call and answers what happened. Everything about *making* a call lives here, so the cases around it only read the result.",
    "",
    "**The queue**: the line is a resource with room for one call. When it frees, the waiting call with the lowest priority list goes first: the tier (1 due high-intent follow-ups, 2 missed inbound calls, 3 due normal follow-ups, 4 busy and didn't-ring retries, 5 unreachable reminders, 6 everything else), then the highest score (the most recent call for tier 2), then the oldest due time.",
    "",
    "**Calling hours**: with a window in the input the call is only dispatched inside it in the lead's local time, so a lead queued at night waits for the morning. A follow-up at a time the lead chose passes no window and is called at that time.",
    "",
    "**A dropped line** is called back once, straight away, while the line is still held. The answer is the callback's conversation when the lead picks up, or the first call marked with how the callback ended.",
    "",
    "**Set up**: `place_call` on the telephony server starts the call and answers `{ callId }`; when the call ends it reports to `POST /api/signals/operations/<callId>/complete` with `output: { result: answered | no_answer | busy | no_ring, startedAt, endedAt, outcome, stage, summary, ... }`. An operator recording is reported as `no_ring`. `startedAt` is what the retry cadences count from (the report's arrival when it is missing). The CRM server needs `get_call_context` and `log_activity`.",
  ].join("\n"),
  setup: ["A telephony MCP server with place_call (starts a call, reports its result when it ends)", "A CRM MCP server with get_call_context and log_activity"],
  settings: { crmServer: "crm", voiceServer: "voice", line: "line:ai-sdr", defaultLanguage: "ar-EG" },
  scenarios: withExpect("sdr-call-attempt", [
    {
      name: "Answered inside calling hours",
      description: "Queued at noon with the line free: the call goes out at once and its conversation is the answer.",
      input: CALL_INPUT,
      setup: { startAt: at("12:00"), subject: { type: "lead", id: LEAD.id } },
      overrides: { dial: { results: [{ result: "answered", outcome: "call_later", followUpAt: at("15:00", "2026-12-02"), followUpExact: true, ...TALK }] } },
    },
    {
      name: "Queued at night: waits for 11:00",
      description: "Queued at 20:30 in the lead's time. The line is free, but the calling window is closed: the call goes out at 11:00 the next morning.",
      input: CALL_INPUT,
      setup: { startAt: at("20:30"), subject: { type: "lead", id: LEAD.id } },
      overrides: { dial: { results: [{ result: "no_answer" }] } },
    },
    {
      name: "A follow-up at the time the lead chose, after hours",
      description: "The lead asked for a call at 20:30. No window is passed, so the call is made then, outside calling hours.",
      input: { ...CALL_INPUT, lead: FOLLOW_UP_LEAD, tier: 1, dueAt: at("20:30"), window: null, reason: "follow_up" },
      setup: { startAt: at("20:30"), subject: { type: "lead", id: LEAD.id } },
      overrides: { dial: { results: [{ result: "answered", outcome: "not_now", followUpAt: at("12:00", "2026-12-08"), followUpExact: true, ...TALK }] } },
    },
    {
      name: "The line drops and the callback is answered",
      description: "The call drops mid-conversation. The agent calls back at once, the lead picks up, and the conversation carries on to a booked demo: that second call is the answer.",
      input: CALL_INPUT,
      setup: { startAt: at("14:00"), subject: { type: "lead", id: LEAD.id } },
      overrides: {
        dial: { results: [{ result: "answered", outcome: "line_drop", stage: "going_well", ...TALK }] },
        callback: { results: [{ result: "answered", outcome: "demo_booked", demo: DEMO, ...TALK }] },
      },
    },
    {
      name: "The line drops and the callback rings out",
      description: "One callback is the cap. It rings out, so the answer is the dropped call, marked with how far it had got and how the callback ended.",
      input: CALL_INPUT,
      setup: { startAt: at("14:00"), subject: { type: "lead", id: LEAD.id } },
      overrides: { dial: { results: [{ result: "answered", outcome: "line_drop", stage: "beginning" }] }, callback: { results: [{ result: "no_answer" }] } },
    },
    {
      name: "The gateway is down",
      description: "The call cannot be placed at all. The line is released and the attempt counts as didn't ring.",
      input: CALL_INPUT,
      setup: { startAt: at("12:00"), subject: { type: "lead", id: LEAD.id } },
      overrides: { dial: { error: "SIP gateway unreachable" } },
    },
  ]),
  definition: {
    schemaVersion: D,
    settingsSchema: {
      type: "object",
      properties: {
        crmServer: CRM_SETTING,
        voiceServer: { type: "string", title: "Telephony MCP server", description: "The library server whose place_call starts a call." },
        line: { type: "string", title: "Line", description: "The resource every call queues on (Signals > Resources). One line, one call at a time." },
        defaultLanguage: { type: "string", title: "Default language", description: "The agent opens in this language and switches only when the lead prefers another." },
      },
    },
    triggers: [
      {
        id: "manual",
        type: "manual",
        notes: "Run by the outreach and missed-call signals for each call; start it by hand to place one call.",
        inputSchema: {
          type: "object",
          properties: {
            lead: { type: "object", description: "id, name, phone, score, language" },
            tz: { type: "string", description: "The lead's time zone" },
            tier: { type: "number", description: "Place in the queue, 1 (first) to 6" },
            dueAt: { type: ["string", "null"], description: "When the call became due" },
            window: { type: ["object", "null"], description: "{ start, end } calling hours, or null to call at any time" },
            reason: { type: "string" },
          },
          required: ["lead", "tz", "tier"],
        },
      },
    ],
    nodes: [
      {
        id: "queue",
        type: "resource.acquire",
        name: "Queue for the line",
        notes: "One line, one call at a time. The lowest list goes first: the tier, then the highest score (the most recent call for a missed call), then the oldest due time. With calling hours it is only dispatched inside them, in the lead's local time.",
        config: {
          resource: "{{settings.line}}",
          priority: "=[input.tier, input.tier == 2 ? 0 - toMs(coalesce(input.dueAt, now())) : 0 - num(coalesce(input.lead.score, 0)), toMs(coalesce(input.dueAt, now()))]",
          window: "=input.window == null ? null : merge(input.window, { tz: input.tz })",
        },
      },
      crm("context", "Read the call context", "The lead's record, every activity note newest first, and summaries of earlier calls (never full transcripts), so the agent does not ask again what the lead already answered.", "get_call_context", { leadId: "=input.lead.id" }),
      {
        id: "dial",
        type: "tool",
        name: "Call the lead",
        notes: "Starts the call and waits for it to end. The gateway reports answered, rang with no answer, busy, or didn't ring (which includes an operator recording); an answered call also carries the conversation's outcome. The call is recorded, transcribed and evaluated like a human SDR's.",
        onError: "continue",
        config: {
          server: VOICE,
          tool: "place_call",
          sideEffect: true,
          dryRunResult: { result: "no_answer" },
          async: { idPath: "callId", timeoutMinutes: 60 },
          args: {
            to: "=input.lead.phone",
            leadId: "=input.lead.id",
            language: "=coalesce(input.lead.language, settings.defaultLanguage)",
            reason: "=input.reason",
            referredBy: "=input.referredBy",
            localTime: "=localTime(now(), input.tz)",
            context: "=nodes.context",
          },
        },
      },
      { id: "dropped", type: "if", name: "Did the line drop?", notes: "A drop can also be the lead hanging up, so one immediate callback is the cap.", config: { condition: 'last.outcome == "line_drop"' } },
      {
        id: "callback",
        type: "tool",
        name: "Call back at once",
        notes: "The line is still held, so the callback goes out immediately. If the lead answers, the agent carries on from where the conversation stopped, without repeating the intro.",
        onError: "continue",
        config: {
          server: VOICE,
          tool: "place_call",
          sideEffect: true,
          dryRunResult: { result: "no_answer" },
          async: { idPath: "callId", timeoutMinutes: 60 },
          args: { to: "=input.lead.phone", leadId: "=input.lead.id", language: "=coalesce(nodes.dial.language, input.lead.language, settings.defaultLanguage)", callback: true, resumeFrom: "=nodes.dial.summary", context: "=nodes.context" },
        },
      },
      {
        id: "settle",
        type: "compute",
        name: "Which call counts",
        notes: "An answered callback is the conversation. Otherwise the dropped call stands, marked with how the callback ended, for the line-drop rules to read.",
        config: { value: '=nodes.callback.result == "answered" ? merge(nodes.callback, { calledBack: true }) : merge(nodes.dial, { callback: coalesce(nodes.callback.result, "no_ring") })' },
      },
      { id: "unreached", type: "compute", name: "Could not be placed", notes: "The gateway failed or never reported back: the call did not reach the phone, which is a didn't-ring result.", config: { value: '={ result: "no_ring", error: last.error }' } },
      { id: "release", type: "resource.release", name: "Free the line", notes: "The next call in the queue goes out. A follow-up that came due during this call is made now.", config: { resource: "{{settings.line}}" } },
      {
        id: "log",
        type: "tool",
        name: "Log the attempt",
        notes: "Every attempt is an activity on the lead: the result, the outcome, how far a dropped call got and how its callback ended. A busy or didn't-ring result is logged without changing the lead's status.",
        retry: RETRY,
        onError: "continue",
        config: {
          server: CRM,
          tool: "log_activity",
          sideEffect: true,
          args: { leadId: "=input.lead.id", type: "call", result: "=last.result", outcome: "=last.outcome", stage: "=last.stage", callback: "=last.callback", note: "=last.summary", callId: "=last.callId", at: "=now()" },
        },
      },
      { id: "done", type: "end", name: "Answer the result", notes: "The call's result goes back to whoever asked for the call.", config: { status: "completed", output: "=coalesce(nodes.settle, nodes.unreached, nodes.dial)" } },
    ],
    edges: [
      link("queue", "context"),
      link("context", "dial"),
      link("dial", "dropped"),
      link("dial", "unreached", "error", "the call could not be placed"),
      link("dropped", "callback", "true"),
      link("dropped", "release", "false"),
      link("callback", "settle"),
      link("callback", "settle", "error", "callback could not be placed"),
      link("settle", "release"),
      link("unreached", "release"),
      link("release", "log"),
      link("log", "done"),
      link("log", "done", "error", "answer anyway"),
    ],
  },
};

// ─── 3. Rang, no answer ──────────────────────────────────────────────────────

const followUpCursor = (total: number) => ({
  index: total,
  tries: 0,
  startedAt: "2026-12-01T13:00:00.000Z",
  lastAt: "2026-12-11T11:00:00.000Z",
  lastSlot: "early_afternoon",
  dayCount: 1,
  lastDay: "2026-12-11",
  dayStartSlot: "early_afternoon",
  usedSlotsToday: ["early_afternoon"],
  total,
  days: ["2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04", "2026-12-06", "2026-12-08", "2026-12-11"],
});

const NO_ANSWER: SignalTemplate = {
  slug: "sdr-no-answer",
  name: "AI SDR: rang, no answer",
  category: "sales",
  description: "The phone rang and nobody picked up: move the lead up Unreachable 1-6, or along the follow-up cadence until Ghosted.",
  details: [
    "Runs when a call rang out. A call that rings proves the number works, so the busy count starts over first. Then one of two ladders counts the attempt:",
    "",
    "**Unreachable 1-6** for any lead that is not a follow-up. The lead moves to the next Unreachable status with the CRM's own day gap, and the reminder goes to the *start of the next part of the day*: late morning, then early afternoon, then late afternoon, then late morning again. After the sixth the agent stops.",
    "",
    "**The follow-up cadence** for a Follow Up lead, which stays Follow Up: ten attempts on days 1, 1, 2, 2, 3, 4, 6, 8, 11 and 14, each in a different slot from the one before. An attempt late in the day is still retried the same day. After the tenth in a row the lead is Ghosted (a setting: 10 for the agent).",
    "",
    "It runs with the lead's state shared, so the counters it advances are the ones the next call reads. Both ladders are settings: rows of *when* rules.",
  ].join("\n"),
  setup: ["A CRM MCP server with update_lead and log_activity", "Run by AI SDR: lead outreach with its state shared"],
  settings: { crmServer: "crm", followUpCadence: FOLLOW_UP_CADENCE, unreachableCadence: UNREACHABLE_CADENCE, ghostedAfter: 10 },
  scenarios: withExpect("sdr-no-answer", [
    {
      name: "A fresh lead rings out: Unreachable 1",
      description: "Called in the late morning. The lead becomes Unreachable 1 with a reminder tomorrow at 13:00, the start of the early afternoon.",
      input: { call: { result: "no_answer" } },
      setup: { startAt: at("11:30"), subject: { type: "lead", id: LEAD.id }, state: SHARED },
    },
    {
      name: "A follow-up rings out: again the same day",
      description: "The agreed follow-up at 11:30 rang out. The lead stays Follow Up and attempt 2 is the same day in the next slot, 13:00.",
      input: { call: { result: "no_answer" } },
      setup: { startAt: at("11:30"), subject: { type: "lead", id: LEAD.id }, state: { ...SHARED, lead: FOLLOW_UP_LEAD, tier: 3 } },
    },
    {
      name: "A late follow-up rings out: still the same day",
      description: "The lead asked for 18:50 and did not pick up. Attempt 2 is 15 minutes later, at 19:05, past the calling window, so it is flagged as callable at any time.",
      input: { call: { result: "no_answer" } },
      setup: { startAt: at("18:50"), subject: { type: "lead", id: LEAD.id }, state: { ...SHARED, lead: { ...FOLLOW_UP_LEAD, subStatus: "High Intent" }, tier: 1 } },
    },
    {
      name: "The tenth follow-up attempt: Ghosted",
      description: "Nine attempts are already counted. The tenth rings out too: the lead moves to Ghosted and the agent stops.",
      input: { call: { result: "no_answer" } },
      setup: { startAt: at("11:00", "2026-12-14"), subject: { type: "lead", id: LEAD.id }, state: { ...SHARED, lead: FOLLOW_UP_LEAD, tier: 3, cadences: { followup: followUpCursor(9) } } },
    },
    {
      name: "Unreachable 6 rings out: the ladder ends",
      description: "Six retries are behind it. The call made at Unreachable 6 rings out as well: nothing is left on the ladder, a note says so, and the agent stops.",
      input: { call: { result: "no_answer" } },
      setup: { startAt: at("11:00", "2026-12-14"), subject: { type: "lead", id: LEAD.id }, state: { ...SHARED, lead: { ...LEAD, status: "Unreachable 6" }, tier: 5, cadences: { unreachable: { ...followUpCursor(7), index: 7 } } } },
    },
  ]),
  definition: {
    schemaVersion: D,
    settingsSchema: {
      type: "object",
      properties: {
        crmServer: CRM_SETTING,
        followUpCadence: { type: "object", title: "Follow-up cadence", description: "When each follow-up attempt is due after the one before." },
        unreachableCadence: { type: "object", title: "Unreachable ladder", description: "Each Unreachable status with its day gap and slot rule. Match the gaps to the CRM's." },
        ghostedAfter: { type: "number", title: "Ghosted after", description: "Follow-up attempts in a row that rang with no answer before the lead is Ghosted (10 for the agent; human SDRs stay at 5)." },
      },
    },
    triggers: [{ id: "manual", type: "manual", notes: "Run by the lead's outreach with its state shared: the counters live in that run.", inputSchema: { type: "object", properties: { call: { type: "object", description: "The call's result" } } } }],
    nodes: [
      { id: "rang", type: "cadence.reset", name: "The number works", notes: "A call that rings clears the busy count, answered or not: the next busy result starts from one.", config: { key: "busy" } },
      { id: "kind", type: "if", name: "Is it a follow-up?", notes: "A Follow Up lead that does not answer uses the follow-up cadence and keeps its status; every other lead moves up the Unreachable ladder.", config: { condition: 'state.lead.status == "Follow Up"' } },
      {
        id: "fuCount",
        type: "cadence.record",
        name: "Count the follow-up attempt",
        notes: "Day 1 is the day of the agreed time. Only a call that rang counts; busy results keep their own count. The next attempt is in a different slot from this one.",
        config: { cadence: "=merge(settings.followUpCadence, { maxTotal: settings.ghostedAfter })", key: "followup", at: "=coalesce(input.call.startedAt, now())", tz: "=state.tz", calendar: "=state.calendar" },
      },
      crm("fuRemind", "Set the next reminder", "The lead stays Follow Up. The attempt count and the next reminder go on the record.", "update_lead", { id: "=state.lead.id", reminderAt: "=nodes.fuCount.at", followUpAttempts: "=nodes.fuCount.total" }, true),
      {
        id: "fuAgain",
        type: "end",
        name: "Call again as a follow-up",
        notes: "Follow-ups go ahead of everything but missed calls (high intent ahead of those too). A retry is made inside calling hours, except the same-day retry of a late attempt, which may pass 19:00.",
        config: { status: "completed", output: '={ next: "call", dueAt: nodes.fuCount.at, tier: state.lead.subStatus == "High Intent" ? 1 : 3, anyTime: !inWindow(nodes.fuCount.at, state.tz, state.calendar.window), reason: "follow_up" }' },
      },
      crm("ghost", "Mark Ghosted", "Every one of the attempts is already on the record as an activity.", "update_lead", { id: "=state.lead.id", status: "Ghosted", followUpAttempts: "=nodes.fuCount.total" }, true),
      { id: "ghosted", type: "end", name: "Stop: Ghosted", notes: "The agent stops calling. What happens to a Ghosted lead next is the team's call.", config: { status: "completed", output: '={ next: "end", reason: "ghosted" }' } },
      {
        id: "unCount",
        type: "cadence.record",
        name: "Count the unreachable try",
        notes: "Each try goes to the next part of the day in turn, with the CRM's day gap: a lead called in the late morning is called next in the early afternoon.",
        config: { cadence: "=settings.unreachableCadence", key: "unreachable", at: "=coalesce(input.call.startedAt, now())", tz: "=state.tz", calendar: "=state.calendar" },
      },
      crm("unMark", "Move to the next Unreachable", "The status changes through this logged update, and the reminder is set to the start of the target slot. The score rules stay the CRM's own.", "update_lead", { id: "=state.lead.id", status: "=nodes.unCount.item.status", reminderAt: "=nodes.unCount.at" }, true),
      { id: "unAgain", type: "end", name: "Call again at the reminder", notes: "Unreachable reminders are fifth in the queue, after every follow-up and every busy retry, whatever the score.", config: { status: "completed", output: '={ next: "call", dueAt: nodes.unCount.at, tier: 5, anyTime: false, reason: "unreachable" }' } },
      crm("unNote", "Note the end of the ladder", "All six Unreachable tries rang out.", "log_activity", { leadId: "=state.lead.id", type: "note", note: "AI agent: every Unreachable step rang with no answer." }, true),
      { id: "unDone", type: "end", name: "Stop: ladder finished", notes: "Nothing is left to try. The CRM's own rules for an exhausted lead apply from here.", config: { status: "completed", output: '={ next: "end", reason: "unreachable_exhausted" }' } },
    ],
    edges: [
      link("rang", "kind"),
      link("kind", "fuCount", "true", "follow-up"),
      link("kind", "unCount", "false", "any other lead"),
      link("fuCount", "fuRemind", "out"),
      link("fuCount", "ghost", "exhausted", "the tenth in a row"),
      link("fuRemind", "fuAgain"),
      link("ghost", "ghosted"),
      link("unCount", "unMark", "out"),
      link("unCount", "unNote", "exhausted", "after Unreachable 6"),
      link("unMark", "unAgain"),
      link("unNote", "unDone"),
    ],
  },
};

// ─── 4. Busy or didn't ring ──────────────────────────────────────────────────

const busyCursor = (over: Record<string, unknown>) => ({
  index: 4,
  tries: 0,
  startedAt: "2026-12-01T09:10:00.000Z",
  lastAt: "2026-12-01T09:45:00.000Z",
  lastSlot: "late_morning",
  dayCount: 4,
  lastDay: "2026-12-01",
  dayStartSlot: "late_morning",
  usedSlotsToday: ["late_morning"],
  total: 4,
  days: ["2026-12-01"],
  ...over,
});

const BUSY_RETRY: SignalTemplate = {
  slug: "sdr-busy-retry",
  name: "AI SDR: busy or didn't ring",
  category: "sales",
  description: "The call never rang: hold the lead until the next attempt time, five tries a day, and move it to Not Connecting after 15 in a row over three days.",
  details: [
    "Runs when the line was busy (which includes a declined call) or the call did not reach the phone: switched off, out of coverage, a network failure, an operator recording.",
    "",
    "The attempt is counted and the lead gets a **next attempt time**, before which the agent does not call it. Its status, its score and its reminders do not change: a Fresh lead stays Fresh, a Follow Up stays Follow Up and keeps its place in the queue.",
    "",
    "**Five tries a day**: the lead's normal turn, then 5, 10 and 20 minutes later, then about 3 hours later in a different part of the day. The day ends at 19:00; what is left moves to the next day, which starts one slot later than the day before.",
    "",
    "**Not Connecting**: 15 such results in a row, across at least 3 different days (it can stretch to four when the 19:00 cut-off pushes tries forward). The lead goes to a human SDR, who sees the whole attempt log: a long busy run is often a lead declining the calls.",
  ].join("\n"),
  setup: ["A CRM MCP server with update_lead", "Run by AI SDR: lead outreach with its state shared"],
  requires: ["sdr-handoff"],
  settings: { crmServer: "crm", busyCadence: BUSY_CADENCE, notConnecting: { attempts: 15, days: 3 } },
  scenarios: withExpect("sdr-busy-retry", [
    {
      name: "First busy of the day: again in 5 minutes",
      description: "Busy at 11:10. The lead is held until 11:15 and comes back fourth in the queue; nothing else on its record changes.",
      input: { call: { result: "busy" } },
      setup: { startAt: at("11:10"), subject: { type: "lead", id: LEAD.id }, state: SHARED },
    },
    {
      name: "Busy on a high-intent follow-up: keeps its place",
      description: "The call was a due high-intent follow-up. The retry is counted the same way but stays first in the queue.",
      input: { call: { result: "no_ring" } },
      setup: { startAt: at("16:00"), subject: { type: "lead", id: LEAD.id }, state: { ...SHARED, lead: { ...FOLLOW_UP_LEAD, subStatus: "High Intent" }, tier: 1 } },
    },
    {
      name: "The fifth try of the day: tomorrow, one slot later",
      description: "Four tries are spent since 11:10. The fifth, at 14:45, is busy too: the day's budget is gone, so the next try is tomorrow at 13:00, the slot after the one today started in.",
      input: { call: { result: "busy" } },
      setup: { startAt: at("14:45"), subject: { type: "lead", id: LEAD.id }, state: { ...SHARED, cadences: { busy: busyCursor({}) } } },
    },
    {
      name: "The fifteenth in a row, on the third day: Not Connecting",
      description: "Fourteen results over three days are counted. One more busy: the lead becomes Not Connecting and is handed to an available SDR.",
      input: { call: { result: "busy" } },
      setup: {
        startAt: at("18:40", "2026-12-03"),
        subject: { type: "lead", id: LEAD.id },
        state: { ...SHARED, cadences: { busy: busyCursor({ total: 14, lastDay: "2026-12-03", lastAt: "2026-12-03T14:35:00.000Z", lastSlot: "late_afternoon", dayStartSlot: "late_afternoon", usedSlotsToday: ["late_afternoon"], days: ["2026-12-01", "2026-12-02", "2026-12-03"] }) } },
      },
      overrides: { "sdr-handoff/pool": { results: [POOL] } },
    },
  ]),
  definition: {
    schemaVersion: D,
    settingsSchema: {
      type: "object",
      properties: {
        crmServer: CRM_SETTING,
        busyCadence: { type: "object", title: "Busy cadence", description: "The gaps between tries in one day, and how many tries a day." },
        notConnecting: { type: "object", title: "Not Connecting rule", description: "How many results in a row, across how many different days." },
      },
    },
    triggers: [{ id: "manual", type: "manual", notes: "Run by the lead's outreach with its state shared: the count lives in that run.", inputSchema: { type: "object", properties: { call: { type: "object", description: "The call's result" } } } }],
    nodes: [
      {
        id: "count",
        type: "cadence.record",
        name: "Count the attempt",
        notes: "Adds this result to the run of busy and didn't-ring results and works out the next try: 5, 10, 20 minutes, then about 3 hours later in another part of the day, five a day, the next day starting one slot later.",
        config: { cadence: "=settings.busyCadence", key: "busy", at: "=coalesce(input.call.startedAt, now())", tz: "=state.tz", calendar: "=state.calendar" },
      },
      { id: "streak", type: "if", name: "Fifteen in a row, over three days?", notes: "Both must hold: the count alone is not enough before the third day.", config: { condition: "nodes.count.total >= settings.notConnecting.attempts && nodes.count.distinctDays >= settings.notConnecting.days" } },
      crm("hold", "Set the next attempt time", "Holds the lead out of the queue until then. No reminder is created, and the status and score stay as they are.", "update_lead", { id: "=state.lead.id", nextAttemptAt: "=nodes.count.at" }, true),
      {
        id: "again",
        type: "end",
        name: "Call again at that time",
        notes: "Busy retries are fourth in the queue. A retry on a follow-up call keeps the follow-up's place instead.",
        config: { status: "completed", output: '={ next: "call", dueAt: nodes.count.at, tier: min(coalesce(state.tier, 6), 4), anyTime: false, reason: "busy_retry" }' },
      },
      crm("mark", "Mark Not Connecting", "The new status, set through a logged update like every status change.", "update_lead", { id: "=state.lead.id", status: "Not Connecting" }, true),
      {
        id: "handoff",
        type: "subflow",
        name: "Hand to a human SDR",
        notes: "The lead goes to an available pool SDR with the attempt log, who should treat a long busy run as a lead rejecting the calls rather than a bad number.",
        config: {
          signal: "sdr-handoff",
          wait: true,
          input: '={ lead: state.lead, tz: state.tz, reason: "not_connecting", summary: "No call reached the phone: " + str(nodes.count.total) + " busy or didn\'t-ring results in a row over " + str(nodes.count.distinctDays) + " days." }',
        },
      },
      { id: "stop", type: "end", name: "Stop: Not Connecting", notes: "The agent stops working the lead.", config: { status: "completed", output: '={ next: "end", reason: "not_connecting" }' } },
    ],
    edges: [
      link("count", "streak"),
      link("streak", "mark", "true", "Not Connecting"),
      link("streak", "hold", "false", "try again"),
      link("hold", "again"),
      link("mark", "handoff"),
      link("handoff", "stop"),
    ],
  },
};

// ─── 5. Conversation outcome ─────────────────────────────────────────────────

const answered = (over: Record<string, unknown>) => ({ call: { result: "answered", ...TALK, ...over } });

const CONVERSATION: SignalTemplate = {
  slug: "sdr-conversation",
  name: "AI SDR: conversation outcome",
  category: "sales",
  description: "The lead answered: update the record, write the note, then act on what the lead wanted, from a booked demo to 'don't call me again'.",
  details: [
    "Runs after every answered call. Before anything else the retry counters are cleared (an answered call resets them), the lead record takes the details the lead gave (a field changes only when there is a new value) and an activity note is written in the language of the call: summary, pain points, what the lead is most interested in, the most important feature, the next step, and for a booked demo an outline for the closer.",
    "",
    "Then the outcome decides:",
    "",
    "- **Wants a demo**: the slot was held during the call (*AI SDR: demo booking*); the lead goes to a human SDR as Demo Booked.",
    "- **Call me later / not now**: Follow Up, with a reminder at the agreed time. An exact time is kept even outside calling hours; a vague one (\"tomorrow\") goes inside the window.",
    "- **Not interested, don't call me again, wrong number**: closed as Not Interested with the matching sub-status and the lead's own words, tagged *Closed by AI agent*.",
    "- **Insists on a person**, or no demo slot suits: handed to a human SDR as Follow Up, high intent.",
    "- **Not the right person**: *AI SDR: wrong contact*.",
    "- **The line dropped** and the callback was not answered: *AI SDR: line drop*, before any of the above.",
  ].join("\n"),
  setup: ["A CRM MCP server with update_lead and log_activity", "Run by AI SDR: lead outreach with its state shared"],
  requires: ["sdr-line-drop", "sdr-wrong-contact", "sdr-handoff"],
  settings: { crmServer: "crm", subStatuses: { not_interested: "Not interested", do_not_call: "Do not call", wrong_number: "Misunderstood" } },
  scenarios: withExpect("sdr-conversation", [
    {
      name: "Wants a demo",
      description: "A slot is already held with a closer. The record and the note are written, the lead is handed to an available SDR as Demo Booked, and the agent stops.",
      input: answered({ outcome: "demo_booked", demo: DEMO }),
      setup: { startAt: at("12:10"), subject: { type: "lead", id: LEAD.id }, state: SHARED },
      overrides: { "sdr-handoff/pool": { results: [POOL] } },
    },
    {
      name: "\"Call me tomorrow\", no hour",
      description: "A vague time goes inside the window: the follow-up is tomorrow at 11:00 in the lead's time, and the lead becomes Follow Up.",
      input: answered({ outcome: "call_later", followUpAt: at("00:00", "2026-12-02"), followUpExact: false }),
      setup: { startAt: at("17:20"), subject: { type: "lead", id: LEAD.id }, state: SHARED },
    },
    {
      name: "\"Call me at nine tonight\"",
      description: "An exact time the lead chose is kept even outside calling hours: 21:00, flagged as callable at any time. The agent never suggests such a time itself.",
      input: answered({ outcome: "call_later", followUpAt: at("21:00"), followUpExact: true, highIntent: true }),
      setup: { startAt: at("17:20"), subject: { type: "lead", id: LEAD.id }, state: SHARED },
    },
    {
      name: "\"Don't call me again\"",
      description: "Closed as Not Interested with the do-not-call sub-status and the lead's own words, tagged as closed by the AI agent. There is no separate do-not-call flag.",
      input: answered({ outcome: "do_not_call", note: "Please take me off your list." }),
      setup: { startAt: at("12:10"), subject: { type: "lead", id: LEAD.id }, state: SHARED },
    },
    {
      name: "Insists on talking to a person",
      description: "The agent promises no time. The lead named none either, so the follow-up is within the hour, with an available SDR, as Follow Up and high intent.",
      input: answered({ outcome: "wants_human", wants: "Prices for 180 users", note: "I want to talk to someone from your team." }),
      setup: { startAt: at("12:10"), subject: { type: "lead", id: LEAD.id }, state: SHARED },
      overrides: { "sdr-handoff/pool": { results: [POOL] } },
    },
    {
      name: "The line dropped while it was going well",
      description: "The callback rang out. Nothing is written to the record; the line-drop rules decide: Follow Up, with the next attempt about two hours later the same day.",
      input: answered({ outcome: "line_drop", stage: "going_well", callback: "no_answer", endedAt: at("14:00") }),
      setup: { startAt: at("14:01"), subject: { type: "lead", id: LEAD.id }, state: SHARED },
    },
  ]),
  definition: {
    schemaVersion: D,
    settingsSchema: { type: "object", properties: { crmServer: CRM_SETTING, subStatuses: { type: "object", title: "Not Interested sub-statuses", description: "The sub-status each closing outcome uses when the agent did not pick one from the CRM's list." } } },
    triggers: [{ id: "manual", type: "manual", notes: "Run by the lead's outreach with its state shared, for an answered outbound call or one the lead started.", inputSchema: { type: "object", properties: { call: { type: "object", description: "The answered call: outcome, summary, fields, follow-up time, demo..." } } } }],
    nodes: [
      { id: "dropped", type: "if", name: "Did the line drop?", notes: "A dropped call whose callback was not answered is not a finished conversation: the line-drop rules decide what it counts as.", config: { condition: 'input.call.outcome == "line_drop"' } },
      { id: "lineDrop", type: "subflow", name: "Line drop", notes: "How far the call got and how the callback ended decide: a no-answer, a busy result, or a follow-up later today.", config: { signal: "sdr-line-drop", wait: true, state: "share", input: "={ call: input.call }" } },
      { id: "relay", type: "end", name: "Pass the decision on", notes: "What the case decided goes back to the lead's run unchanged.", config: { status: "completed", output: "=last" } },
      { id: "forget", type: "set", name: "Clear the retry counters", notes: "An answered call resets every count to zero: busy, unreachable and follow-up attempts.", config: { ops: [{ path: "cadences", op: "unset" }] } },
      crm("record", "Update the lead record", "Contact name, number of users, branches, industry, corrected contact details. Existing values stay: a detail the call did not cover is never cleared.", "update_lead", { id: "=state.lead.id", fields: "=input.call.fields", language: "=input.call.language" }, true),
      crm(
        "note",
        "Write the call note",
        "Written before the next call starts, in the language of the call. For a booked demo it also holds a suggested outline for the closer.",
        "log_activity",
        { leadId: "=state.lead.id", type: "call_note", language: "=input.call.language", note: { summary: "=input.call.summary", painPoints: "=input.call.painPoints", interest: "=input.call.interest", keyFeature: "=input.call.keyFeature", nextStep: "=input.call.nextStep", demoOutline: "=input.call.demo.outline" } },
        true,
      ),
      {
        id: "outcome",
        type: "switch",
        name: "What did the lead want?",
        notes: "Every answered call ends in one of these. An outcome nobody recognises is treated as 'call me later'.",
        config: {
          value: "input.call.outcome",
          cases: [
            { port: "demo", label: "wants a demo", equals: "demo_booked" },
            { port: "later", label: "call me later / not now", equals: ["call_later", "not_now"] },
            { port: "closed", label: "not interested / don't call / wrong number", equals: ["not_interested", "do_not_call", "wrong_number"] },
            { port: "human", label: "insists on a person / no slot suits", equals: ["wants_human", "no_slot"] },
            { port: "wrong_person", label: "not the right person", equals: "wrong_person" },
          ],
        },
      },
      {
        id: "demoHandoff",
        type: "subflow",
        name: "Hand over the booked demo",
        notes: "The opportunity is created in the name of the SDR chosen from the pool, with the closer assigned and the label Created by AI agent. On the call the agent only said a colleague will be in touch with the meeting details.",
        config: {
          signal: "sdr-handoff",
          wait: true,
          input: '={ lead: state.lead, tz: state.tz, reason: "demo_booked", demo: input.call.demo, summary: input.call.summary, painPoints: input.call.painPoints, company: input.call.fields, wants: input.call.wants, language: input.call.language, askedFor: input.call.askedFor }',
        },
      },
      {
        id: "humanHandoff",
        type: "subflow",
        name: "Hand to a human SDR",
        notes: "The lead asked for a person, or no demo slot suited it. A time the lead named becomes the follow-up time; its preferred demo times go in the note.",
        config: {
          signal: "sdr-handoff",
          wait: true,
          input: '={ lead: state.lead, tz: state.tz, reason: input.call.outcome == "no_slot" ? "no_slot" : "wants_human", said: input.call.note, summary: input.call.summary, painPoints: input.call.painPoints, company: input.call.fields, wants: input.call.wants, preferredTimes: input.call.preferredTimes, followUpAt: input.call.followUpAt, language: input.call.language, askedFor: input.call.askedFor }',
        },
      },
      { id: "handedOff", type: "end", name: "Stop: a person has it", notes: "Once the lead moves to a human SDR the agent stops working it and no longer calls it.", config: { status: "completed", output: '={ next: "end", reason: last.assigned == true ? "handed_off" : "handoff_pending" }' } },
      {
        id: "agreed",
        type: "compute",
        name: "The agreed time",
        notes: "An exact time is kept as the lead said it. A vague one goes inside the calling window of that day; with no time at all it is this time tomorrow, inside the window.",
        config: {
          value: {
            at: "=input.call.followUpAt == null ? clampToWindow(addDays(now(), 1), state.tz, state.calendar.window) : input.call.followUpExact == false ? clampToWindow(input.call.followUpAt, state.tz, state.calendar.window) : input.call.followUpAt",
            anyTime: "=input.call.followUpAt != null && input.call.followUpExact != false",
          },
        },
      },
      crm("followUp", "Mark Follow Up", "A reminder at the agreed time, confirmed to the lead in its own local time.", "update_lead", { id: "=state.lead.id", status: "Follow Up", subStatus: '=input.call.highIntent == true ? "High Intent" : null', reminderAt: "=nodes.agreed.at" }, true),
      { id: "remember", type: "set", name: "Remember it is a follow-up", notes: "The lead's run now treats it as a follow-up: its retries use the follow-up cadence.", config: { ops: [{ path: "lead.status", value: "Follow Up" }, { path: "lead.subStatus", value: '=input.call.highIntent == true ? "High Intent" : null' }] } },
      { id: "againLater", type: "end", name: "Call at the agreed time", notes: "A due follow-up goes ahead of everything in the queue except missed calls; a high-intent one ahead of those too.", config: { status: "completed", output: '={ next: "call", dueAt: nodes.agreed.at, tier: input.call.highIntent == true ? 1 : 3, anyTime: nodes.agreed.anyTime, reason: "follow_up" }' } },
      crm("close", "Close as Not Interested", "The sub-status is from the list human SDRs use, with a short note in the lead's own words. The tag lets the SDR manager filter what the agent closed and check it against the call evaluations.", "update_lead", { id: "=state.lead.id", status: "Not Interested", subStatus: "=coalesce(input.call.subStatus, settings.subStatuses[input.call.outcome])", tags: ["Closed by AI agent"], note: "=input.call.note" }, true),
      { id: "closedEnd", type: "end", name: "Stop: closed", notes: "The lead is closed and the agent stops.", config: { status: "completed", output: '={ next: "end", reason: "not_interested" }' } },
      { id: "wrongContact", type: "subflow", name: "Wrong contact", notes: "The person is not the right contact: add the right one, pass on directions, or close a plain wrong number.", config: { signal: "sdr-wrong-contact", wait: true, state: "share", input: "={ call: input.call }" } },
    ],
    edges: [
      link("dropped", "lineDrop", "true"),
      link("dropped", "forget", "false"),
      link("lineDrop", "relay"),
      link("forget", "record"),
      link("record", "note"),
      link("note", "outcome"),
      link("outcome", "demoHandoff", "demo"),
      link("outcome", "agreed", "later"),
      link("outcome", "close", "closed"),
      link("outcome", "humanHandoff", "human"),
      link("outcome", "wrongContact", "wrong_person"),
      link("outcome", "agreed", "default", "unclear: check back"),
      link("demoHandoff", "handedOff"),
      link("humanHandoff", "handedOff"),
      link("agreed", "followUp"),
      link("followUp", "remember"),
      link("remember", "againLater"),
      link("close", "closedEnd"),
      link("wrongContact", "relay"),
    ],
  },
};

// ─── 6. Line drop ────────────────────────────────────────────────────────────

const dropInput = (stage: string, callback: string, endedAt: string) => ({ call: { result: "answered", outcome: "line_drop", stage, callback, endedAt } });

const LINE_DROP: SignalTemplate = {
  slug: "sdr-line-drop",
  name: "AI SDR: line drop",
  category: "sales",
  description: "A call dropped and the one immediate callback was not answered: decide what it counts as from how far the call had got.",
  details: [
    "The agent calls back once, immediately (that is part of *AI SDR: place a call*). This signal runs only when that callback was not answered.",
    "",
    "**Going well** means the lead agreed to talk and answered at least one question, and had not said it is not interested. **The beginning** means the line dropped before that.",
    "",
    "| When the line dropped | Callback | What happens |",
    "| --- | --- | --- |",
    "| At the beginning | Rang, no answer | Status unchanged; counts as a normal rang-no-answer result |",
    "| At the beginning | Busy or didn't ring | Busy cadence, with follow-up priority |",
    "| Going well | Rang, no answer | Follow Up, next attempt later the same day |",
    "| Going well | Busy or didn't ring | Follow Up, high intent, due 5 minutes later |",
    "",
    "**Later the same day** is about 2 hours after the drop. With less than 2 hours left before 19:00 it is halfway between the drop and 19:00, never sooner than 15 minutes (17:30 is retried at 18:15). After 18:45 it is 15 minutes after the drop even past 19:00 (18:50 is retried at 19:05). That attempt is attempt 1 of the follow-up cadence.",
  ].join("\n"),
  setup: ["A CRM MCP server with update_lead", "Run by AI SDR: conversation outcome with its state shared"],
  settings: { crmServer: "crm", sameDayRetry: SAME_DAY_RETRY, recallMinutes: 5 },
  scenarios: withExpect("sdr-line-drop", [
    {
      name: "At the beginning, the callback rang out",
      description: "Nothing was said yet. The lead's status is unchanged and the call counts as a normal rang-no-answer result.",
      input: dropInput("beginning", "no_answer", at("12:00")),
      setup: { startAt: at("12:01"), subject: { type: "lead", id: LEAD.id }, state: SHARED },
    },
    {
      name: "At the beginning, the callback was busy",
      description: "The lead enters the busy cadence, but with a follow-up's place in the queue instead of the fourth.",
      input: dropInput("beginning", "busy", at("12:00")),
      setup: { startAt: at("12:01"), subject: { type: "lead", id: LEAD.id }, state: SHARED },
    },
    {
      name: "Going well at 14:00, the callback rang out",
      description: "Follow Up, with the next attempt about two hours after the drop: 16:00 the same day.",
      input: dropInput("going_well", "no_answer", at("14:00")),
      setup: { startAt: at("14:01"), subject: { type: "lead", id: LEAD.id }, state: SHARED },
    },
    {
      name: "Going well at 17:30, the callback rang out",
      description: "Less than two hours remain before 19:00, so the attempt is halfway between the drop and 19:00: 18:15.",
      input: dropInput("going_well", "no_answer", at("17:30")),
      setup: { startAt: at("17:31"), subject: { type: "lead", id: LEAD.id }, state: SHARED },
    },
    {
      name: "Going well at 18:50, the callback rang out",
      description: "After 18:45 the attempt is 15 minutes after the drop even when that passes 19:00: 19:05, still the same day.",
      input: dropInput("going_well", "no_answer", at("18:50")),
      setup: { startAt: at("18:51"), subject: { type: "lead", id: LEAD.id }, state: SHARED },
    },
    {
      name: "Going well, the callback was busy",
      description: "The lead was engaged a moment ago: Follow Up, high intent, due 5 minutes later and first in the queue.",
      input: dropInput("going_well", "busy", at("15:00")),
      setup: { startAt: at("15:01"), subject: { type: "lead", id: LEAD.id }, state: SHARED },
    },
  ]),
  definition: {
    schemaVersion: D,
    settingsSchema: {
      type: "object",
      properties: {
        crmServer: CRM_SETTING,
        sameDayRetry: { type: "object", title: "Later the same day", description: "The rule for the attempt after a drop that was going well: minutes later, the minimum gap, and the local time after which it may pass the window's end." },
        recallMinutes: { type: "number", title: "Recall after (minutes)", description: "How soon to call again when the callback did not even ring." },
      },
    },
    triggers: [{ id: "manual", type: "manual", notes: "Run by the conversation-outcome signal with its state shared.", inputSchema: { type: "object", properties: { call: { type: "object", description: "The dropped call: stage (beginning | going_well) and callback (no_answer | busy | no_ring)" } } } }],
    nodes: [
      {
        id: "how",
        type: "decision",
        name: "How far, and how did the callback end?",
        notes: "Going well: the lead agreed to talk and answered at least one question, and had not said it is not interested. Anything short of that is the beginning. The table is the one in the description; the first row that fits wins.",
        config: {
          inputs: [
            { id: "stage", label: "Line dropped", value: "=input.call.stage" },
            { id: "callback", label: "Callback", value: "=input.call.callback" },
          ],
          rules: [
            { label: "At the start, callback rang out", when: { stage: '=value != "going_well"', callback: "no_answer" }, port: "early_ring" },
            { label: "At the start, callback busy / no ring", when: { stage: '=value != "going_well"' }, port: "early_busy" },
            { label: "Going well, callback rang out", when: { stage: "going_well", callback: "no_answer" }, port: "well_ring" },
          ],
        },
      },
      { id: "asNoAnswer", type: "end", name: "Count as rang, no answer", notes: "The status is unchanged; the lead's run counts it on the no-answer ladder like any other.", config: { status: "completed", output: '={ next: "no_answer", reason: "line_drop" }' } },
      { id: "priority", type: "set", name: "Give it follow-up priority", notes: "The busy retries that follow keep a follow-up's place in the queue.", config: { ops: [{ path: "tier", value: "=min(coalesce(state.tier, 6), 3)" }] } },
      { id: "asBusy", type: "end", name: "Count as busy", notes: "The lead's run counts it on the busy cadence.", config: { status: "completed", output: '={ next: "busy", reason: "line_drop" }' } },
      {
        id: "sameDay",
        type: "time.next",
        name: "Later the same day",
        notes: "About 2 hours after the drop; halfway to 19:00 when less remains, never sooner than 15 minutes; after 18:45, 15 minutes later even past 19:00. Always the same day.",
        config: { rule: "=settings.sameDayRetry", base: "=coalesce(input.call.endedAt, now())", tz: "=state.tz", calendar: "=state.calendar" },
      },
      { id: "soon", type: "compute", name: "In five minutes", notes: "The callback did not ring at all, a moment after a good conversation: try again almost at once.", config: { value: { at: "=addMinutes(now(), settings.recallMinutes)" } } },
      {
        id: "remember",
        type: "set",
        name: "It is a follow-up now",
        notes: "Keeps the attempt time, clears the retry counters (the lead did answer), and marks the lead a follow-up, high intent when the callback could not even ring.",
        config: {
          ops: [
            { path: "due", value: "=last.at" },
            { path: "cadences", op: "unset" },
            { path: "lead.status", value: "Follow Up" },
            { path: "lead.subStatus", value: '=input.call.callback == "no_answer" ? null : "High Intent"' },
          ],
        },
      },
      crm("mark", "Mark Follow Up", "The activity already notes the drop and how far the call got; this sets the status and the reminder.", "update_lead", { id: "=state.lead.id", status: "Follow Up", subStatus: "=state.lead.subStatus", reminderAt: "=state.due" }, true),
      {
        id: "again",
        type: "end",
        name: "Call at that time",
        notes: "This attempt is attempt 1 of the follow-up cadence: if it rings out, the lead continues on that cadence. It may be made after 19:00.",
        config: { status: "completed", output: '={ next: "call", dueAt: state.due, tier: state.lead.subStatus == "High Intent" ? 1 : 3, anyTime: true, reason: "line_drop" }' },
      },
    ],
    edges: [
      link("how", "asNoAnswer", "early_ring"),
      link("how", "priority", "early_busy"),
      link("how", "sameDay", "well_ring"),
      link("how", "soon", "default", "going well, callback busy / no ring"),
      link("priority", "asBusy"),
      link("sameDay", "remember"),
      link("soon", "remember"),
      link("remember", "mark"),
      link("mark", "again"),
    ],
  },
};

// ─── 7. Wrong contact ────────────────────────────────────────────────────────

const WRONG_CONTACT: SignalTemplate = {
  slug: "sdr-wrong-contact",
  name: "AI SDR: wrong contact",
  category: "sales",
  description: "The person who answered is not the right contact: call the one they named, pass their directions to a human, or close a plain wrong number.",
  details: [
    "When the person is not the right contact, the agent asks for the right person's name and number.",
    "",
    "- **A number was given**: the new contact is added to the *same lead*, not as a new lead, and becomes the number the agent calls next. The old contact stays on the record, and the next call opens by naming who referred the agent.",
    "- **Help but no number** (\"call the office and ask for HR\"): the agent notes what was said and the lead moves to a human SDR.",
    "- **A plain wrong number** with no other contact: closed as Not Interested, sub-status Misunderstood.",
  ].join("\n"),
  setup: ["A CRM MCP server with add_contact and update_lead", "Run by AI SDR: conversation outcome with its state shared"],
  requires: ["sdr-handoff"],
  settings: { crmServer: "crm", wrongNumberSubStatus: "Misunderstood" },
  scenarios: withExpect("sdr-wrong-contact", [
    {
      name: "They give the right person's number",
      description: "The contact is added to the same lead and becomes the number called next, inside calling hours; the next call names who referred the agent.",
      input: answered({ outcome: "wrong_person", newContact: { name: "Hany Wahba", phone: "+201119876543" } }),
      setup: { startAt: at("12:10"), subject: { type: "lead", id: LEAD.id }, state: SHARED },
    },
    {
      name: "\"Call the office and ask for HR\"",
      description: "Directions but no number: what was said is noted and the lead moves to a human SDR as Follow Up.",
      input: answered({ outcome: "wrong_person", directions: "Call the head office and ask for the HR manager." }),
      setup: { startAt: at("12:10"), subject: { type: "lead", id: LEAD.id }, state: SHARED },
      overrides: { "sdr-handoff/pool": { results: [POOL] } },
    },
    {
      name: "A plain wrong number",
      description: "No other contact and no directions: closed as Not Interested, sub-status Misunderstood, tagged as closed by the AI agent.",
      input: answered({ outcome: "wrong_person", note: "You have the wrong number." }),
      setup: { startAt: at("12:10"), subject: { type: "lead", id: LEAD.id }, state: SHARED },
    },
  ]),
  definition: {
    schemaVersion: D,
    settingsSchema: { type: "object", properties: { crmServer: CRM_SETTING, wrongNumberSubStatus: { type: "string", title: "Wrong-number sub-status", description: "The Not Interested sub-status for a plain wrong number." } } },
    triggers: [{ id: "manual", type: "manual", notes: "Run by the conversation-outcome signal with its state shared.", inputSchema: { type: "object", properties: { call: { type: "object", description: "The call: newContact { name, phone } or directions" } } } }],
    nodes: [
      { id: "hasNumber", type: "if", name: "Did they give a number?", notes: "The agent asked for the right person's name and number.", config: { condition: "input.call.newContact.phone != null" } },
      crm("add", "Add the contact to the lead", "A new contact on the same lead, never a new lead. The old contact stays on the record.", "add_contact", { leadId: "=state.lead.id", name: "=input.call.newContact.name", phone: "=input.call.newContact.phone", referredBy: "=state.lead.name" }, true),
      {
        id: "use",
        type: "set",
        name: "Call that number next",
        notes: "Remembers who referred the agent, then switches the run to the new contact's name and number.",
        config: {
          ops: [
            { path: "referredBy", value: "=state.lead.name" },
            { path: "lead.phone", value: "=input.call.newContact.phone" },
            { path: "lead.name", value: "=coalesce(input.call.newContact.name, state.lead.name)" },
          ],
        },
      },
      { id: "callNew", type: "end", name: "Call the new contact", notes: "A normal call in the lead's turn, inside calling hours, opening with who gave the number.", config: { status: "completed", output: '={ next: "call", dueAt: now(), tier: 6, anyTime: false, reason: "new_contact" }' } },
      { id: "directions", type: "if", name: "Did they say whom to ask?", notes: "Help without a number: \"call the office and ask for HR\".", config: { condition: "input.call.directions != null" } },
      {
        id: "handoff",
        type: "subflow",
        name: "Hand to a human SDR",
        notes: "A person follows the directions; the note holds exactly what was said.",
        config: { signal: "sdr-handoff", wait: true, input: '={ lead: state.lead, tz: state.tz, reason: "wrong_contact_directions", said: input.call.directions, summary: input.call.summary, language: input.call.language }' },
      },
      { id: "handed", type: "end", name: "Stop: a person has it", notes: "The agent stops working the lead.", config: { status: "completed", output: '={ next: "end", reason: "handed_off" }' } },
      crm("close", "Close as a wrong number", "Not Interested, sub-status Misunderstood, tagged as closed by the AI agent.", "update_lead", { id: "=state.lead.id", status: "Not Interested", subStatus: "=settings.wrongNumberSubStatus", tags: ["Closed by AI agent"], note: "=input.call.note" }, true),
      { id: "closed", type: "end", name: "Stop: closed", notes: "The lead is closed and the agent stops.", config: { status: "completed", output: '={ next: "end", reason: "wrong_number" }' } },
    ],
    edges: [
      link("hasNumber", "add", "true"),
      link("hasNumber", "directions", "false"),
      link("add", "use"),
      link("use", "callNew"),
      link("directions", "handoff", "true"),
      link("directions", "close", "false", "a plain wrong number"),
      link("handoff", "handed"),
      link("close", "closed"),
    ],
  },
};

// ─── 8. Handoff ──────────────────────────────────────────────────────────────

const HANDOFF_INPUT = { lead: LEAD, tz: CAIRO, summary: TALK.summary, painPoints: TALK.painPoints, company: TALK.fields, language: "ar-EG" };

const HANDOFF: SignalTemplate = {
  slug: "sdr-handoff",
  name: "AI SDR: handoff to a human SDR",
  category: "sales",
  description: "Choose the human SDR who takes a lead from the AI agent, set the follow-up time, write the handoff note and tell them.",
  details: [
    "A lead moves from the AI agent to a human SDR from the pool, who becomes its owner. The SDR is chosen at the moment of handoff; there is no later reassignment.",
    "",
    "**Choosing the SDR**",
    "",
    "1. If the lead asked for a specific person who is on the team, it goes to that person.",
    "2. Otherwise, if any pool SDR is available (signed in, checked in, not paused, not on leave or a day off), it goes to one of them, random but balanced: at random among those with the fewest AI handoffs that day.",
    "3. If nobody is available, it goes to the pool SDR whose next workday starts soonest, ties broken the same way.",
    "4. For a demo booked for the same day only available SDRs are picked; with none, the SDR manager is told.",
    "",
    "**Follow-up time**: the time the lead named; else within the next hour for an available SDR; else the start of the SDR's next workday, so the lead does not sit overdue overnight.",
    "",
    "**What the SDR receives** depends on the reason (the *Statuses* setting): Demo Booked with the opportunity in their name, Follow Up with high intent, Not Connecting, or Follow Up.",
    "",
    "**The note** holds the reason with what the lead said, the call summary, pain points and company details, what the lead wants from the human, the follow-up time, the language of the call and the assigned SDR.",
    "",
    "**Set up**: `list_pool_sdrs` answers `{ sdrs: [{ id, name, available, paused, onLeave, nextShiftAt }] }` from the pool settings and HR attendance.",
  ].join("\n"),
  setup: ["A CRM MCP server with list_pool_sdrs, update_lead, log_activity, create_opportunity and notify_user", "The SDR manager's user id in settings"],
  settings: {
    crmServer: "crm",
    tz: CAIRO,
    followUpWithinMinutes: 60,
    managerId: "sdr-manager",
    statuses: {
      demo_booked: { status: "Demo Booked", subStatus: null },
      wants_human: { status: "Follow Up", subStatus: "High Intent" },
      no_slot: { status: "Follow Up", subStatus: "High Intent" },
      owner_unavailable: { status: "Follow Up", subStatus: "High Intent" },
      not_connecting: { status: "Not Connecting", subStatus: null },
      wrong_contact_directions: { status: "Follow Up", subStatus: null },
    },
  },
  scenarios: withExpect("sdr-handoff", [
    {
      name: "Someone is available: the least loaded",
      description: "Two pool SDRs are available and one is on leave. The lead goes to one of the two available (at random among the fewest handoffs today), as Follow Up and high intent, with a follow-up within the hour.",
      input: { ...HANDOFF_INPUT, reason: "wants_human", said: "I want to talk to someone from your team.", wants: "Prices for 180 users" },
      setup: { startAt: at("12:15"), subject: { type: "lead", id: LEAD.id } },
      overrides: { pool: { results: [POOL] } },
    },
    {
      name: "The lead asked for a named SDR",
      description: "The lead asked for Salma, who is on the team but on leave: it still goes to her, and the follow-up is the start of her next workday.",
      input: { ...HANDOFF_INPUT, reason: "wants_human", askedFor: "sdr-salma", said: "Salma called me last year, I'll talk to her." },
      setup: { startAt: at("12:15"), subject: { type: "lead", id: LEAD.id } },
      overrides: { pool: { results: [POOL] } },
    },
    {
      name: "Everybody has gone home",
      description: "No pool SDR is available at 20:00. The lead goes to the one whose next workday starts soonest, with the follow-up at the start of that workday.",
      input: { ...HANDOFF_INPUT, reason: "wants_human", said: "Have someone call me." },
      setup: { startAt: at("20:00"), subject: { type: "lead", id: LEAD.id } },
      overrides: { pool: { results: [POOL_OFF] } },
    },
    {
      name: "A demo booked for today, nobody available",
      description: "Only an available SDR may take a same-day demo. With none, nobody is assigned and the SDR manager is told.",
      input: { ...HANDOFF_INPUT, reason: "demo_booked", demo: { ...DEMO, at: at("21:00") } },
      setup: { startAt: at("20:00"), subject: { type: "lead", id: LEAD.id } },
      overrides: { pool: { results: [POOL_OFF] } },
    },
    {
      name: "A booked demo",
      description: "The opportunity is created at Demo Booked in the chosen SDR's name, with the closer assigned and the label Created by AI agent; the lead's owner becomes that SDR, who is notified.",
      input: { ...HANDOFF_INPUT, reason: "demo_booked", demo: DEMO },
      setup: { startAt: at("12:15"), subject: { type: "lead", id: LEAD.id } },
      overrides: { pool: { results: [POOL] } },
    },
  ]),
  definition: {
    schemaVersion: D,
    settingsSchema: {
      type: "object",
      properties: {
        crmServer: CRM_SETTING,
        tz: { type: "string", title: "Team time zone", description: "The day the per-SDR handoff count belongs to, and 'the same day' for a demo." },
        followUpWithinMinutes: { type: "number", title: "Follow up within (minutes)", description: "For an available SDR when the lead named no time." },
        managerId: { type: "string", title: "SDR manager's CRM user", description: "Told when nobody can take a same-day demo." },
        statuses: { type: "object", title: "Statuses", description: "The lead status and sub-status the SDR receives for each handoff reason." },
      },
    },
    triggers: [
      {
        id: "manual",
        type: "manual",
        notes: "Run by the other signals whenever a lead leaves the AI agent.",
        inputSchema: {
          type: "object",
          properties: {
            lead: { type: "object" },
            reason: { type: "string", enum: ["demo_booked", "wants_human", "no_slot", "owner_unavailable", "not_connecting", "wrong_contact_directions"] },
            askedFor: { type: ["string", "null"], description: "The SDR the lead asked for, by CRM user id" },
            followUpAt: { type: ["string", "null"], description: "A time the lead named" },
            demo: { type: ["object", "null"], description: "{ at, closerId, outline } for a booked demo" },
          },
          required: ["lead", "reason"],
        },
      },
    ],
    nodes: [
      crm("pool", "Read the pool", "The SDRs the manager selected to receive AI handoffs, each with whether it is available now (signed in and checked in), paused, on leave or a day off, and when its next workday starts.", "list_pool_sdrs", {}),
      { id: "asked", type: "if", name: "Did the lead ask for someone on the team?", notes: "A named person who is on the team takes the lead, whatever their availability.", config: { condition: 'input.askedFor != null && count(nodes.pool.sdrs, "id", input.askedFor) > 0' } },
      { id: "named", type: "compute", name: "The person they asked for", notes: "Rule 1: the lead goes to that person.", config: { value: { item: '=first(where(nodes.pool.sdrs, "id", input.askedFor))' } } },
      {
        id: "available",
        type: "select",
        name: "An available SDR, balanced",
        notes: "Rule 2: at random among the available SDRs with the fewest AI handoffs today. Paused SDRs and anyone on approved leave or a day off are skipped.",
        config: {
          items: "=nodes.pool.sdrs",
          filter: "=item.available == true && item.paused != true && item.onLeave != true",
          strategy: "leastUsed",
          counterKey: "sdr-handoffs:{{localDate(now(), settings.tz)}}:{{item.id}}",
          increment: true,
        },
      },
      { id: "sameDay", type: "if", name: "Is it a demo for today?", notes: "Rule 4: a demo booked for the same day needs someone who is here now.", config: { condition: 'input.reason == "demo_booked" && localDate(input.demo.at, settings.tz) == localDate(now(), settings.tz)' } },
      {
        id: "next",
        type: "select",
        name: "Whoever starts work soonest",
        notes: "Rule 3: the pool SDR whose next workday starts soonest; several starting together are balanced the same way.",
        config: {
          items: "=nodes.pool.sdrs",
          filter: '=item.paused != true && item.nextShiftAt != null && toMs(item.nextShiftAt) == toMs(earliest(pluck(whereNot(nodes.pool.sdrs, "paused", true), "nextShiftAt")))',
          strategy: "leastUsed",
          counterKey: "sdr-handoffs:{{localDate(now(), settings.tz)}}:{{item.id}}",
          increment: true,
        },
      },
      crm("nobody", "Tell the SDR manager", "Nobody can take the lead: no available SDR for a same-day demo, or an empty pool.", "notify_user", { userId: "=settings.managerId", title: "AI agent: no SDR available for {{input.lead.name}}", body: "Reason: {{input.reason}}. The lead is still with the AI agent and needs an owner." }, true),
      { id: "unassigned", type: "end", name: "Nobody assigned", notes: "The lead keeps its owner; the manager decides.", config: { status: "completed", output: '={ assigned: false, reason: "no_sdr_available" }' } },
      {
        id: "chosen",
        type: "compute",
        name: "The chosen SDR",
        notes: "Whoever one of the three rules picked, and which rule it was, for the note.",
        config: {
          value: {
            sdr: "=coalesce(nodes.named.item, nodes.available.item, nodes.next.item)",
            how: '=nodes.named.item != null ? "asked for by the lead" : nodes.available.item != null ? "available now" : "next on shift"',
          },
        },
      },
      {
        id: "due",
        type: "compute",
        name: "The follow-up time",
        notes: "The time the lead named; else within the next hour for an available SDR, where high intent's multiplier lifts the lead to the top of their list; else the start of the SDR's next workday, so it does not sit overdue overnight.",
        config: { value: { followUpAt: "=input.followUpAt != null ? input.followUpAt : last.sdr.available == true ? addMinutes(now(), settings.followUpWithinMinutes) : last.sdr.nextShiftAt" } },
      },
      { id: "demo", type: "if", name: "Was a demo booked?", notes: "A booked demo needs its opportunity before the lead changes hands.", config: { condition: 'input.reason == "demo_booked"' } },
      crm(
        "opportunity",
        "Create the opportunity",
        "At Demo Booked, in the name of the chosen SDR, with the closer assigned. The label Created by AI agent is the only thing that triggers reduced credit, and is set only here and when the agent books for a human's lead.",
        "create_opportunity",
        { leadId: "=input.lead.id", sdrId: "=nodes.chosen.sdr.id", closerId: "=input.demo.closerId", demoAt: "=input.demo.at", stage: "Demo Booked", label: "Created by AI agent", outline: "=input.demo.outline" },
        true,
      ),
      crm("assign", "Give the SDR the lead", "The lead's owner becomes that SDR, with the status the reason calls for and the follow-up time.", "update_lead", { id: "=input.lead.id", ownerId: "=nodes.chosen.sdr.id", status: "=settings.statuses[input.reason].status", subStatus: "=settings.statuses[input.reason].subStatus", followUpAt: "=nodes.due.followUpAt" }, true),
      crm(
        "note",
        "Write the handoff note",
        "One activity with everything the SDR needs: why, what the lead said, the call summary, pain points and company details, what the lead wants from a human, the follow-up time, the language of the call, and who it went to.",
        "log_activity",
        {
          leadId: "=input.lead.id",
          type: "handoff",
          language: "=input.language",
          note: {
            reason: "=input.reason",
            said: "=input.said",
            summary: "=input.summary",
            painPoints: "=input.painPoints",
            company: "=input.company",
            wants: "=input.wants",
            preferredTimes: "=input.preferredTimes",
            followUpAt: "=nodes.due.followUpAt",
            assignedTo: "=nodes.chosen.sdr.name",
            picked: "=nodes.chosen.how",
            previousOwner: "=input.previousOwner",
          },
        },
        true,
      ),
      crm("tell", "Notify the SDR", "The SDR is notified of every handoff; for a demo, that an opportunity was created in their name.", "notify_user", { userId: "=nodes.chosen.sdr.id", title: "AI agent handed you {{input.lead.name}}", body: "{{input.reason}}: follow up by {{nodes.due.followUpAt}}." }, true),
      { id: "done", type: "end", name: "Handed over", notes: "Answers who took the lead and when they follow up.", config: { status: "completed", output: "={ assigned: true, sdr: nodes.chosen.sdr, followUpAt: nodes.due.followUpAt, how: nodes.chosen.how }" } },
    ],
    edges: [
      link("pool", "asked"),
      link("asked", "named", "true"),
      link("asked", "available", "false"),
      link("named", "chosen"),
      link("available", "chosen", "out"),
      link("available", "sameDay", "none", "nobody is available"),
      link("sameDay", "nobody", "true"),
      link("sameDay", "next", "false"),
      link("next", "chosen", "out"),
      link("next", "nobody", "none", "the pool is empty"),
      link("nobody", "unassigned"),
      link("chosen", "due"),
      link("due", "demo"),
      link("demo", "opportunity", "true"),
      link("demo", "assign", "false"),
      link("opportunity", "assign"),
      link("assign", "note"),
      link("note", "tell"),
      link("tell", "done"),
    ],
  },
};

// ─── 9. Demo booking ─────────────────────────────────────────────────────────

const SLOTS = {
  slots: [
    { at: "2026-12-02T14:00:00+02:00", closers: [{ id: "closer-omar", name: "Omar Lotfy" }] },
    { at: "2026-12-02T16:00:00+02:00", closers: [] },
    { at: "2026-12-03T11:00:00+02:00", closers: [{ id: "closer-omar", name: "Omar Lotfy" }, { id: "closer-dina", name: "Dina Raouf" }] },
    { at: "2026-12-03T14:00:00+02:00", closers: [{ id: "closer-dina", name: "Dina Raouf" }] },
  ],
};

const DEMO_BOOKING: SignalTemplate = {
  slug: "sdr-demo-booking",
  name: "AI SDR: demo booking",
  category: "sales",
  description: "During a call: offer closers' free slots in the lead's local time, and hold the one the lead picks after checking it is still free.",
  details: [
    "The agent books demos straight into closers' free calendar slots. Both steps happen *during* the call, so each is a synchronous event the voice agent raises and waits on:",
    "",
    "- **`demo.slots_requested`** `{ leadId, tz }` answers `{ slots: [{ at, local }] }`: the next free slots, each said in the lead's local time (\"Wednesday 2 December, 14:00\").",
    "- **`demo.slot_chosen`** `{ leadId, tz, at }` checks right before confirming that the slot is still free, since a human SDR may be booking at the same moment. With several closers free it picks one at random but balanced, the same way SDRs are picked, holds the slot and answers `{ confirmed: true, closer }`. If the slot has just been taken it answers `{ confirmed: false, next }` with the next free one, so the agent can offer it on the same call.",
    "",
    "If no slot suits the lead, the agent offers the nearest alternatives; if none work, the call ends with the outcome *no slot suits* and the lead goes to a human SDR as Follow Up, high intent, with its preferred times in the note.",
    "",
    "The booking is shown to the closer in the closer's own time by the calendar. The opportunity itself is created at handoff, once the SDR is known.",
  ].join("\n"),
  setup: ["A CRM MCP server with list_closer_slots and book_slot", "The voice agent raises demo.slots_requested and demo.slot_chosen through POST /api/signals/events"],
  settings: { crmServer: "crm", tz: CAIRO, offerCount: 3, lookaheadDays: 7 },
  scenarios: withExpect("sdr-demo-booking", [
    {
      name: "Offer free slots in the lead's time",
      description: "A lead in Riyadh asks for a demo. The next three slots with a free closer are answered, each said in Riyadh time; the slot nobody is free for is left out.",
      setup: { startAt: at("12:05"), startEvent: { name: "demo.slots_requested", payload: { leadId: LEAD.id, tz: "Asia/Riyadh" } } },
      overrides: { slots: { results: [SLOTS] } },
    },
    {
      name: "The chosen slot is still free",
      description: "Two closers are free at the time the lead picked. One is chosen, balanced by today's bookings, the slot is held and the answer confirms it with the closer.",
      setup: { startAt: at("12:07"), startEvent: { name: "demo.slot_chosen", payload: { leadId: LEAD.id, tz: CAIRO, at: "2026-12-03T11:00:00+02:00" } } },
      overrides: { fresh: { results: [{ closers: SLOTS.slots[2].closers }] }, book: { results: [{ ok: true }] } },
    },
    {
      name: "A human SDR took the slot a moment ago",
      description: "The slot looked free, but holding it fails because someone booked it at the same moment. The answer offers the next free slot instead, on the same call.",
      setup: { startAt: at("12:07"), startEvent: { name: "demo.slot_chosen", payload: { leadId: LEAD.id, tz: CAIRO, at: "2026-12-02T14:00:00+02:00" } } },
      overrides: { fresh: { results: [{ closers: SLOTS.slots[0].closers }] }, book: { results: [{ ok: false, reason: "taken" }] }, another: { results: [{ slots: SLOTS.slots.slice(2) }] } },
    },
  ]),
  definition: {
    schemaVersion: D,
    settingsSchema: {
      type: "object",
      properties: {
        crmServer: CRM_SETTING,
        tz: { type: "string", title: "Team time zone", description: "The day the per-closer booking count belongs to." },
        offerCount: { type: "number", title: "Slots to offer", description: "How many free slots one answer holds." },
        lookaheadDays: { type: "number", title: "Look ahead (days)", description: "How far ahead free slots are read." },
      },
    },
    triggers: [
      { id: "slots", type: "event", event: "demo.slots_requested", sync: true, subject: { type: "lead", id: "=event.leadId" }, input: "={ leadId: event.leadId, tz: event.tz, from: event.from }", onExisting: "parallel", entry: "slots", notes: "The lead wants a demo: the voice agent asks which slots it can offer and waits for the answer." },
      { id: "chosen", type: "event", event: "demo.slot_chosen", sync: true, subject: { type: "lead", id: "=event.leadId" }, input: "={ leadId: event.leadId, tz: event.tz, at: event.at }", onExisting: "parallel", entry: "fresh", notes: "The lead picked a slot: the voice agent asks for it to be held and waits for the answer." },
    ],
    nodes: [
      crm("slots", "Read the closers' free slots", "Every slot in the coming days with the closers who are free for it.", "list_closer_slots", { from: "=coalesce(input.from, now())", days: "=settings.lookaheadDays" }),
      {
        id: "local",
        type: "script",
        name: "Say them in the lead's time",
        notes: "Keeps the next few slots somebody is free for, and words each in the lead's local time, because a phone code does not always match where the lead is.",
        config: {
          source: [
            "const tz = input.tz || settings.tz;",
            'const say = (iso) => new Intl.DateTimeFormat("en-GB", { timeZone: tz, weekday: "long", day: "numeric", month: "long", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(iso));',
            "const free = (last.slots || []).filter((s) => (s.closers || []).length > 0).slice(0, settings.offerCount);",
            "return { tz, slots: free.map((s) => ({ at: s.at, local: say(s.at) })) };",
          ].join("\n"),
        },
      },
      { id: "offer", type: "respond", name: "Answer the slots", notes: "The voice agent offers these on the call. With none it offers the nearest alternatives, and if none work the lead goes to a human SDR.", config: { value: "=last" } },
      { id: "offered", type: "end", name: "Offered", notes: "The answer is with the call.", config: { status: "completed" } },
      crm("fresh", "Check the slot again", "Right before confirming: is anyone still free at that time? A human SDR may be booking at the same moment.", "list_closer_slots", { at: "=input.at" }),
      {
        id: "closer",
        type: "select",
        name: "Pick a closer, balanced",
        notes: "With several closers free at that time, one at random among those with the fewest AI-booked demos today.",
        config: { items: "=last.closers", strategy: "leastUsed", counterKey: "sdr-demos:{{localDate(now(), settings.tz)}}:{{item.id}}" },
      },
      crm("book", "Hold the slot", "Books the slot in the closer's calendar, which shows it in the closer's own time. The calendar refuses a slot taken in the meantime.", "book_slot", { closerId: "=last.item.id", at: "=input.at", leadId: "=input.leadId" }, true),
      { id: "held", type: "if", name: "Did we get it?", notes: "The calendar has the last word on whether the slot was still free.", config: { condition: "last.ok == true" } },
      { id: "count", type: "counter", name: "Count the booking", notes: "Today's count for that closer, which balances the next pick.", config: { key: "sdr-demos:{{localDate(now(), settings.tz)}}:{{nodes.closer.item.id}}", op: "inc" } },
      { id: "confirm", type: "respond", name: "Confirm on the call", notes: "The agent confirms the time in the lead's terms and says a colleague will be in touch with the meeting details.", config: { value: "={ confirmed: true, at: input.at, closer: nodes.closer.item }" } },
      { id: "confirmed", type: "end", name: "Booked", notes: "The call ends with the outcome demo booked, carrying the time and the closer; the opportunity is created at handoff.", config: { status: "completed", output: "={ confirmed: true, at: input.at, closer: nodes.closer.item }" } },
      crm("another", "Find the next free slot", "The chosen slot is gone: read what is free from that time on.", "list_closer_slots", { from: "=input.at", days: "=settings.lookaheadDays" }),
      { id: "taken", type: "respond", name: "Offer the next one", notes: "The agent offers the next free slot on the same call.", config: { value: '={ confirmed: false, reason: "taken", next: first(last.slots) }' } },
      { id: "retry", type: "end", name: "Not booked", notes: "The voice agent asks again with the slot the lead accepts.", config: { status: "completed", output: "={ confirmed: false }" } },
    ],
    edges: [
      link("slots", "local"),
      link("local", "offer"),
      link("offer", "offered"),
      link("fresh", "closer"),
      link("closer", "book", "out"),
      link("closer", "another", "none", "nobody is free any more"),
      link("book", "held"),
      link("held", "count", "true"),
      link("held", "another", "false", "taken a moment ago"),
      link("count", "confirm"),
      link("confirm", "confirmed"),
      link("another", "taken"),
      link("taken", "retry"),
    ],
  },
};

// ─── 10. Inbound call ────────────────────────────────────────────────────────

const INBOUND_START = { name: "call.inbound", payload: { callId: "C-7781", from: LEAD.phone, at: at("15:00") } };
const OWNER = { id: "sdr-nour", name: "Nour Hassan", available: true };

const INBOUND: SignalTemplate = {
  slug: "sdr-inbound-call",
  name: "AI SDR: inbound call",
  category: "sales",
  description: "Someone calls the AI agent's number: look the number up, answer according to who is calling, and act on how the call ended.",
  details: [
    "When someone calls the agent's number it looks the number up in the CRM, reads the lead's history and notes, and answers according to who is calling. The first answer is synchronous: the telephony side raises `call.inbound` and gets back how to take the call. The run then waits for `call.ended` (keyed by the call id) and acts on what happened.",
    "",
    "| Caller | What the agent does |",
    "| --- | --- |",
    "| A lead assigned to the AI agent | Continues the normal flow: the conversation goes to that lead's own run (`lead.inbound_call`) |",
    "| A lead that belongs to a human SDR | Asks whether they want help now or a callback from their SDR |",
    "| Unknown number, asking about the system | Runs the normal flow and creates the lead, source *Inbound call to AI agent*, assigned to the AI agent |",
    "| Unknown number, any other reason | Gives the number of an available pool SDR, or the working hours in the caller's local time, logs a short activity and creates no lead |",
    "",
    "**A human SDR's lead**: for a *callback* the lead stays with its owner, who is notified with what the caller wanted; it becomes Follow Up, high intent, due within the hour. If the owner is not available it goes to an available pool SDR and the note says it was reassigned and why. For *help now* the owner is told of the call and its outcome; a demo booked on this call gets an opportunity labelled Created by AI agent, in the owner's name.",
    "",
    "A second trigger, `call.returned`, takes a call the agent made back after missing one, and joins the same handling after the call.",
  ].join("\n"),
  setup: ["A CRM MCP server with find_by_phone, list_pool_sdrs, create_lead, update_lead, log_activity, create_opportunity and notify_user", "The telephony side raises call.inbound (answered synchronously) and call.ended keyed by the call id"],
  requires: ["sdr-handoff", "sdr-lead-outreach"],
  settings: { crmServer: "crm", aiAgentId: "ai-sdr", followUpWithinMinutes: 60 },
  scenarios: withExpect("sdr-inbound-call", [
    {
      name: "The agent's own lead calls back",
      description: "The number belongs to a lead assigned to the AI agent. The call is taken with its history, and the conversation is passed to that lead's run, which resets its retry counts and acts on the outcome.",
      setup: { startAt: at("15:00"), startEvent: INBOUND_START },
      overrides: {
        who: { results: [{ kind: "ai_lead", lead: FOLLOW_UP_LEAD }] },
        pool: { results: [POOL] },
        ended: { results: [{ result: "answered", outcome: "demo_booked", demo: DEMO, ...TALK }] },
      },
    },
    {
      name: "A human SDR's lead wants a callback, the owner is in",
      description: "The lead stays with Nour, who is notified with what the caller wanted. It becomes Follow Up, high intent, due within the hour.",
      setup: { startAt: at("15:00"), startEvent: INBOUND_START },
      overrides: {
        who: { results: [{ kind: "sdr_lead", lead: { ...LEAD, ownerId: OWNER.id }, owner: OWNER }] },
        pool: { results: [POOL] },
        ended: { results: [{ result: "answered", choice: "callback", wanted: "An updated quote for 200 users", summary: "Asked for Nour to call back about the quote.", language: "ar-EG" }] },
      },
    },
    {
      name: "A human SDR's lead wants a callback, the owner is off",
      description: "The owner has left for the day, so the lead goes to an available pool SDR, and the handoff note says it was reassigned and why.",
      setup: { startAt: at("15:00"), startEvent: INBOUND_START },
      overrides: {
        who: { results: [{ kind: "sdr_lead", lead: { ...LEAD, ownerId: "sdr-salma" }, owner: { id: "sdr-salma", name: "Salma Fathy", available: false } }] },
        pool: { results: [POOL] },
        ended: { results: [{ result: "answered", choice: "callback", wanted: "To move the demo to next week", summary: "Wants the demo moved.", language: "ar-EG" }] },
        "sdr-handoff/pool": { results: [POOL] },
      },
    },
    {
      name: "A human SDR's lead takes help now and books a demo",
      description: "The agent works the call with the full history and books a demo on it. The lead stays with its owner; the opportunity is created in the owner's name with the label Created by AI agent, and the owner is told.",
      setup: { startAt: at("15:00"), startEvent: INBOUND_START },
      overrides: {
        who: { results: [{ kind: "sdr_lead", lead: { ...LEAD, ownerId: OWNER.id }, owner: OWNER }] },
        pool: { results: [POOL] },
        ended: { results: [{ result: "answered", choice: "help", outcome: "demo_booked", demo: DEMO, ...TALK }] },
      },
    },
    {
      name: "An unknown caller asks about the system",
      description: "No lead has this number. The agent runs the normal conversation; afterwards the lead is created with source Inbound call to AI agent, assigned to the AI agent, and its own run starts with this conversation.",
      setup: { startAt: at("15:00"), startEvent: { ...INBOUND_START, payload: { ...INBOUND_START.payload, from: "+201555000111" } } },
      overrides: {
        who: { results: [{ kind: "unknown" }] },
        pool: { results: [POOL] },
        ended: { results: [{ result: "answered", about: "system", outcome: "call_later", followUpAt: at("12:00", "2026-12-02"), followUpExact: true, ...TALK, fields: { contactName: "Amr Zaki", company: "Delta Logistics", users: 90 } }] },
        create: { results: [{ id: "L-2001" }] },
        "sdr-lead-outreach/load": { results: [{ id: "L-2001", name: "Amr Zaki", company: "Delta Logistics", phone: "+201555000111", country: "Egypt", status: "Fresh", score: 50, source: "Inbound call to AI agent" }] },
      },
    },
    {
      name: "An unknown caller with another reason",
      description: "A supplier, a job seeker, an existing client. The agent gave the number of a pool SDR who is available now and ended politely; a short activity is logged with the number and the reason, and no lead is created.",
      setup: { startAt: at("15:00"), startEvent: { ...INBOUND_START, payload: { ...INBOUND_START.payload, from: "+201555000222" } } },
      overrides: {
        who: { results: [{ kind: "unknown" }] },
        pool: { results: [POOL] },
        ended: { results: [{ result: "answered", about: "other", reason: "Existing client asking for support with payroll export" }] },
      },
    },
  ]),
  definition: {
    schemaVersion: D,
    settingsSchema: {
      type: "object",
      properties: {
        crmServer: CRM_SETTING,
        aiAgentId: { type: "string", title: "AI agent's CRM user", description: "Leads created from inbound calls are assigned to it." },
        followUpWithinMinutes: { type: "number", title: "Callback within (minutes)", description: "The follow-up time when a human SDR's lead asks for a callback." },
      },
    },
    triggers: [
      { id: "inbound", type: "event", event: "call.inbound", sync: true, subject: { type: "call", id: "=event.callId" }, input: "={ callId: event.callId, from: event.from, at: event.at }", onExisting: "skip", entry: "who", notes: "The phone rings on the agent's number. The answer says how to take the call; the run then waits for the call to end." },
      { id: "returned", type: "event", event: "call.returned", subject: { type: "call", id: "=event.callId" }, input: "={ callId: event.callId, from: event.from, who: event.who, call: event.call }", onExisting: "skip", entry: "settle", notes: "A missed call the agent called back and reached: the same handling, starting after the call." },
    ],
    nodes: [
      crm("who", "Look the number up", "Whose number is it: a lead assigned to the AI agent, a lead that belongs to a human SDR (with its owner), or nobody the CRM knows.", "find_by_phone", { phone: "=input.from" }),
      crm("pool", "Read the pool", "Who could take this caller if the agent cannot: the pool SDRs, their availability and their work schedules.", "list_pool_sdrs", {}),
      { id: "refer", type: "select", name: "An SDR who is available now", notes: "The number the agent gives a caller it cannot help. With nobody available it states the working hours instead.", config: { items: "=last.sdrs", filter: "=item.available == true && item.paused != true && item.onLeave != true", strategy: "random" } },
      {
        id: "answer",
        type: "respond",
        name: "Say how to take the call",
        notes: "Continue with the agent's own lead; ask a human SDR's lead whether it wants help now or a callback; qualify an unknown caller. With it go the history, the SDR to refer to, and the work schedules with the caller's time zone, so hours are said in the caller's local time.",
        config: {
          value: '={ mode: nodes.who.kind == "ai_lead" ? "continue" : nodes.who.kind == "sdr_lead" ? "help_or_callback" : "qualify", lead: nodes.who.lead, owner: nodes.who.owner, referTo: nodes.refer.item, shifts: pluck(nodes.pool.sdrs, "shift"), callerTz: tzFor(tzOfPhone(input.from)) }',
        },
      },
      { id: "ended", type: "wait.event", name: "Wait for the call to end", notes: "The call is under way. Its report carries the conversation's outcome and what the caller chose.", config: { event: "call.ended", key: "=input.callId", timeoutMinutes: 120 } },
      { id: "lost", type: "end", name: "No report", notes: "Two hours without a report: the call is treated as lost.", config: { status: "completed", output: '={ caller: nodes.who.kind, outcome: "no_report" }' } },
      { id: "settle", type: "compute", name: "Who called and how it went", notes: "The caller and the finished call, whether the agent answered it or called it back.", config: { value: { who: "=coalesce(input.who, nodes.who)", call: "=coalesce(input.call, nodes.ended)" } } },
      {
        id: "caller",
        type: "decision",
        name: "Who called, and what did they need?",
        notes: "Three kinds of caller, three different jobs after the call. A human SDR's lead was asked whether it wanted help now or a callback from its SDR; the first row that fits wins.",
        config: {
          inputs: [
            { id: "who", label: "Caller", value: "=nodes.settle.who.kind" },
            { id: "wants", label: "Asked for", value: "=nodes.settle.call.choice" },
            { id: "ownerFree", label: "Owner available", value: "=nodes.settle.who.owner.available == true" },
            { id: "demo", label: "Demo booked", value: '=nodes.settle.call.outcome == "demo_booked"' },
            { id: "system", label: "Asked about the system", value: '=nodes.settle.call.about == "system"' },
          ],
          rules: [
            { label: "The agent's own lead", when: { who: "ai_lead" }, port: "ai_lead" },
            { label: "A human SDR's lead, a callback, the owner is in", when: { who: "sdr_lead", wants: "callback", ownerFree: true }, port: "callback" },
            { label: "A human SDR's lead, a callback, the owner is off", when: { who: "sdr_lead", wants: "callback", ownerFree: false }, port: "reassign" },
            { label: "A human SDR's lead, help now, a demo booked", when: { who: "sdr_lead", demo: true }, port: "help_demo" },
            { label: "A human SDR's lead, help now", when: { who: "sdr_lead" }, port: "help" },
            { label: "An unknown number asking about the system", when: { system: true }, port: "new_lead" },
            { label: "An unknown number with another reason", port: "other" },
          ],
        },
      },
      { id: "pass", type: "emit", name: "Give the conversation to the lead's run", notes: "The lead's outreach run is waiting for its next call: it takes this conversation instead, which also resets its retry counts.", config: { event: "lead.inbound_call", subject: '={ type: "lead", id: nodes.settle.who.lead.id }', payload: "={ call: nodes.settle.call }" } },
      crm("cbMark", "Mark for a callback", "The lead stays with its owner: Follow Up, high intent, due within the hour.", "update_lead", { id: "=nodes.settle.who.lead.id", status: "Follow Up", subStatus: "High Intent", followUpAt: "=addMinutes(now(), settings.followUpWithinMinutes)" }, true),
      crm("cbTell", "Tell the owner", "A note of what the caller wanted goes to the owner.", "notify_user", { userId: "=nodes.settle.who.owner.id", title: "{{nodes.settle.who.lead.name}} called and wants a callback", body: "{{nodes.settle.call.wanted}}" }, true),
      {
        id: "reassign",
        type: "subflow",
        name: "Hand to an available SDR",
        notes: "The owner is not available, so the callback cannot wait for them: the lead goes to an available pool SDR, and the note says it was reassigned and why.",
        config: {
          signal: "sdr-handoff",
          wait: true,
          input: '={ lead: nodes.settle.who.lead, reason: "owner_unavailable", said: nodes.settle.call.wanted, summary: nodes.settle.call.summary, language: nodes.settle.call.language, previousOwner: nodes.settle.who.owner.name }',
        },
      },
      crm(
        "opp",
        "Create the opportunity",
        "In the owner's name, with the closer assigned and the label Created by AI agent like any other the agent creates: the reduced credit applies whoever owns the lead.",
        "create_opportunity",
        { leadId: "=nodes.settle.who.lead.id", sdrId: "=nodes.settle.who.owner.id", closerId: "=nodes.settle.call.demo.closerId", demoAt: "=nodes.settle.call.demo.at", stage: "Demo Booked", label: "Created by AI agent", outline: "=nodes.settle.call.demo.outline" },
        true,
      ),
      crm("helpTell", "Tell the owner about the call", "The lead stays with its owner, who is notified of the call and its outcome.", "notify_user", { userId: "=nodes.settle.who.owner.id", title: "{{nodes.settle.who.lead.name}} called the AI agent", body: "{{nodes.settle.call.summary}} Outcome: {{nodes.settle.call.outcome}}." }, true),
      crm(
        "create",
        "Create the lead",
        "Source Inbound call to AI agent, assigned to the AI agent, with what the caller said about the company.",
        "create_lead",
        { phone: "=input.from", source: "Inbound call to AI agent", ownerId: "=settings.aiAgentId", name: "=nodes.settle.call.fields.contactName", company: "=nodes.settle.call.fields.company", fields: "=nodes.settle.call.fields" },
        true,
      ),
      {
        id: "work",
        type: "subflow",
        name: "Start working the lead",
        notes: "The new lead's own run starts with the conversation it just had, so the outcome is handled first and no fresh call goes out on top of it.",
        config: { signal: "sdr-lead-outreach", wait: false, onParentEnd: "detach", subject: '={ type: "lead", id: nodes.create.id }', input: "={ leadId: nodes.create.id, call: nodes.settle.call }" },
      },
      crm("other", "Log the call", "A short activity with the caller's number and reason. No lead is created; there is no separate support line, so SDRs connect existing clients to the right person.", "log_activity", { type: "inbound_other", phone: "=input.from", reason: "=nodes.settle.call.reason", referredTo: "=nodes.refer.item.name" }, true),
      { id: "done", type: "end", name: "Handled", notes: "The call is dealt with.", config: { status: "completed", output: "={ caller: nodes.settle.who.kind, outcome: coalesce(nodes.settle.call.outcome, nodes.settle.call.choice, nodes.settle.call.about) }" } },
    ],
    edges: [
      link("who", "pool"),
      link("pool", "refer"),
      link("refer", "answer", "out"),
      link("refer", "answer", "none", "nobody: state the hours"),
      link("answer", "ended"),
      link("ended", "settle", "out"),
      link("ended", "lost", "timeout"),
      link("settle", "caller"),
      link("caller", "pass", "ai_lead"),
      link("caller", "cbMark", "callback"),
      link("caller", "reassign", "reassign"),
      link("caller", "opp", "help_demo"),
      link("caller", "helpTell", "help"),
      link("caller", "create", "new_lead"),
      link("caller", "other", "other"),
      link("pass", "done"),
      link("cbMark", "cbTell"),
      link("cbTell", "done"),
      link("reassign", "done"),
      link("opp", "helpTell"),
      link("helpTell", "done"),
      link("create", "work"),
      link("work", "done"),
      link("other", "done"),
    ],
  },
};

// ─── 11. Missed call ─────────────────────────────────────────────────────────

const MISSED_START = { name: "call.missed", payload: { callId: "C-7790", from: LEAD.phone, at: at("15:02") } };

const MISSED: SignalTemplate = {
  slug: "sdr-missed-call",
  name: "AI SDR: missed call",
  category: "sales",
  description: "A call came in while the agent's one line was busy: call it back next, second in the queue.",
  details: [
    "The gateway logs every call that arrives while the line is busy, with the caller's number, and raises `call.missed`. The agent calls every one of them back.",
    "",
    "Missed calls are **second in the call queue**, after due high-intent follow-ups, most recent first.",
    "",
    "- **The agent's own lead**: that lead's outreach run is told (`lead.missed_call`) and makes the call itself, so the conversation lands where its history is.",
    "- **Anyone else**: the number is called back at once, outside calling hours if need be (they called us). When the caller picks up, the conversation is handled exactly like an inbound call (`call.returned`); when they do not, a short activity records it.",
  ].join("\n"),
  setup: ["A CRM MCP server with find_by_phone and log_activity", "The gateway raises call.missed for every call that arrives while the line is busy"],
  requires: ["sdr-call-attempt", "sdr-inbound-call"],
  settings: { crmServer: "crm" },
  scenarios: withExpect("sdr-missed-call", [
    {
      name: "The agent's own lead rang",
      description: "The lead's own run is told and calls back next; this run does not place a call.",
      setup: { startAt: at("15:02"), startEvent: MISSED_START },
      overrides: { who: { results: [{ kind: "ai_lead", lead: FOLLOW_UP_LEAD }] } },
    },
    {
      name: "A human SDR's lead rang and picks up the callback",
      description: "The number is called back second in the queue. The caller answers, and the conversation is passed on to be handled like an inbound call.",
      setup: { startAt: at("15:02"), startEvent: MISSED_START },
      overrides: {
        who: { results: [{ kind: "sdr_lead", lead: { ...LEAD, ownerId: OWNER.id }, owner: OWNER }] },
        "sdr-call-attempt/dial": { results: [{ result: "answered", callId: "C-7791", choice: "callback", wanted: "A copy of the proposal", summary: "Wants the proposal again." }] },
      },
    },
    {
      name: "Nobody picks up the callback",
      description: "An unknown number rang once. The callback rings out; a short activity records the missed call and nothing else happens.",
      setup: { startAt: at("15:02"), startEvent: { ...MISSED_START, payload: { ...MISSED_START.payload, from: "+201555000333" } } },
      overrides: { who: { results: [{ kind: "unknown" }] }, "sdr-call-attempt/dial": { results: [{ result: "no_answer" }] } },
    },
  ]),
  definition: {
    schemaVersion: D,
    settingsSchema: { type: "object", properties: { crmServer: CRM_SETTING } },
    triggers: [
      { id: "missed", type: "event", event: "call.missed", subject: { type: "phone", id: "=event.from" }, input: "={ callId: event.callId, from: event.from, at: event.at }", onExisting: "skip", entry: "who", notes: "The gateway's missed-call log: one run per number, so two missed calls from the same caller are one callback." },
    ],
    nodes: [
      crm("who", "Look the number up", "A lead assigned to the AI agent, a human SDR's lead, or an unknown number.", "find_by_phone", { phone: "=input.from" }),
      { id: "own", type: "if", name: "Is it the agent's own lead?", notes: "That lead already has a run with its history and its retry counts.", config: { condition: 'last.kind == "ai_lead"' } },
      { id: "nudge", type: "emit", name: "Tell the lead's run to call back", notes: "The outreach run makes the call itself, second in the queue.", config: { event: "lead.missed_call", subject: '={ type: "lead", id: nodes.who.lead.id }', payload: "={ at: input.at }" } },
      { id: "nudged", type: "end", name: "Left to the lead's run", notes: "Nothing more to do here.", config: { status: "completed", output: '={ handled: "by the lead\'s run" }' } },
      {
        id: "back",
        type: "subflow",
        name: "Call back",
        notes: "Second in the queue after due high-intent follow-ups, most recent missed call first, and at any hour: they called us.",
        config: {
          signal: "sdr-call-attempt",
          wait: true,
          input: '={ lead: { id: nodes.who.lead.id, name: nodes.who.lead.name, phone: input.from, score: 0 }, tz: tzFor(tzOfPhone(input.from)), tier: 2, dueAt: input.at, window: null, reason: "missed_call" }',
        },
      },
      { id: "reached", type: "if", name: "Did they pick up?", notes: "One callback per missed call.", config: { condition: 'last.result == "answered"' } },
      { id: "process", type: "emit", name: "Handle it like an inbound call", notes: "Who called and how the conversation went, handed to the inbound-call signal, which does the rest.", config: { event: "call.returned", payload: "={ callId: coalesce(nodes.back.callId, input.callId), from: input.from, who: nodes.who, call: nodes.back }" } },
      { id: "returned", type: "end", name: "Called back", notes: "The conversation is being handled.", config: { status: "completed", output: '={ handled: "called back" }' } },
      crm("gaveUp", "Log the missed call", "The callback was not answered: a short activity with the number, so a person can see it.", "log_activity", { leadId: "=nodes.who.lead.id", type: "missed_call_unreturned", phone: "=input.from", result: "=nodes.back.result" }, true),
      { id: "unreturned", type: "end", name: "Not reached", notes: "Nothing more is tried.", config: { status: "completed", output: '={ handled: "not reached" }' } },
    ],
    edges: [
      link("who", "own"),
      link("own", "nudge", "true"),
      link("own", "back", "false"),
      link("nudge", "nudged"),
      link("back", "reached"),
      link("reached", "process", "true"),
      link("reached", "gaveUp", "false"),
      link("process", "returned"),
      link("gaveUp", "unreturned"),
    ],
  },
};

export const SDR_TEMPLATES: SignalTemplate[] = [OUTREACH, CALL_ATTEMPT, NO_ANSWER, BUSY_RETRY, CONVERSATION, LINE_DROP, WRONG_CONTACT, HANDOFF, DEMO_BOOKING, INBOUND, MISSED];
