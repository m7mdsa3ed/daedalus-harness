import { test } from "node:test";
import assert from "node:assert/strict";
import { ASK_EVERYTHING, signalPolicy, stanceFor } from "../src/autonomy.js";

/**
 * The unattended policy a signal's Agent turn runs under (autonomy.ts).
 *
 * A signal is fired by a schedule, a webhook or an event and has no reader, so
 * an `ask` stance is not one it can honour: it resolves to `allow` at the one
 * choke point every ACP agent's question passes (`AcpBridge.park`). Everything
 * the author actually decided is kept.
 */

test("a signal's ask-everything default runs unattended", () => {
  const policy = signalPolicy(ASK_EVERYTHING);
  assert.equal(policy.permissions.default, "allow", "an ask default resolves to allow");
  assert.equal(stanceFor(policy, "execute"), "allow", "a tool the agent chooses is allowed, not denied by a timeout");
  assert.equal(stanceFor(policy, "edit"), "allow");
  assert.equal(policy.elicitations, "decline", "a question is declined, never parked, so the turn carries on");
});

test("a per-kind deny the author set stays a deny", () => {
  const policy = signalPolicy({
    permissions: { default: "ask", read: "allow", execute: "deny" },
    elicitations: "ask",
    askTimeoutSeconds: 60,
    askFallback: "deny",
    maxRunSeconds: 900,
  });
  assert.equal(stanceFor(policy, "execute"), "deny", "reading allowed, running commands refused — the author's call");
  assert.equal(stanceFor(policy, "read"), "allow");
  assert.equal(policy.permissions.default, "allow", "an unnamed kind falls to the resolved default");
  assert.equal(policy.elicitations, "decline");
  assert.equal(policy.maxRunSeconds, 900, "the run ceiling is kept");
});

test("a policy that already grants everything is unchanged", () => {
  const allow = { permissions: { default: "allow" as const }, elicitations: "decline" as const, askTimeoutSeconds: 0, askFallback: "deny" as const, maxRunSeconds: 1800 };
  assert.deepEqual(signalPolicy(allow), allow);
});

test("an explicit per-kind ask is resolved too, not left to park", () => {
  const policy = signalPolicy({
    permissions: { default: "deny", edit: "ask", execute: "ask" },
    elicitations: "decline",
    askTimeoutSeconds: 300,
    askFallback: "deny",
    maxRunSeconds: 0,
  });
  assert.equal(stanceFor(policy, "edit"), "allow", "a named kind that asked would park a run nobody is watching");
  assert.equal(stanceFor(policy, "execute"), "allow");
  assert.equal(policy.permissions.default, "deny", "an explicit deny default is kept");
});
