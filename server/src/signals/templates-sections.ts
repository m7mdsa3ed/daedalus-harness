import type { SectionDef } from "./types.js";
import type { SignalTemplate } from "./templates.js";

/**
 * The sections the larger templates are drawn in (SignalDefinition.sections):
 * the named parts the builder frames on the canvas, groups in the Outline and
 * focuses one at a time. They are editor-only (the runtime ignores them), kept
 * here beside the templates, keyed by slug, so the graphs stay as they were and
 * this reads as each flow's table of contents. `withSections` merges them in.
 *
 * A section is `[title, description, step ids]`, in the order the canvas bands
 * them: the order a run mostly goes through them. Every step of a sectioned
 * template is in exactly one, and every id must exist
 * (`test/signals/template-sections.test.ts`). A template of six steps or fewer
 * has none: a frame around half of three cards is noise.
 */
type Part = [title: string, description: string, steps: string[]];

const FINISH = "How the run ends, and the step every unhandled failure lands on.";

const PARTS: Record<string, Part[]> = {
  // ─── Code and agents ───────────────────────────────────────────────────────
  "fix-until-green": [
    ["Test", "Run the tests and see whether they pass.", ["test", "green"]],
    ["Fix", "Count the attempt, and fix and re-test while attempts are left.", ["count", "budget", "fix", "fixed"]],
    ["Land", "Ask whether to merge the fix, then merge it.", ["merge", "land"]],
    ["Finish", FINISH, ["giveup", "done", "step-failed"]],
  ],
  "pr-review-panel": [
    ["Gate", "Only an opened or pushed pull request is reviewed.", ["relevant"]],
    ["Review passes", "Three passes, one after the other, each reading the one before.", ["security", "correctness", "synth"]],
    ["Report", "Flag a review that asks for changes.", ["blocking", "alert"]],
    ["Finish", FINISH, ["failed", "done"]],
  ],
  "feature-pipeline": [
    ["Plan", "Draft the plan and review it until it is approved or dropped.", ["plan", "review-plan", "replan"]],
    ["Build", "Build, and count the round.", ["build", "round"]],
    ["Review", "An independent review decides whether to build again.", ["review", "verdict"]],
    ["Finish", FINISH, ["ready", "failed", "done", "step-failed"]],
  ],
  "incident-response": [
    ["Detect", "Check health on a schedule and count the failures in a row.", ["ping", "ok", "reset", "bump", "trip"]],
    ["Diagnose", "Investigate, then ask a person to pick the remedy.", ["investigate", "decide"]],
    ["Remedy", "Apply the remedy or roll back.", ["apply", "rollback"]],
    ["Tell people", "Report, escalate, or alert without a diagnosis.", ["report", "escalate", "blind"]],
    ["Finish", FINISH, ["done", "step-failed"]],
  ],
  "tech-debt-sweep": [
    ["Find", "Find one improvement, rate its risk and remember it.", ["find", "risk", "remember"]],
    ["Fix or file", "A safe one is fixed and filed for review; the rest are filed for a person.", ["gate", "fix", "card-fix", "card-plan"]],
    ["Finish", FINISH, ["done", "step-failed"]],
  ],
  "security-sweep": [
    ["Scan", "Scan, and send the weekly report when nothing is critical.", ["scan", "any", "fyi"]],
    ["Fix", "Ask which findings to fix, fix them and file them for review.", ["pick", "fix", "card", "remind"]],
    ["Finish", FINISH, ["done", "step-failed"]],
  ],
  "bug-triage": [
    ["Triage", "Only a newly opened issue is classified; only a bug goes on.", ["opened", "classify", "route"]],
    ["Fix", "Try a fix, ask whether to open the pull request, and open it.", ["fix", "approve", "pr"]],
    ["Report", "Say what happened.", ["opened-pr", "expired"]],
    ["Finish", FINISH, ["done", "step-failed"]],
  ],
  "release-notes": [
    ["Draft", "Draft the notes and revise them until they are approved.", ["draft", "approve", "redraft"]],
    ["Publish", "Write the changelog and report it.", ["write", "written"]],
    ["Finish", FINISH, ["done", "step-failed"]],
  ],

  // ─── Operations and personal ───────────────────────────────────────────────
  "weekly-planner": [
    ["Plan", "Plan the week and say what it holds.", ["plan", "overview"]],
    ["Job loop", "Arm each job, park until one is due, and see which.", ["begin", "seed-loop", "due-job", "has-job", "arm", "save-loop", "park", "which-due"]],
    ["Briefings", "The day's briefing and the departure recheck.", ["day-agent", "day-notify", "dep-agent", "dep-notify"]],
    ["Finish", FINISH, ["week-end", "done", "plan-failed", "plan-failed-end"]],
  ],
  "uptime-check": [
    ["Probe", "Request the URL.", ["ping", "ok"]],
    ["Streak", "Count the failures in a row, and notice when it first goes down or comes back.", ["streak", "was-down", "reset", "bump", "first"]],
    ["Tell", "Alert on going down, say when it recovers.", ["recovered", "down"]],
    ["Finish", FINISH, ["done"]],
  ],
  "social-daily-post": [
    ["The day's idea", "One subject and angle for the day, shared by every platform.", ["day"]],
    ["Route", "Which platform fired, and whether its lane is on.", ["which", "unknown"]],
    ["X", "The X lane.", ["x-write", "x-draft", "x-end"]],
    ["LinkedIn", "The LinkedIn lane.", ["linkedin-write", "linkedin-draft", "linkedin-end"]],
    ["Facebook", "The Facebook lane.", ["facebook-write", "facebook-draft", "facebook-end"]],
    ["Finish", FINISH, ["failed", "done"]],
  ],
  "inbox-reply": [
    ["Decide", "Does the message need a reply?", ["needs", "gate"]],
    ["Reply", "Draft it, ask whether to send it, send it.", ["draft", "approve", "send"]],
    ["Finish", FINISH, ["done", "step-failed"]],
  ],

  // ─── AI SDR ────────────────────────────────────────────────────────────────
  "sdr-lead-outreach": [
    ["Set up", "Read the lead and work out its local time.", ["load", "init", "first"]],
    ["Wait and call", "Wait for the call time and place the call.", ["until", "call", "callback"]],
    ["Handle the result", "A part for each way a call can end.", ["result", "talk", "inbound", "noAnswer", "busy"]],
    ["Plan the next call", "Decide what comes next and set its time.", ["plan", "schedule"]],
    ["Finish", FINISH, ["finish", "broken", "step-failed"]],
  ],
  "sdr-call-attempt": [
    ["Queue", "Wait for the agent's one line.", ["queue"]],
    ["Call", "Read the call's context, call, and call back once if the line drops.", ["context", "dial", "dropped", "callback", "settle", "unreached"]],
    ["Free the line", "Give the line back and log the attempt.", ["release", "log"]],
    ["Finish", FINISH, ["done", "step-failed"]],
  ],
  "sdr-no-answer": [
    ["The number works", "It rang, so the retry counters of busy results start over.", ["rang", "kind"]],
    ["Follow-up", "A follow-up that rings out: again, or Ghosted after the tenth.", ["fuCount", "fuRemind", "fuAgain", "ghost", "ghosted"]],
    ["Unreachable", "A fresh lead that rings out climbs Unreachable 1 to 6.", ["unCount", "unMark", "unAgain", "unNote", "unDone"]],
    ["Finish", FINISH, ["step-failed"]],
  ],
  "sdr-busy-retry": [
    ["Count", "Count the attempt and check the streak.", ["count", "streak"]],
    ["Retry", "Set the next attempt time.", ["hold", "again"]],
    ["Not connecting", "Fifteen in a row: mark the lead and hand it to a person.", ["mark", "handoff", "stop"]],
    ["Finish", FINISH, ["step-failed"]],
  ],
  "sdr-conversation": [
    ["Record the call", "Handle a dropped line, then update the lead and write the note.", ["dropped", "lineDrop", "relay", "forget", "record", "note"]],
    ["What they wanted", "Route on the outcome; some outcomes hand the lead to a person.", ["outcome", "demoHandoff", "humanHandoff", "handedOff", "wrongContact"]],
    ["Follow up", "Agree a time and call then.", ["agreed", "followUp", "remember", "againLater"]],
    ["Close", "Close as Not Interested.", ["close", "closedEnd"]],
    ["Finish", FINISH, ["step-failed"]],
  ],
  "sdr-line-drop": [
    ["Decide", "How far the call got and how the callback ended.", ["how"]],
    ["Count as", "At the start, it counts as no answer or busy.", ["asNoAnswer", "priority", "asBusy"]],
    ["Follow up later", "Going well: a follow-up later today, or in five minutes.", ["sameDay", "soon", "remember", "mark", "again"]],
    ["Finish", FINISH, ["step-failed"]],
  ],
  "sdr-wrong-contact": [
    ["Find who", "Did they give a number, or say whom to ask?", ["hasNumber", "directions"]],
    ["A new number", "Add the contact and call it next.", ["add", "use", "callNew"]],
    ["Hand over or close", "Hand the lead to a person, or close it as a wrong number.", ["handoff", "handed", "close", "closed"]],
    ["Finish", FINISH, ["step-failed"]],
  ],
  "sdr-handoff": [
    ["Pick an SDR", "Read the pool and choose: who the lead asked for, an available SDR, or whoever starts soonest.", ["pool", "asked", "named", "available", "sameDay", "next", "chosen"]],
    ["Nobody", "Nobody to give it to: tell the SDR manager.", ["nobody", "unassigned"]],
    ["Hand over", "Work out the follow-up time, open the opportunity for a demo, give the lead, write the note and tell the SDR.", ["due", "demo", "opportunity", "assign", "note", "tell", "done"]],
    ["Finish", FINISH, ["step-failed"]],
  ],
  "sdr-demo-booking": [
    ["Offer slots", "Read the closers' free slots and say them in the lead's time.", ["slots", "local", "offer", "offered"]],
    ["Book", "Check the chosen slot again, pick a closer and hold it.", ["fresh", "closer", "book", "held", "count", "confirm", "confirmed"]],
    ["Another slot", "The slot was taken: offer the next one.", ["another", "taken", "retry"]],
    ["Finish", FINISH, ["step-failed"]],
  ],
  "sdr-inbound-call": [
    ["Look up", "Find the number in the CRM and read the pool.", ["who", "pool", "refer"]],
    ["On the call", "Say how to take the call and wait for its report.", ["answer", "ended", "lost"]],
    ["Decide", "Who called and what they needed.", ["settle", "caller"]],
    ["The agent's own lead", "Pass the conversation to that lead's run.", ["pass"]],
    ["A human SDR's lead", "A callback, a reassignment, or help now.", ["cbMark", "cbTell", "reassign", "opp", "helpTell"]],
    ["An unknown caller", "A new lead, or another reason.", ["create", "work", "other"]],
    ["Finish", FINISH, ["done", "step-failed"]],
  ],
  "sdr-missed-call": [
    ["Look up", "Find the number and whose lead it is.", ["who", "own"]],
    ["The agent's own lead", "Leave it to that lead's run.", ["nudge", "nudged"]],
    ["Call back", "Call a human SDR's lead back and handle it like an inbound call.", ["back", "reached", "process", "returned", "gaveUp", "unreturned"]],
    ["Finish", FINISH, ["step-failed"]],
  ],
};

