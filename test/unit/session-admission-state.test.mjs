import assert from "node:assert/strict";
import test from "node:test";
import { SessionAdmissionRegistry } from "../../lib/session-admission-state.js";

const human = id => ({ id, source: { kind: "user" } });
const schedule = id => ({ id, source: { kind: "schedule" } });
const automationOff = () => ({ subagent: "full", automation: "off" });

test("a subagent the payload identifies late cannot outlive a closed subagent preference", () => {
  const closed = () => ({ subagent: "off", automation: "full" });
  const policy = new SessionAdmissionRegistry(undefined, undefined, undefined, closed);
  // The session header did not say subagent, so this step was snapshotted as
  // full; the flow payload is the first place the fact appears.
  assert.equal(policy.beginStep("child", [human("h")]).mode, "full");
  assert.equal(policy.forEvent("child", "agent/pre-step", true).mode, "off");
  // Without the payload the snapshot still answers, so the correction is not a
  // blanket recompute that could reopen a closed step.
  assert.equal(policy.forEvent("child", "agent/pre-step").mode, "full");
});

test("the first authoritative subagent payload defaults to full before manager initialization", () => {
  const policy = new SessionAdmissionRegistry();
  assert.equal(policy.forEvent("child", "agent/created", true).mode, "full");
  policy.observeSession({ id: "child", header: { origin: "subagent", parentSession: "parent" } });
  assert.equal(policy.beginStep("child", [human("h")]).mode, "full");
  assert.equal(policy.live("parent").mode, "full");
});

test("a scheduled task only affects its claimed turn, not a running step or later human turn", () => {
  const policy = new SessionAdmissionRegistry(undefined, undefined, undefined, automationOff);
  policy.beginStep("project", [human("h1")]);
  policy.observeSplice("project", "next-turn", [schedule("s")]);
  assert.equal(policy.forEvent("project", "session/event").mode, "full");
  policy.endStep("project");
  assert.equal(policy.beginStep("project", [schedule("s")]).mode, "off");
  assert.equal(policy.beginStep("project", []).mode, "off");
  assert.equal(policy.live("project").mode, "off", "teardown must not submit a closed task");
  policy.endStep("project");
  assert.equal(policy.beginStep("project", [human("h2")]).mode, "full");
});

test("a schedule notice is not a task and a mixed task batch is conservatively closed", () => {
  const policy = new SessionAdmissionRegistry(undefined, undefined, undefined, automationOff);
  policy.observeSplice("p", "next-step", [schedule("notice")]);
  assert.equal(policy.beginStep("p", [human("h"), schedule("notice")]).mode, "full");
  policy.observeSplice("p", "next-turn", [schedule("task")]);
  assert.equal(policy.beginStep("p", [human("h"), schedule("task")]).mode, "off");
});

test("switching a mode affects the next step, not the admitted capture snapshot", () => {
  const policy = new SessionAdmissionRegistry();
  policy.beginStep("p", [human("h")]);
  policy.setMode("p", "off");
  assert.equal(policy.forEvent("p", "session/event").mode, "full");
  assert.equal(policy.live("p").mode, "off");
  policy.endStep("p");
  assert.equal(policy.beginStep("p", []).mode, "off");
  policy.forget("p");
  assert.equal(policy.live("p").mode, "full");
});

test("a next-step notice cannot re-enable a scheduled turn", () => {
  const policy = new SessionAdmissionRegistry(undefined, undefined, undefined, automationOff);
  policy.observeSplice("p", "next-turn", [schedule("task")]);
  policy.beginStep("p", [schedule("task")], 1);
  policy.observeSplice("p", "next-step", [schedule("notice")]);
  assert.equal(policy.beginStep("p", [schedule("notice")], 1).mode, "off");
  assert.equal(policy.beginStep("p", [human("next-turn")], 2).mode, "full");
});

test("an interrupted notice requeued into next-turn keeps its original non-task placement", () => {
  const policy = new SessionAdmissionRegistry(undefined, undefined, undefined, automationOff);
  policy.observeSplice("p", "next-step", [schedule("notice")]);
  policy.observeSplice("p", "next-turn", [schedule("notice")]);
  assert.equal(policy.beginStep("p", [schedule("notice")], 2).mode, "full");
});

