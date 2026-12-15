import { test } from "node:test";
import assert from "node:assert/strict";
import { localParts } from "../../src/signals/calendar.js";
import { scenarioRun, scenarioSetupSchema } from "../../src/signals/scenarios.js";
import { simulate, type SimulationResult } from "../../src/signals/simulate.js";
import { SIGNAL_TEMPLATES, type SignalTemplate } from "../../src/signals/templates.js";
import { readDefinition } from "../../src/signals/types.js";

/*
 * Every scenario a template ships runs on the simulator to the end its
 * description names. The checks are the business flow's own examples (the
 * cadence tables, the queue's hours, who a lead goes to), so a change to a
 * template or to the engine that moves one of them fails here by name.
 */

const CAIRO = "Africa/Cairo";
/** "12-02 13:00" in a zone: how the flow's document writes its times. */
function local(iso: string, tz = CAIRO): string {
  const p = localParts(Date.parse(iso), tz);
  return `${p.dateKey.slice(5)} ${String(Math.floor(p.minutes / 60)).padStart(2, "0")}:${String(p.minutes % 60).padStart(2, "0")}`;
}

async function play(template: SignalTemplate, name: string): Promise<SimulationResult> {
  const scenario = (template.scenarios ?? []).find((s) => s.name === name);
  assert.ok(scenario, `${template.slug} has no scenario "${name}"`);
  return simulate({
    definition: readDefinition(template.definition),
    settings: template.settings ?? {},
    // Every other template stands in for the workspace's signals: a scenario runs its whole tree.
    subflows: SIGNAL_TEMPLATES.filter((t) => t.slug !== template.slug).map((t) => ({ slug: t.slug, definition: readDefinition(t.definition), settings: t.settings ?? {} })),
    ...scenarioRun(scenario),
  });
}

type Check = (res: SimulationResult) => void;

const result = (res: SimulationResult) => (res.instance?.context.result ?? null) as Record<string, unknown> | null;
const response = (res: SimulationResult) => (res.instance?.context as { response?: Record<string, unknown> } | undefined)?.response ?? null;
const calls = (res: SimulationResult, tool: string) => res.toolCalls.filter((c) => c.tool === tool);
const dialled = (res: SimulationResult, tz = CAIRO) => calls(res, "place_call").map((c) => local(c.at, tz));
const updates = (res: SimulationResult) => calls(res, "update_lead").map((c) => c.args);
const lastUpdate = (res: SimulationResult) => updates(res).at(-1) ?? {};
const ends = (expected: Record<string, unknown>): Check => (res) => {
  assert.equal(res.instance?.status, "completed", res.instance?.error ?? "");
  const got = result(res) ?? {};
  for (const [key, value] of Object.entries(expected)) assert.deepEqual(got[key], value, `result.${key}`);
};
const all = (...checks: Check[]): Check => (res) => checks.forEach((check) => check(res));
const AVAILABLE = ["sdr-nour", "sdr-karim"];