/** Section ids from titles: "Hand over" -> "hand_over", made unique within the template. */
function ids(parts: Part[]): string[] {
  const taken = new Set<string>();
  return parts.map(([title]) => {
    const base = title.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "section";
    let id = base;
    for (let n = 2; taken.has(id); n++) id = `${base}_${n}`;
    taken.add(id);
    return id;
  });
}

/** The sections a template is drawn in, or none: what `withSections` writes, exported for the test. */
export function sectionsFor(slug: string): { sections: SectionDef[]; of: Map<string, string> } | null {
  const parts = PARTS[slug];
  if (!parts) return null;
  const sectionIds = ids(parts);
  return {
    sections: parts.map(([title, description], i) => ({ id: sectionIds[i], title, description })),
    of: new Map(parts.flatMap(([, , steps], i) => steps.map((step) => [step, sectionIds[i]] as const))),
  };
}

export const SECTIONED_SLUGS = Object.keys(PARTS);

/** The template with its sections, and each step in its own. A template with none listed comes back as it was. */
export function withSections(template: SignalTemplate): SignalTemplate {
  const found = sectionsFor(template.slug);
  if (!found) return template;
  const def = template.definition;
  return {
    ...template,
    definition: {
      ...def,
      sections: found.sections,
      nodes: def.nodes.map((n) => (found.of.has(n.id) ? { ...n, section: found.of.get(n.id) } : n)),
    },
  };
}