test("rehydration reconstructs a claimed scheduled turn before an empty resumed step", () => {
  const policy = new SessionAdmissionRegistry(undefined, undefined, undefined, automationOff);
  const events = [
    { type: "agent/inbox/spliced", data: { target: "next-turn", inserted: [schedule("task")] } },
    { type: "turn/start", data: { turn: 7 } },
    { type: "user/message", data: schedule("task") },
  ];
  policy.restoreSession({ id: "p", header: {} }, events);
  assert.equal(policy.forEvent("p", "session/event").mode, "off");
  assert.equal(policy.beginStep("p", [], 7).mode, "off");
});

test("rehydration protects the claim-to-user-message await window", () => {
  const policy = new SessionAdmissionRegistry(undefined, undefined, undefined, automationOff);
  policy.restoreSession({ id: "p", header: {} }, [
    { type: "agent/inbox/spliced", data: { target: "next-turn", inserted: [schedule("task")] } },
    { type: "turn/start", data: { turn: 7 } },
    { type: "agent/inbox/spliced", data: { target: "next-turn", start: 0, removedCount: 1, inserted: [] } },
  ]);
  assert.equal(policy.forEvent("p", "session/dispose").mode, "off");
  assert.equal(policy.beginStep("p", [], 7).mode, "off");
});

test("effective parent off propagates through subagent lineage without following side links or cycles", () => {
  const policy = new SessionAdmissionRegistry(id => id !== "root");
  policy.observeSession({ id: "child", header: { origin: "subagent", parentSession: "root" } });
  policy.observeSession({ id: "grandchild", header: { origin: "subagent", parentSession: "child" } });
  assert.equal(policy.live("grandchild").mode, "off");
  policy.setMode("grandchild", "full");
  assert.equal(policy.live("grandchild").mode, "off", "an explicit full request cannot lift a closed parent");
  policy.observeSession({ id: "side", header: { origin: "side", parentSession: "root" } });
  assert.equal(policy.live("side").mode, "full");
  policy.observeSession({ id: "cycle1", header: { origin: "subagent", parentSession: "cycle2" } });
  policy.observeSession({ id: "cycle2", header: { origin: "subagent", parentSession: "cycle1" } });
  assert.equal(policy.live("cycle1").mode, "off", "malformed lineage cannot grant read permission");
});

test("persistent mode lookup survives releasing and reopening derived session state", () => {
  const selected = new Map([["p", "off"]]);
  const policy = new SessionAdmissionRegistry(() => true, id => selected.get(id));
  policy.observeSession({ id: "p", header: {} });
  assert.equal(policy.live("p").mode, "off");
  policy.forget("p");
  policy.observeSession({ id: "p", header: {} });
  assert.equal(policy.live("p").mode, "off");
});

test("releasing an ancestor retains only the lineage needed by a live child", () => {
  const policy = new SessionAdmissionRegistry();
  policy.observeSession({ id: "root", header: {} });
  policy.setMode("root", "off");
  policy.observeSession({ id: "child", header: { origin: "subagent", parentSession: "root" } });
  policy.forget("root");
  assert.equal(policy.live("child").mode, "off");
  policy.forget("child");
  assert.equal(policy.retainedSessionCount, 0);
});

test("policy inspection allocates no session state and released malformed cycles are pruned", () => {
  const policy = new SessionAdmissionRegistry();
  for (let i = 0; i < 1000; i++) policy.live(`unknown-${i}`);
  assert.equal(policy.retainedSessionCount, 0);
  policy.observeSession({ id: "a", header: { origin: "subagent", parentSession: "b" } });
  policy.observeSession({ id: "b", header: { origin: "subagent", parentSession: "a" } });
  policy.forget("a");
  policy.forget("b");
  assert.equal(policy.retainedSessionCount, 0);
});

