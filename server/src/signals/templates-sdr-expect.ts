import type { Scenario, ScenarioExpect } from "./scenarios.js";

/**
 * What each AI SDR scenario must come to (scenarios.ts `ScenarioExpect`): the
 * business flow's own examples (the cadence tables, the queue's hours, who a
 * lead goes to). They are kept here, beside the templates and keyed by
 * "<template slug>: <scenario name>", rather than inside the scenarios, so the
 * scenario data stays what it was and this file reads as the document's list of
 * examples. `withExpect` merges them in; `test/signals/template-scenarios.test.ts`
 * runs every one through `checkScenario` and requires each scenario to have one.
 *
 * Times are "MM-DD HH:mm" in Cairo unless a row names another zone.
 */

const AVAILABLE = ["sdr-nour", "sdr-karim"];
const anAvailableSdr = { $in: AVAILABLE };
const local = (t: string) => ({ $local: t });

/** The run completed and its result says this (and anything more the row adds). */
const ends = (result: Record<string, unknown>, more: Omit<ScenarioExpect, "status" | "result"> = {}): ScenarioExpect => ({ status: "completed", result, ...more });
const dialled = (...at: string[]) => ({ tool: "place_call", at });
const dialledIn = (tz: string, ...at: string[]) => ({ tool: "place_call", tz, at });
const count = (tool: string, n: number) => ({ tool, count: n });
/** The nth call of a tool (negative: from the end) has arguments matching. */
const call = (tool: string, nth: number, args: unknown) => ({ tool, nth, args });
const lastUpdate = (args: unknown) => call("update_lead", -1, args);