const CHECKS: Record<string, Check> = {
  // ─── Lead outreach ─────────────────────────────────────────────────────────
  "sdr-lead-outreach: Answers the first call and books a demo": all(ends({ reason: "handed_off" }), (res) => {
    assert.deepEqual(dialled(res), ["12-01 12:00"]);
    const opportunity = calls(res, "create_opportunity")[0]?.args;
    assert.equal(opportunity?.label, "Created by AI agent");
    assert.equal(opportunity?.closerId, "closer-omar");
    assert.ok(AVAILABLE.includes(String(opportunity?.sdrId)));
    assert.equal(lastUpdate(res).status, "Demo Booked");
    assert.equal(lastUpdate(res).ownerId, opportunity?.sdrId, "the lead's owner is the SDR the opportunity is in the name of");
  }),
  "sdr-lead-outreach: Assigned at night to a lead in Riyadh": all(ends({ reason: "not_interested" }), (res) => {
    assert.deepEqual(dialled(res, "Asia/Riyadh"), ["12-02 11:00"], "11:00 in the lead's zone, not the team's");
    assert.deepEqual(lastUpdate(res).tags, ["Closed by AI agent"]);
    assert.equal(lastUpdate(res).status, "Not Interested");
  }),
  "sdr-lead-outreach: Always busy: Not Connecting": all(ends({ reason: "not_connecting" }), (res) => {
    const times = dialled(res);
    assert.equal(times.length, 15);
    // Five a day: the turn, +5, +10, +20, about 3 hours later; each day starts one slot later.
    assert.deepEqual(times.slice(0, 5), ["12-01 11:10", "12-01 11:15", "12-01 11:25", "12-01 11:45", "12-01 14:45"]);
    assert.deepEqual(times.slice(5, 10), ["12-02 13:00", "12-02 13:05", "12-02 13:15", "12-02 13:35", "12-02 16:35"]);
    assert.deepEqual(times.slice(10, 14), ["12-03 16:00", "12-03 16:05", "12-03 16:15", "12-03 16:35"]);
    // 16:35 + 3h is past 19:00: the fifteenth moves to the next day, so the run stretches to four days.
    assert.equal(times[14], "12-04 11:00");
    assert.ok(new Set(times.map((t) => t.slice(0, 5))).size >= 3);
    // Busy results never change the status until the last one.
    const statuses = updates(res).map((u) => u.status).filter((s) => s !== undefined);
    assert.deepEqual(statuses, ["Not Connecting", "Not Connecting"]);
    assert.ok(AVAILABLE.includes(String(lastUpdate(res).ownerId)));
  }),
  "sdr-lead-outreach: Never picks up: Unreachable 1 to 6": all(ends({ reason: "unreachable_exhausted" }), (res) => {
    // Late morning, then early afternoon, then late afternoon, then late morning again.
    assert.deepEqual(dialled(res), ["12-01 11:30", "12-02 13:00", "12-03 16:00", "12-05 11:00", "12-07 13:00", "12-10 16:00", "12-13 11:00"]);
    assert.deepEqual(updates(res).map((u) => u.status), ["Unreachable 1", "Unreachable 2", "Unreachable 3", "Unreachable 4", "Unreachable 5", "Unreachable 6"]);
  }),
  "sdr-lead-outreach: Asks for a call tomorrow, then goes quiet: Ghosted": all(ends({ reason: "ghosted" }), (res) => {
    const times = dialled(res);
    assert.equal(times[0], "12-01 12:00");
    const attempts = times.slice(1);
    assert.equal(attempts.length, 10, "ten follow-up attempts, every one rang out");
    assert.equal(attempts[0], "12-02 15:00", "attempt 1 is the agreed time");
    // Day 1 is the day of the agreed time: days 1, 1, 2, 2, 3, 4, 6, 8, 11, 14.
    const day = (t: string) => Number(t.slice(3, 5)) - 1;
    assert.deepEqual(attempts.map(day), [1, 1, 2, 2, 3, 4, 6, 8, 11, 14]);
    const slot = (t: string) => (t.slice(6) < "13:00" ? "late morning" : t.slice(6) < "16:00" ? "early afternoon" : "late afternoon");
    for (let i = 1; i < attempts.length; i++) assert.notEqual(slot(attempts[i]), slot(attempts[i - 1]), `attempt ${i + 1} is in a different slot from attempt ${i}`);
    assert.equal(lastUpdate(res).status, "Ghosted");
    assert.equal(lastUpdate(res).followUpAttempts, 10);
  }),
  "sdr-lead-outreach: Busy, then rings out, then answers": all(ends({ reason: "not_interested" }), (res) => {
    assert.equal(dialled(res).length, 3);
    const [held, rang, , closed] = updates(res);
    assert.deepEqual(Object.keys(held), ["id", "nextAttemptAt"], "a busy result sets the next attempt time and nothing else");
    assert.equal(rang.status, "Unreachable 1");
    assert.equal(closed.status, "Not Interested");
  }),
  "sdr-lead-outreach: The lead calls back while the agent waits": all(ends({ reason: "handed_off" }), (res) => {
    assert.deepEqual(dialled(res), ["12-01 11:30"], "the agent does not call again once the lead has called in");
    assert.equal(local(res.endedAt), "12-01 12:30");
    assert.equal(lastUpdate(res).status, "Demo Booked");
  }),
  "sdr-lead-outreach: A human takes the lead over": (res) => {
    assert.equal(res.instance?.status, "cancelled");
    assert.deepEqual(dialled(res), ["12-01 11:30"]);
    assert.equal(local(res.endedAt), "12-01 16:00");
  },

  // ─── One call ──────────────────────────────────────────────────────────────
  "sdr-call-attempt: Answered inside calling hours": all(ends({ result: "answered", outcome: "call_later" }), (res) => assert.deepEqual(dialled(res), ["12-01 12:00"])),
  "sdr-call-attempt: Queued at night: waits for 11:00": all(ends({ result: "no_answer" }), (res) => assert.deepEqual(dialled(res), ["12-02 11:00"])),
  "sdr-call-attempt: A follow-up at the time the lead chose, after hours": all(ends({ result: "answered" }), (res) => assert.deepEqual(dialled(res), ["12-01 20:30"])),
  "sdr-call-attempt: The line drops and the callback is answered": all(ends({ result: "answered", outcome: "demo_booked", calledBack: true }), (res) => {
    assert.equal(dialled(res).length, 2, "one call and one callback");
    assert.equal(calls(res, "place_call")[1].args.callback, true);
  }),
  "sdr-call-attempt: The line drops and the callback rings out": all(ends({ result: "answered", outcome: "line_drop", stage: "beginning", callback: "no_answer" }), (res) => assert.equal(dialled(res).length, 2, "one immediate callback is the cap")),
  "sdr-call-attempt: The gateway is down": all(ends({ result: "no_ring" }), (res) => assert.equal(calls(res, "log_activity")[0]?.args.result, "no_ring")),

  // ─── Rang, no answer ───────────────────────────────────────────────────────
  "sdr-no-answer: A fresh lead rings out: Unreachable 1": all(ends({ next: "call", tier: 5, anyTime: false }), (res) => {
    assert.equal(local(String(result(res)?.dueAt)), "12-02 13:00");
    assert.equal(lastUpdate(res).status, "Unreachable 1");
  }),
  "sdr-no-answer: A follow-up rings out: again the same day": all(ends({ next: "call", tier: 3, anyTime: false }), (res) => {
    assert.equal(local(String(result(res)?.dueAt)), "12-01 13:00");
    assert.equal(lastUpdate(res).status, undefined, "the lead stays Follow Up");
    assert.equal(lastUpdate(res).followUpAttempts, 1);
  }),
  "sdr-no-answer: A late follow-up rings out: still the same day": all(ends({ next: "call", tier: 1, anyTime: true }), (res) => assert.equal(local(String(result(res)?.dueAt)), "12-01 19:05")),
  "sdr-no-answer: The tenth follow-up attempt: Ghosted": all(ends({ next: "end", reason: "ghosted" }), (res) => assert.equal(lastUpdate(res).status, "Ghosted")),
  "sdr-no-answer: Unreachable 6 rings out: the ladder ends": all(ends({ next: "end", reason: "unreachable_exhausted" }), (res) => assert.equal(updates(res).length, 0)),

  // ─── Busy or didn't ring ───────────────────────────────────────────────────
  "sdr-busy-retry: First busy of the day: again in 5 minutes": all(ends({ next: "call", tier: 4, anyTime: false }), (res) => {
    assert.equal(local(String(result(res)?.dueAt)), "12-01 11:15");
    assert.deepEqual(Object.keys(lastUpdate(res)), ["id", "nextAttemptAt"], "no status, no reminder, no score");
  }),
  "sdr-busy-retry: Busy on a high-intent follow-up: keeps its place": ends({ next: "call", tier: 1 }),
  "sdr-busy-retry: The fifth try of the day: tomorrow, one slot later": all(ends({ next: "call", tier: 4 }), (res) => assert.equal(local(String(result(res)?.dueAt)), "12-02 13:00")),
  "sdr-busy-retry: The fifteenth in a row, on the third day: Not Connecting": all(ends({ next: "end", reason: "not_connecting" }), (res) => {
    assert.equal(updates(res)[0].status, "Not Connecting");
    assert.ok(AVAILABLE.includes(String(lastUpdate(res).ownerId)));
    assert.match(String((calls(res, "log_activity")[0]?.args.note as { summary?: string })?.summary), /15 busy or didn't-ring results in a row over 3 days/);
  }),

  // ─── Conversation outcome ──────────────────────────────────────────────────
  "sdr-conversation: Wants a demo": all(ends({ next: "end", reason: "handed_off" }), (res) => {
    assert.deepEqual(updates(res)[0].fields, { contactName: "Mona Adel", users: 180, branches: 3, industry: "Food" });
    assert.equal((calls(res, "log_activity")[0]?.args.note as { demoOutline?: string }).demoOutline, "Overtime rules across three branches, then payroll export.");
    assert.equal(lastUpdate(res).status, "Demo Booked");
  }),
  "sdr-conversation: \"Call me tomorrow\", no hour": all(ends({ next: "call", tier: 3, anyTime: false }), (res) => {
    assert.equal(local(String(result(res)?.dueAt)), "12-02 11:00", "a vague time goes inside tomorrow's window");
    assert.equal(lastUpdate(res).status, "Follow Up");
  }),
  "sdr-conversation: \"Call me at nine tonight\"": all(ends({ next: "call", tier: 1, anyTime: true }), (res) => {
    assert.equal(local(String(result(res)?.dueAt)), "12-01 21:00");
    assert.equal(lastUpdate(res).subStatus, "High Intent");
  }),
  "sdr-conversation: \"Don't call me again\"": all(ends({ next: "end", reason: "not_interested" }), (res) => {
    assert.deepEqual({ status: lastUpdate(res).status, subStatus: lastUpdate(res).subStatus, tags: lastUpdate(res).tags, note: lastUpdate(res).note }, { status: "Not Interested", subStatus: "Do not call", tags: ["Closed by AI agent"], note: "Please take me off your list." });
  }),
  "sdr-conversation: Insists on talking to a person": all(ends({ next: "end", reason: "handed_off" }), (res) => {
    assert.deepEqual({ status: lastUpdate(res).status, subStatus: lastUpdate(res).subStatus }, { status: "Follow Up", subStatus: "High Intent" });
    assert.equal(local(String(lastUpdate(res).followUpAt)), "12-01 13:10", "no time named: within the next hour");
    const note = calls(res, "log_activity").at(-1)?.args.note as Record<string, unknown>;
    assert.equal(note.wants, "Prices for 180 users");
    assert.equal(note.said, "I want to talk to someone from your team.");
  }),
  "sdr-conversation: The line dropped while it was going well": all(ends({ next: "call", tier: 3, anyTime: true, reason: "line_drop" }), (res) => {
    assert.equal(local(String(result(res)?.dueAt)), "12-01 16:00");
    assert.equal(calls(res, "log_activity").length, 0, "a dropped call writes no call note");
  }),

  // ─── Line drop ─────────────────────────────────────────────────────────────
  "sdr-line-drop: At the beginning, the callback rang out": all(ends({ next: "no_answer" }), (res) => assert.equal(res.toolCalls.length, 0, "the status is unchanged")),
  "sdr-line-drop: At the beginning, the callback was busy": all(ends({ next: "busy" }), (res) => assert.equal(res.instance?.state.tier, 3, "follow-up priority")),
  "sdr-line-drop: Going well at 14:00, the callback rang out": all(ends({ next: "call", tier: 3, anyTime: true }), (res) => {
    assert.equal(local(String(result(res)?.dueAt)), "12-01 16:00");
    assert.deepEqual({ status: lastUpdate(res).status, subStatus: lastUpdate(res).subStatus }, { status: "Follow Up", subStatus: null });
  }),
  "sdr-line-drop: Going well at 17:30, the callback rang out": (res) => assert.equal(local(String(result(res)?.dueAt)), "12-01 18:15"),
  "sdr-line-drop: Going well at 18:50, the callback rang out": (res) => assert.equal(local(String(result(res)?.dueAt)), "12-01 19:05"),
  "sdr-line-drop: Going well, the callback was busy": all(ends({ next: "call", tier: 1, anyTime: true }), (res) => {
    assert.equal(local(String(result(res)?.dueAt)), "12-01 15:06");
    assert.equal(lastUpdate(res).subStatus, "High Intent");
  }),

  // ─── Wrong contact ─────────────────────────────────────────────────────────
  "sdr-wrong-contact: They give the right person's number": all(ends({ next: "call", tier: 6, anyTime: false, reason: "new_contact" }), (res) => {
    assert.deepEqual(calls(res, "add_contact")[0]?.args, { leadId: "L-1042", name: "Hany Wahba", phone: "+201119876543", referredBy: "Mona Adel" });
    const state = res.instance?.state as { referredBy?: string; lead?: { phone?: string; name?: string } };
    assert.deepEqual({ referredBy: state.referredBy, phone: state.lead?.phone, name: state.lead?.name }, { referredBy: "Mona Adel", phone: "+201119876543", name: "Hany Wahba" });
  }),
  "sdr-wrong-contact: \"Call the office and ask for HR\"": all(ends({ next: "end", reason: "handed_off" }), (res) => {
    assert.deepEqual({ status: lastUpdate(res).status, subStatus: lastUpdate(res).subStatus }, { status: "Follow Up", subStatus: null });
    assert.equal((calls(res, "log_activity")[0]?.args.note as { said?: string }).said, "Call the head office and ask for the HR manager.");
  }),
  "sdr-wrong-contact: A plain wrong number": all(ends({ next: "end", reason: "wrong_number" }), (res) => assert.deepEqual({ status: lastUpdate(res).status, subStatus: lastUpdate(res).subStatus }, { status: "Not Interested", subStatus: "Misunderstood" })),

  // ─── Handoff ───────────────────────────────────────────────────────────────
  "sdr-handoff: Someone is available: the least loaded": all(ends({ assigned: true, how: "available now" }), (res) => {
    assert.ok(AVAILABLE.includes(String(lastUpdate(res).ownerId)), "never the one on leave");
    assert.equal(local(String(result(res)?.followUpAt)), "12-01 13:15");
    assert.equal(calls(res, "notify_user")[0]?.args.userId, lastUpdate(res).ownerId);
  }),
  "sdr-handoff: The lead asked for a named SDR": all(ends({ assigned: true, how: "asked for by the lead", followUpAt: "2026-12-06T09:00:00+02:00" }), (res) => assert.equal(lastUpdate(res).ownerId, "sdr-salma")),
  "sdr-handoff: Everybody has gone home": all(ends({ assigned: true, how: "next on shift", followUpAt: "2026-12-02T09:00:00+02:00" }), (res) => assert.equal(lastUpdate(res).ownerId, "sdr-karim", "his workday starts an hour before Nour's")),
  "sdr-handoff: A demo booked for today, nobody available": all(ends({ assigned: false }), (res) => {
    assert.equal(calls(res, "notify_user")[0]?.args.userId, "sdr-manager");
    assert.equal(updates(res).length, 0);
    assert.equal(calls(res, "create_opportunity").length, 0);
  }),
  "sdr-handoff: A booked demo": all(ends({ assigned: true }), (res) => {
    const order = res.toolCalls.map((c) => c.tool);
    assert.deepEqual(order, ["list_pool_sdrs", "create_opportunity", "update_lead", "log_activity", "notify_user"]);
    assert.equal(calls(res, "create_opportunity")[0]?.args.stage, "Demo Booked");
  }),

  // ─── Demo booking ──────────────────────────────────────────────────────────
  "sdr-demo-booking: Offer free slots in the lead's time": (res) => {
    const answer = response(res) as { tz: string; slots: Array<{ at: string; local: string }> };
    assert.equal(answer.tz, "Asia/Riyadh");
    assert.deepEqual(answer.slots.map((s) => s.local), ["Wednesday 2 December at 15:00", "Thursday 3 December at 12:00", "Thursday 3 December at 15:00"], "an hour ahead of Cairo, and without the slot nobody is free for");
  },
  "sdr-demo-booking: The chosen slot is still free": (res) => {
    const answer = response(res) as { confirmed: boolean; closer: { id: string } };
    assert.equal(answer.confirmed, true);
    assert.ok(["closer-omar", "closer-dina"].includes(answer.closer.id));
    assert.equal(calls(res, "book_slot")[0]?.args.closerId, answer.closer.id);
  },
  "sdr-demo-booking: A human SDR took the slot a moment ago": (res) => {
    const answer = response(res) as { confirmed: boolean; reason: string; next: { at: string } };
    assert.deepEqual({ confirmed: answer.confirmed, reason: answer.reason, next: answer.next.at }, { confirmed: false, reason: "taken", next: "2026-12-03T11:00:00+02:00" });
  },

  // ─── Inbound call ──────────────────────────────────────────────────────────
  "sdr-inbound-call: The agent's own lead calls back": all(ends({ caller: "ai_lead", outcome: "demo_booked" }), (res) => {
    assert.equal(response(res)?.mode, "continue");
    assert.ok(res.steps.some((s) => s.nodeId === "pass" && s.kind === "done"), "the conversation goes to the lead's own run");
    assert.equal(updates(res).length, 0);
  }),
  "sdr-inbound-call: A human SDR's lead wants a callback, the owner is in": all(ends({ caller: "sdr_lead", outcome: "callback" }), (res) => {
    assert.equal(response(res)?.mode, "help_or_callback");
    assert.deepEqual({ status: lastUpdate(res).status, subStatus: lastUpdate(res).subStatus, owner: lastUpdate(res).ownerId }, { status: "Follow Up", subStatus: "High Intent", owner: undefined });
    assert.equal(local(String(lastUpdate(res).followUpAt)), "12-01 16:01");
    assert.equal(calls(res, "notify_user")[0]?.args.userId, "sdr-nour");
  }),
  "sdr-inbound-call: A human SDR's lead wants a callback, the owner is off": all(ends({ caller: "sdr_lead" }), (res) => {
    assert.ok(AVAILABLE.includes(String(lastUpdate(res).ownerId)));
    const note = calls(res, "log_activity")[0]?.args.note as Record<string, unknown>;
    assert.deepEqual({ reason: note.reason, previousOwner: note.previousOwner }, { reason: "owner_unavailable", previousOwner: "Salma Fathy" });
  }),
  "sdr-inbound-call: A human SDR's lead takes help now and books a demo": all(ends({ caller: "sdr_lead", outcome: "demo_booked" }), (res) => {
    const opportunity = calls(res, "create_opportunity")[0]?.args;
    assert.deepEqual({ sdrId: opportunity?.sdrId, label: opportunity?.label }, { sdrId: "sdr-nour", label: "Created by AI agent" });
    assert.equal(updates(res).length, 0, "the lead stays with its owner");
  }),
  "sdr-inbound-call: An unknown caller asks about the system": all(ends({ caller: "unknown", outcome: "call_later" }), (res) => {
    assert.equal(response(res)?.mode, "qualify");
    const created = calls(res, "create_lead")[0]?.args;
    assert.deepEqual({ source: created?.source, ownerId: created?.ownerId, phone: created?.phone }, { source: "Inbound call to AI agent", ownerId: "ai-sdr", phone: "+201555000111" });
    // The new lead's own run starts from this conversation: a follow-up, and no fresh call on top of it.
    assert.equal(dialled(res).length, 0);
    assert.deepEqual({ id: lastUpdate(res).id, status: lastUpdate(res).status }, { id: "L-2001", status: "Follow Up" });
  }),
  "sdr-inbound-call: An unknown caller with another reason": all(ends({ caller: "unknown", outcome: "other" }), (res) => {
    assert.ok(AVAILABLE.includes(String((response(res)?.referTo as { id?: string })?.id)));
    assert.equal(calls(res, "create_lead").length, 0);
    assert.equal(calls(res, "log_activity")[0]?.args.type, "inbound_other");
  }),

  // ─── Missed call ───────────────────────────────────────────────────────────
  "sdr-missed-call: The agent's own lead rang": all(ends({ handled: "by the lead's run" }), (res) => assert.equal(dialled(res).length, 0)),
  "sdr-missed-call: A human SDR's lead rang and picks up the callback": all(ends({ handled: "called back" }), (res) => {
    assert.deepEqual(dialled(res), ["12-01 15:02"]);
    assert.ok(res.steps.some((s) => s.nodeId === "process" && s.kind === "done"));
  }),
  "sdr-missed-call: Nobody picks up the callback": all(ends({ handled: "not reached" }), (res) => assert.equal(calls(res, "log_activity").at(-1)?.args.type, "missed_call_unreturned")),
};

const withScenarios = SIGNAL_TEMPLATES.filter((t) => (t.scenarios ?? []).length > 0);

for (const template of withScenarios) {
  for (const scenario of template.scenarios ?? []) {
    const key = `${template.slug}: ${scenario.name}`;
    test(key, async () => {
      assert.ok(scenarioSetupSchema.safeParse(scenario.setup ?? {}).success, "the setup is one the routes accept");
      assert.ok(scenario.description?.trim(), "a scenario says what it shows");
      const check = CHECKS[key];
      assert.ok(check, "every shipped scenario has a check here");
      const res = await play(template, scenario.name);
      assert.equal(res.notStarted, undefined, `the run did not start: ${res.notStarted}`);
      check(res);
    });
  }
}

test("scenario names are unique per template, and every check names a scenario that exists", () => {
  const known = new Set<string>();
  for (const template of withScenarios) {
    const names = (template.scenarios ?? []).map((s) => s.name);
    assert.equal(new Set(names).size, names.length, `${template.slug} repeats a scenario name`);
    for (const name of names) known.add(`${template.slug}: ${name}`);
  }
  assert.deepEqual(Object.keys(CHECKS).filter((key) => !known.has(key)), []);
});

test("a scenario's step scripts name steps that exist", () => {
  const bySlug = new Map(SIGNAL_TEMPLATES.map((t) => [t.slug, t]));
  for (const template of withScenarios) {
    for (const scenario of template.scenarios ?? []) {
      for (const key of Object.keys(scenario.overrides ?? {})) {
        const [slug, nodeId] = key.includes("/") ? key.split("/") : [template.slug, key];
        const owner = bySlug.get(slug);
        assert.ok(owner?.definition.nodes.some((n) => n.id === nodeId), `${template.slug}: "${scenario.name}" scripts ${key}, which is not a step`);
      }
    }
  }
});

test("every template in the AI SDR pack ships scenarios", () => {
  for (const template of SIGNAL_TEMPLATES.filter((t) => t.category === "sales")) assert.ok((template.scenarios ?? []).length >= 3, `${template.slug} has fewer than three scenarios`);
});