test("the registry applies the configured restricted defaults to new sessions", () => {
  const policy = new SessionAdmissionRegistry(undefined, undefined, undefined, () => ({ subagent: "off", automation: "full" }));
  policy.observeSession({ id: "child", header: { origin: "subagent", parentSession: "parent" } });
  assert.equal(policy.forEvent("child", "agent/created", true).mode, "off");
  policy.observeSplice("project", "next-turn", [schedule("s")]);
  assert.equal(policy.beginStep("project", [schedule("s")]).mode, "full");
  assert.equal(policy.live("parent").mode, "full");
});

test("with the official policy service, parent off follows every parentSession until the bridge is gone", () => {
  let follows = true;
  const policy = new SessionAdmissionRegistry(id => id !== "root", undefined, undefined, undefined, () => follows);
  policy.observeSession({ id: "fork", header: { origin: "side", parentSession: "root" } });
  assert.equal(policy.live("fork").mode, "off", "official 1.0.8 inherits across forks, not only subagents");
  follows = false;
  assert.equal(policy.live("fork").mode, "full", "older official versions keep the manager's subagent-only lineage rule");
});

test("a subagent header tightens its active full step when live later becomes off", () => {
  const off = new Set();
  const policy = new SessionAdmissionRegistry(id => !off.has(id));
  policy.observeSession({ id: "parent", header: {} });
  policy.observeSession({ id: "child", header: { origin: "subagent", parentSession: "parent" } });
  assert.equal(policy.beginStep("child", [human("h")]).mode, "full");
  off.add("parent");
  assert.equal(policy.live("child").reason, "parent-task");
  assert.equal(policy.forEvent("child", "agent/pre-step").mode, "off",
    "a session whose header says subagent cannot keep a full step against the live parent off");
});

test("a fork's active full step is tightened when its parent goes off under the official policy service", () => {
  const off = new Set();
  const policy = new SessionAdmissionRegistry(id => !off.has(id), undefined, undefined, undefined, () => true);
  policy.observeSession({ id: "parent", header: {} });
  policy.observeSession({ id: "fork", header: { origin: "side", parentSession: "parent" } });
  assert.equal(policy.beginStep("fork", [human("h")]).mode, "full");
  off.add("parent");
  assert.equal(policy.live("fork").reason, "parent-task");
  assert.equal(policy.forEvent("fork", "agent/pre-step").mode, "off",
    "the official store inherits parent off independently of the manager's step snapshot");
});

test("forgetting a fork ancestor keeps the parentSession chain for a live fork descendant", () => {
  const policy = new SessionAdmissionRegistry(id => id !== "grand", undefined, undefined, undefined, () => true);
  policy.observeSession({ id: "grand", header: {} });
  policy.observeSession({ id: "p", header: { origin: "side", parentSession: "grand" } });
  policy.observeSession({ id: "f", header: { origin: "side", parentSession: "p" } });
  assert.equal(policy.live("f").mode, "off");
  policy.forget("p");
  assert.equal(policy.live("f").mode, "off", "the released fork ancestor is still needed by its live descendant");
});

test("a fork's own off does not hide a later parent off while its old step is still full", () => {
  const off = new Set();
  const policy = new SessionAdmissionRegistry(id => !off.has(id), undefined, undefined, undefined, () => true);
  policy.observeSession({ id: "parent", header: {} });
  policy.observeSession({ id: "fork", header: { origin: "side", parentSession: "parent" } });
  assert.equal(policy.beginStep("fork", [human("h")]).mode, "full");
  off.add("fork");
  assert.equal(policy.live("fork").reason, "user");
  assert.equal(policy.forEvent("fork", "agent/pre-step").mode, "full",
    "the fork's own mid-step off still respects its active step snapshot");
  off.add("parent");
  assert.equal(policy.forEvent("fork", "agent/pre-step").mode, "off",
    "the fork's own earlier off must not mask the parent off the official store still inherits");
});