export const SDR_EXPECT: Record<string, ScenarioExpect> = {
  // ─── Lead outreach ─────────────────────────────────────────────────────────
  "sdr-lead-outreach: Answers the first call and books a demo": ends(
    { reason: "handed_off" },
    {
      tools: [
        dialled("12-01 12:00"),
        call("create_opportunity", 0, { label: "Created by AI agent", closerId: "closer-omar", sdrId: anAvailableSdr }),
        // The lead's owner is the SDR the opportunity is in the name of.
        lastUpdate({ status: "Demo Booked", ownerId: { $same: "tools.create_opportunity.0.args.sdrId" } }),
      ],
    },
  ),
  "sdr-lead-outreach: Assigned at night to a lead in Riyadh": ends(
    { reason: "not_interested" },
    // 11:00 in the lead's zone, not the team's.
    { tools: [dialledIn("Asia/Riyadh", "12-02 11:00"), lastUpdate({ tags: ["Closed by AI agent"], status: "Not Interested" })] },
  ),
  "sdr-lead-outreach: Always busy: Not Connecting": ends(
    { reason: "not_connecting" },
    {
      tools: [
        // Five a day: the turn, +5, +10, +20, about 3 hours later; each day starts one slot later. 16:35 + 3h is past 19:00, so the fifteenth moves to the next day.
        dialled(
          "12-01 11:10", "12-01 11:15", "12-01 11:25", "12-01 11:45", "12-01 14:45",
          "12-02 13:00", "12-02 13:05", "12-02 13:15", "12-02 13:35", "12-02 16:35",
          "12-03 16:00", "12-03 16:05", "12-03 16:15", "12-03 16:35",
          "12-04 11:00",
        ),
        // Busy results never change the status until the last one.
        { tool: "update_lead", where: { status: "*" }, calls: [{ status: "Not Connecting" }, { status: "Not Connecting" }] },
        lastUpdate({ ownerId: anAvailableSdr }),
      ],
    },
  ),
  "sdr-lead-outreach: Never picks up: Unreachable 1 to 6": ends(
    { reason: "unreachable_exhausted" },
    {
      tools: [
        // Late morning, then early afternoon, then late afternoon, then late morning again.
        dialled("12-01 11:30", "12-02 13:00", "12-03 16:00", "12-05 11:00", "12-07 13:00", "12-10 16:00", "12-13 11:00"),
        { tool: "update_lead", calls: [1, 2, 3, 4, 5, 6].map((n) => ({ status: `Unreachable ${n}` })) },
      ],
    },
  ),
  // The day numbers and the slot rotation of the attempts are rules, not examples: test/signals/template-scenarios.test.ts checks them beside this.
  "sdr-lead-outreach: Asks for a call tomorrow, then goes quiet: Ghosted": ends(
    { reason: "ghosted" },
    // The first call, then ten follow-up attempts, every one ringing out.
    { tools: [count("place_call", 11), lastUpdate({ status: "Ghosted", followUpAttempts: 10 })] },
  ),
  "sdr-lead-outreach: Busy, then rings out, then answers": ends(
    { reason: "not_interested" },
    {
      tools: [
        count("place_call", 3),
        // A busy result sets the next attempt time and nothing else.
        call("update_lead", 0, { $keys: ["id", "nextAttemptAt"] }),
        call("update_lead", 1, { status: "Unreachable 1" }),
        call("update_lead", 3, { status: "Not Interested" }),
      ],
    },
  ),
  // The agent does not call again once the lead has called in.
  "sdr-lead-outreach: The lead calls back while the agent waits": ends({ reason: "handed_off" }, { ended: "12-01 12:30", tools: [dialled("12-01 11:30"), lastUpdate({ status: "Demo Booked" })] }),
  "sdr-lead-outreach: A human takes the lead over": { status: "cancelled", ended: "12-01 16:00", tools: [dialled("12-01 11:30")] },

  // ─── One call ──────────────────────────────────────────────────────────────
  "sdr-call-attempt: Answered inside calling hours": ends({ result: "answered", outcome: "call_later" }, { tools: [dialled("12-01 12:00")] }),
  "sdr-call-attempt: Queued at night: waits for 11:00": ends({ result: "no_answer" }, { tools: [dialled("12-02 11:00")] }),
  "sdr-call-attempt: A follow-up at the time the lead chose, after hours": ends({ result: "answered" }, { tools: [dialled("12-01 20:30")] }),
  // One call and one callback.
  "sdr-call-attempt: The line drops and the callback is answered": ends({ result: "answered", outcome: "demo_booked", calledBack: true }, { tools: [count("place_call", 2), call("place_call", 1, { callback: true })] }),
  // One immediate callback is the cap.
  "sdr-call-attempt: The line drops and the callback rings out": ends({ result: "answered", outcome: "line_drop", stage: "beginning", callback: "no_answer" }, { tools: [count("place_call", 2)] }),
  "sdr-call-attempt: The gateway is down": ends({ result: "no_ring" }, { tools: [call("log_activity", 0, { result: "no_ring" })] }),

  // ─── Rang, no answer ───────────────────────────────────────────────────────
  "sdr-no-answer: A fresh lead rings out: Unreachable 1": ends({ next: "call", tier: 5, anyTime: false, dueAt: local("12-02 13:00") }, { tools: [lastUpdate({ status: "Unreachable 1" })] }),
  // The lead stays Follow Up: no status in the update.
  "sdr-no-answer: A follow-up rings out: again the same day": ends({ next: "call", tier: 3, anyTime: false, dueAt: local("12-01 13:00") }, { tools: [lastUpdate({ status: { $absent: true }, followUpAttempts: 1 })] }),
  "sdr-no-answer: A late follow-up rings out: still the same day": ends({ next: "call", tier: 1, anyTime: true, dueAt: local("12-01 19:05") }),
  "sdr-no-answer: The tenth follow-up attempt: Ghosted": ends({ next: "end", reason: "ghosted" }, { tools: [lastUpdate({ status: "Ghosted" })] }),
  "sdr-no-answer: Unreachable 6 rings out: the ladder ends": ends({ next: "end", reason: "unreachable_exhausted" }, { tools: [count("update_lead", 0)] }),

  // ─── Busy or didn't ring ───────────────────────────────────────────────────
  // No status, no reminder, no score: the next attempt time and nothing else.
  "sdr-busy-retry: First busy of the day: again in 5 minutes": ends({ next: "call", tier: 4, anyTime: false, dueAt: local("12-01 11:15") }, { tools: [lastUpdate({ $keys: ["id", "nextAttemptAt"] })] }),
  "sdr-busy-retry: Busy on a high-intent follow-up: keeps its place": ends({ next: "call", tier: 1 }),
  "sdr-busy-retry: The fifth try of the day: tomorrow, one slot later": ends({ next: "call", tier: 4, dueAt: local("12-02 13:00") }),
  "sdr-busy-retry: The fifteenth in a row, on the third day: Not Connecting": ends(
    { next: "end", reason: "not_connecting" },
    { tools: [call("update_lead", 0, { status: "Not Connecting" }), lastUpdate({ ownerId: anAvailableSdr }), call("log_activity", 0, { note: { summary: { $match: "15 busy or didn't-ring results in a row over 3 days" } } })] },
  ),

  // ─── Conversation outcome ──────────────────────────────────────────────────
  "sdr-conversation: Wants a demo": ends(
    { next: "end", reason: "handed_off" },
    {
      tools: [
        call("update_lead", 0, { fields: { $equals: { contactName: "Mona Adel", users: 180, branches: 3, industry: "Food" } } }),
        call("log_activity", 0, { note: { demoOutline: "Overtime rules across three branches, then payroll export." } }),
        lastUpdate({ status: "Demo Booked" }),
      ],
    },
  ),
  // A vague time goes inside tomorrow's window.
  'sdr-conversation: "Call me tomorrow", no hour': ends({ next: "call", tier: 3, anyTime: false, dueAt: local("12-02 11:00") }, { tools: [lastUpdate({ status: "Follow Up" })] }),
  'sdr-conversation: "Call me at nine tonight"': ends({ next: "call", tier: 1, anyTime: true, dueAt: local("12-01 21:00") }, { tools: [lastUpdate({ subStatus: "High Intent" })] }),
  "sdr-conversation: \"Don't call me again\"": ends(
    { next: "end", reason: "not_interested" },
    { tools: [lastUpdate({ status: "Not Interested", subStatus: "Do not call", tags: ["Closed by AI agent"], note: "Please take me off your list." })] },
  ),
  "sdr-conversation: Insists on talking to a person": ends(
    { next: "end", reason: "handed_off" },
    {
      tools: [
        // No time named: within the next hour.
        lastUpdate({ status: "Follow Up", subStatus: "High Intent", followUpAt: local("12-01 13:10") }),
        call("log_activity", -1, { note: { wants: "Prices for 180 users", said: "I want to talk to someone from your team." } }),
      ],
    },
  ),
  // A dropped call writes no call note.
  "sdr-conversation: The line dropped while it was going well": ends({ next: "call", tier: 3, anyTime: true, reason: "line_drop", dueAt: local("12-01 16:00") }, { tools: [count("log_activity", 0)] }),

  // ─── Line drop ─────────────────────────────────────────────────────────────
  // The status is unchanged: nothing was written.
  "sdr-line-drop: At the beginning, the callback rang out": ends({ next: "no_answer" }, { order: [] }),
  // Follow-up priority.
  "sdr-line-drop: At the beginning, the callback was busy": ends({ next: "busy" }, { state: { tier: 3 } }),
  "sdr-line-drop: Going well at 14:00, the callback rang out": ends({ next: "call", tier: 3, anyTime: true, dueAt: local("12-01 16:00") }, { tools: [lastUpdate({ status: "Follow Up", subStatus: null })] }),
  "sdr-line-drop: Going well at 17:30, the callback rang out": { result: { dueAt: local("12-01 18:15") } },
  "sdr-line-drop: Going well at 18:50, the callback rang out": { result: { dueAt: local("12-01 19:05") } },
  "sdr-line-drop: Going well, the callback was busy": ends({ next: "call", tier: 1, anyTime: true, dueAt: local("12-01 15:06") }, { tools: [lastUpdate({ subStatus: "High Intent" })] }),

  // ─── Wrong contact ─────────────────────────────────────────────────────────
  "sdr-wrong-contact: They give the right person's number": ends(
    { next: "call", tier: 6, anyTime: false, reason: "new_contact" },
    {
      tools: [call("add_contact", 0, { $equals: { leadId: "L-1042", name: "Hany Wahba", phone: "+201119876543", referredBy: "Mona Adel" } })],
      state: { referredBy: "Mona Adel", "lead.phone": "+201119876543", "lead.name": "Hany Wahba" },
    },
  ),
  'sdr-wrong-contact: "Call the office and ask for HR"': ends(
    { next: "end", reason: "handed_off" },
    { tools: [lastUpdate({ status: "Follow Up", subStatus: null }), call("log_activity", 0, { note: { said: "Call the head office and ask for the HR manager." } })] },
  ),
  "sdr-wrong-contact: A plain wrong number": ends({ next: "end", reason: "wrong_number" }, { tools: [lastUpdate({ status: "Not Interested", subStatus: "Misunderstood" })] }),

  // ─── Handoff ───────────────────────────────────────────────────────────────
  "sdr-handoff: Someone is available: the least loaded": ends(
    { assigned: true, how: "available now", followUpAt: local("12-01 13:15") },
    // Never the one on leave; the SDR who got the lead is the one told.
    { tools: [lastUpdate({ ownerId: anAvailableSdr }), call("notify_user", 0, { userId: { $same: "tools.update_lead.-1.args.ownerId" } })] },
  ),
  "sdr-handoff: The lead asked for a named SDR": ends({ assigned: true, how: "asked for by the lead", followUpAt: "2026-12-06T09:00:00+02:00" }, { tools: [lastUpdate({ ownerId: "sdr-salma" })] }),
  // His workday starts an hour before Nour's.
  "sdr-handoff: Everybody has gone home": ends({ assigned: true, how: "next on shift", followUpAt: "2026-12-02T09:00:00+02:00" }, { tools: [lastUpdate({ ownerId: "sdr-karim" })] }),
  "sdr-handoff: A demo booked for today, nobody available": ends({ assigned: false }, { tools: [call("notify_user", 0, { userId: "sdr-manager" }), count("update_lead", 0), count("create_opportunity", 0)] }),
  "sdr-handoff: A booked demo": ends(
    { assigned: true },
    { order: ["list_pool_sdrs", "create_opportunity", "update_lead", "log_activity", "notify_user"], tools: [call("create_opportunity", 0, { stage: "Demo Booked" })] },
  ),

  // ─── Demo booking ──────────────────────────────────────────────────────────
  // An hour ahead of Cairo, and without the slot nobody is free for.
  "sdr-demo-booking: Offer free slots in the lead's time": {
    response: { tz: "Asia/Riyadh", slots: [{ local: "Wednesday 2 December at 15:00" }, { local: "Thursday 3 December at 12:00" }, { local: "Thursday 3 December at 15:00" }] },
  },
  "sdr-demo-booking: The chosen slot is still free": {
    response: { confirmed: true, closer: { id: { $in: ["closer-omar", "closer-dina"] } } },
    tools: [call("book_slot", 0, { closerId: { $same: "response.closer.id" } })],
  },
  "sdr-demo-booking: A human SDR took the slot a moment ago": { response: { confirmed: false, reason: "taken", next: { at: "2026-12-03T11:00:00+02:00" } } },

  // ─── Inbound call ──────────────────────────────────────────────────────────
  // The conversation goes to the lead's own run.
  "sdr-inbound-call: The agent's own lead calls back": ends({ caller: "ai_lead", outcome: "demo_booked" }, { response: { mode: "continue" }, visits: ["pass"], tools: [count("update_lead", 0)] }),
  "sdr-inbound-call: A human SDR's lead wants a callback, the owner is in": ends(
    { caller: "sdr_lead", outcome: "callback" },
    { response: { mode: "help_or_callback" }, tools: [lastUpdate({ status: "Follow Up", subStatus: "High Intent", ownerId: { $absent: true }, followUpAt: local("12-01 16:01") }), call("notify_user", 0, { userId: "sdr-nour" })] },
  ),
  "sdr-inbound-call: A human SDR's lead wants a callback, the owner is off": ends(
    { caller: "sdr_lead" },
    { tools: [lastUpdate({ ownerId: anAvailableSdr }), call("log_activity", 0, { note: { reason: "owner_unavailable", previousOwner: "Salma Fathy" } })] },
  ),
  // The lead stays with its owner.
  "sdr-inbound-call: A human SDR's lead takes help now and books a demo": ends({ caller: "sdr_lead", outcome: "demo_booked" }, { tools: [call("create_opportunity", 0, { sdrId: "sdr-nour", label: "Created by AI agent" }), count("update_lead", 0)] }),
  "sdr-inbound-call: An unknown caller asks about the system": ends(
    { caller: "unknown", outcome: "call_later" },
    {
      response: { mode: "qualify" },
      tools: [
        call("create_lead", 0, { source: "Inbound call to AI agent", ownerId: "ai-sdr", phone: "+201555000111" }),
        // The new lead's own run starts from this conversation: a follow-up, and no fresh call on top of it.
        count("place_call", 0),
        lastUpdate({ id: "L-2001", status: "Follow Up" }),
      ],
    },
  ),
  "sdr-inbound-call: An unknown caller with another reason": ends(
    { caller: "unknown", outcome: "other" },
    { response: { referTo: { id: anAvailableSdr } }, tools: [count("create_lead", 0), call("log_activity", 0, { type: "inbound_other" })] },
  ),

  // ─── Missed call ───────────────────────────────────────────────────────────
  "sdr-missed-call: The agent's own lead rang": ends({ handled: "by the lead's run" }, { tools: [count("place_call", 0)] }),
  "sdr-missed-call: A human SDR's lead rang and picks up the callback": ends({ handled: "called back" }, { visits: ["process"], tools: [dialled("12-01 15:02")] }),
  "sdr-missed-call: Nobody picks up the callback": ends({ handled: "not reached" }, { tools: [call("log_activity", -1, { type: "missed_call_unreturned" })] }),
};

/** A template's scenarios with the expectations written for them here, where there are any. */
export function withExpect(slug: string, scenarios: Scenario[]): Scenario[] {
  return scenarios.map((s) => {
    const expect = SDR_EXPECT[`${slug}: ${s.name}`];
    return expect ? { ...s, setup: { ...(s.setup ?? {}), expect } } : s;
  });
}