test("official inheritance follows effective restricted ancestor policy, including step disagreement", () => {
  let defaults = { subagent: "full", automation: "full" };
  const policy = new SessionAdmissionRegistry(undefined, undefined, undefined, () => defaults, () => true);
  policy.observeSession({ id: "root", header: { origin: "subagent" } });
  policy.observeSession({ id: "fork", header: { origin: "side", parentSession: "root" } });
  assert.equal(policy.beginStep("root", [human("h")]).mode, "full");
  defaults = { subagent: "off", automation: "off" };
  assert.equal(policy.live("fork").mode, "full", "the official ancestor policy remains normal during a full step");
  policy.endStep("root");
  assert.equal(policy.live("fork").mode, "off");
  defaults = { subagent: "full", automation: "off" };
  policy.observeSession({ id: "root", header: {} });
  policy.observeSplice("root", "next-turn", [schedule("task")]);
  assert.equal(policy.beginStep("root", [schedule("task")]).mode, "off");
  assert.equal(policy.live("fork").mode, "off");
  defaults = { subagent: "full", automation: "full" };
  assert.equal(policy.live("fork").mode, "full", "an off snapshot alone is not official off");
});

test("known subagent preserves its full step on its own off but obeys a later parent off", () => {
  const policy = new SessionAdmissionRegistry();
  policy.observeSession({ id: "child", header: { origin: "subagent", parentSession: "parent" } });
  assert.equal(policy.beginStep("child", [human("h")]).mode, "full");
  policy.setMode("child", "off");
  assert.equal(policy.forEvent("child", "agent/pre-step", true).mode, "full");
  policy.observeSession({ id: "parent", header: {} });
  policy.setMode("parent", "off");
  assert.equal(policy.forEvent("child", "agent/pre-step", true).mode, "off");
});

test("an explicit parent off tightens a fork even while the parent step is full", () => {
  const enabled = new Set(["parent", "fork"]);
  const policy = new SessionAdmissionRegistry(id => enabled.has(id), undefined, undefined, undefined, () => true);
  policy.observeSession({ id: "parent", header: {} });
  policy.observeSession({ id: "fork", header: { origin: "side", parentSession: "parent" } });
  assert.equal(policy.beginStep("parent", [human("h")]).mode, "full");
  assert.equal(policy.beginStep("fork", [human("f")]).mode, "full");
  enabled.delete("parent");
  assert.equal(policy.forEvent("fork", "agent/pre-step").mode, "off");
});

test("read-only keeps reads and the active step snapshot, then applies to the next step", () => {
  const selected = new Map();
  const policy = new SessionAdmissionRegistry(undefined, id => selected.get(id), undefined,
    () => ({ subagent: "full", automation: "full" }), () => true, () => true);
  policy.observeSession({ id: "reader", header: {} });
  assert.equal(policy.beginStep("reader", [human("h")]).mode, "full");
  selected.set("reader", "read-only");
  assert.deepEqual(policy.live("reader"), {
    mode: "read-only", reason: "user", canRead: true, canWrite: false,
  });
  // The step was admitted as full before the switch; its snapshot survives.
  assert.equal(policy.forEvent("reader", "session/event").mode, "full");
  assert.equal(policy.forEvent("reader", "agent/pre-step").mode, "full");
  policy.endStep("reader");
  assert.equal(policy.beginStep("reader", []).mode, "read-only");
  assert.equal(policy.forEvent("reader", "session/event").mode, "read-only");
  selected.set("reader", "full");
  assert.equal(policy.forEvent("reader", "agent/pre-step").mode, "read-only",
    "switching back to full also waits for the next step");
  policy.endStep("reader");
  assert.equal(policy.live("reader").mode, "full");
});

test("read-only without the official policy service fails closed to off", () => {
  const selected = new Map([["reader", "read-only"]]);
  const policy = new SessionAdmissionRegistry(undefined, id => selected.get(id), undefined,
    () => ({ subagent: "full", automation: "full" }), () => false, () => false);
  policy.observeSession({ id: "reader", header: {} });
  assert.deepEqual(policy.live("reader"), {
    mode: "off", reason: "read-only-unavailable", canRead: false, canWrite: false,
  });
  assert.equal(policy.beginStep("reader", [human("h")]).mode, "off");
});

test("restricted read-only defaults require the capability and stay stricter under parent off", () => {
  const off = new Set();
  const enabled = new SessionAdmissionRegistry(id => !off.has(id), undefined, undefined,
    () => ({ subagent: "read-only", automation: "read-only" }), () => true, () => false);
  assert.deepEqual(enabled.live("child", true), {
    mode: "off", reason: "read-only-unavailable", canRead: false, canWrite: false,
  });

  const capable = new SessionAdmissionRegistry(undefined, undefined, undefined,
    () => ({ subagent: "read-only", automation: "read-only" }), () => true, () => true);
  capable.observeSession({ id: "parent", header: {} });
  capable.observeSession({ id: "child", header: { origin: "subagent", parentSession: "parent" } });
  assert.deepEqual(capable.live("child"), {
    mode: "read-only", reason: "subagent", canRead: true, canWrite: false,
  });
  capable.setMode("parent", "off");
  assert.deepEqual(capable.live("child"), {
    mode: "off", reason: "parent-task", canRead: false, canWrite: false,
  });
  assert.equal(capable.live("scheduled", true).mode, "read-only");
});

test("a read-only parent tightens a fork's full step and old versions do not inherit read-only", () => {
  const selected = new Map();
  const capable = new SessionAdmissionRegistry(undefined, id => selected.get(id), undefined,
    () => ({ subagent: "full", automation: "full" }), () => true, () => true);
  capable.observeSession({ id: "parent", header: {} });
  capable.observeSession({ id: "fork", header: { origin: "side", parentSession: "parent" } });
  assert.equal(capable.beginStep("fork", [human("h")]).mode, "full");
  selected.set("parent", "read-only");
  assert.equal(capable.live("fork").mode, "read-only");
  assert.equal(capable.live("fork").reason, "parent-task");
  assert.equal(capable.forEvent("fork", "agent/pre-step").mode, "read-only");
  assert.equal(capable.forEvent("fork", "session/event").mode, "read-only");
  capable.setMode("fork", "full");
  assert.equal(capable.forEvent("fork", "agent/pre-step").mode, "read-only",
    "an explicit full cannot override the read-only parent");

  const old = new SessionAdmissionRegistry(undefined, id => selected.get(id), undefined,
    () => ({ subagent: "full", automation: "full" }), () => false, () => false);
  old.observeSession({ id: "parent", header: {} });
  old.observeSession({ id: "fork", header: { origin: "side", parentSession: "parent" } });
  assert.equal(old.live("fork").mode, "full");
  old.observeSession({ id: "child", header: { origin: "subagent", parentSession: "parent" } });
  assert.equal(old.live("child").mode, "off", "old versions inherit a downgraded read-only parent as off");
});

test("a read-only parent still tightens an active full step while the fork's own off waits", () => {
  const selected = new Map();
  const policy = new SessionAdmissionRegistry(undefined, id => selected.get(id), undefined,
    () => ({ subagent: "full", automation: "full" }), () => true, () => true);
  policy.observeSession({ id: "parent", header: {} });
  policy.observeSession({ id: "fork", header: { origin: "side", parentSession: "parent" } });
  assert.equal(policy.beginStep("fork", [human("h")]).mode, "full");
  selected.set("fork", "off");
  assert.equal(policy.forEvent("fork", "agent/pre-step").mode, "full",
    "the fork's own mid-step off does not change its active snapshot");
  selected.set("parent", "read-only");
  assert.equal(policy.live("fork").mode, "off", "the fork's own explicit off is still live");
  assert.equal(policy.forEvent("fork", "agent/pre-step").mode, "read-only",
    "the parent's read-only inheritance tightens the active step without promoting own off");
  policy.endStep("fork");
  assert.equal(policy.live("fork").mode, "off");
});

test("a late subagent payload applies a closed default over an explicit read-only step", () => {
  const selected = new Map([["child", "read-only"]]);
  const policy = new SessionAdmissionRegistry(undefined, id => selected.get(id), undefined,
    () => ({ subagent: "off", automation: "full" }), () => false, () => true);
  assert.equal(policy.beginStep("child", [human("h")]).mode, "read-only");
  assert.equal(policy.forEvent("child", "agent/pre-step").mode, "read-only");
  assert.deepEqual(policy.forEvent("child", "agent/pre-step", true), {
    mode: "off", reason: "subagent", canRead: false, canWrite: false,
  });
});
