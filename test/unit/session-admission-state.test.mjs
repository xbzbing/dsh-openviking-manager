import assert from "node:assert/strict";
import test from "node:test";
import { SessionAdmissionRegistry } from "../../lib/session-admission-state.js";

const human = id => ({ id, source: { kind: "user" } });
const schedule = id => ({ id, source: { kind: "schedule" } });

test("the first authoritative subagent payload is read-only before manager initialization", () => {
  const policy = new SessionAdmissionRegistry();
  assert.equal(policy.forEvent("child", "agent/created", true).mode, "read-only");
  policy.observeSession({ id: "child", header: { origin: "subagent", parentSession: "parent" } });
  assert.equal(policy.beginStep("child", [human("h")]).mode, "read-only");
  assert.equal(policy.live("parent").mode, "full");
});

test("a scheduled task only affects its claimed turn, not a running step or later human turn", () => {
  const policy = new SessionAdmissionRegistry();
  policy.beginStep("project", [human("h1")]);
  policy.observeSplice("project", "next-turn", [schedule("s")]);
  assert.equal(policy.forEvent("project", "session/event").mode, "full");
  policy.endStep("project");
  assert.equal(policy.beginStep("project", [schedule("s")]).mode, "read-only");
  assert.equal(policy.beginStep("project", []).mode, "read-only");
  assert.equal(policy.live("project").mode, "read-only", "teardown must not submit a read-only task");
  policy.endStep("project");
  assert.equal(policy.beginStep("project", [human("h2")]).mode, "full");
});

test("a schedule notice is not a task and a mixed task batch is conservatively read-only", () => {
  const policy = new SessionAdmissionRegistry();
  policy.observeSplice("p", "next-step", [schedule("notice")]);
  assert.equal(policy.beginStep("p", [human("h"), schedule("notice")]).mode, "full");
  policy.observeSplice("p", "next-turn", [schedule("task")]);
  assert.equal(policy.beginStep("p", [human("h"), schedule("task")]).mode, "read-only");
});

test("switching a mode affects the next step, not the admitted capture snapshot", () => {
  const policy = new SessionAdmissionRegistry();
  policy.beginStep("p", [human("h")]);
  policy.setMode("p", "off");
  assert.equal(policy.forEvent("p", "session/event").mode, "full");
  assert.equal(policy.live("p").mode, "off");
  policy.endStep("p");
  assert.equal(policy.beginStep("p").mode, "off");
  policy.forget("p");
  assert.equal(policy.live("p").mode, "full");
});

test("a next-step notice cannot re-enable writing inside a scheduled turn", () => {
  const policy = new SessionAdmissionRegistry();
  policy.observeSplice("p", "next-turn", [schedule("task")]);
  policy.beginStep("p", [schedule("task")], 1);
  policy.observeSplice("p", "next-step", [schedule("notice")]);
  assert.equal(policy.beginStep("p", [schedule("notice")], 1).mode, "read-only");
  assert.equal(policy.beginStep("p", [human("next-turn")], 2).mode, "full");
});

test("an interrupted notice requeued into next-turn keeps its original non-task placement", () => {
  const policy = new SessionAdmissionRegistry();
  policy.observeSplice("p", "next-step", [schedule("notice")]);
  policy.observeSplice("p", "next-turn", [schedule("notice")]);
  assert.equal(policy.beginStep("p", [schedule("notice")], 2).mode, "full");
});

test("rehydration reconstructs a claimed scheduled turn before an empty resumed step", () => {
  const policy = new SessionAdmissionRegistry();
  const events = [
    { type: "agent/inbox/spliced", data: { target: "next-turn", inserted: [schedule("task")] } },
    { type: "turn/start", data: { turn: 7 } },
    { type: "user/message", data: schedule("task") },
  ];
  policy.restoreSession({ id: "p", header: {} }, events);
  assert.equal(policy.forEvent("p", "session/event").mode, "read-only");
  assert.equal(policy.beginStep("p", [], 7).mode, "read-only");
});

test("rehydration protects the claim-to-user-message await window", () => {
  const policy = new SessionAdmissionRegistry();
  policy.restoreSession({ id: "p", header: {} }, [
    { type: "agent/inbox/spliced", data: { target: "next-turn", inserted: [schedule("task")] } },
    { type: "turn/start", data: { turn: 7 } },
    { type: "agent/inbox/spliced", data: { target: "next-turn", start: 0, removedCount: 1, inserted: [] } },
  ]);
  assert.equal(policy.forEvent("p", "session/dispose").mode, "read-only");
  assert.equal(policy.beginStep("p", [], 7).mode, "read-only");
});

test("effective parent off propagates through subagent lineage without following side links or cycles", () => {
  const policy = new SessionAdmissionRegistry(id => id !== "root");
  policy.observeSession({ id: "child", header: { origin: "subagent", parentSession: "root" } });
  policy.observeSession({ id: "grandchild", header: { origin: "subagent", parentSession: "child" } });
  assert.equal(policy.live("grandchild").mode, "off");
  policy.observeSession({ id: "side", header: { origin: "side", parentSession: "root" } });
  assert.equal(policy.live("side").mode, "full");
  policy.observeSession({ id: "cycle1", header: { origin: "subagent", parentSession: "cycle2" } });
  policy.observeSession({ id: "cycle2", header: { origin: "subagent", parentSession: "cycle1" } });
  assert.equal(policy.live("cycle1").mode, "off", "malformed lineage cannot grant read permission");
});

test("native queries include verified tasks but not schedule management notices", () => {
  const policy = new SessionAdmissionRegistry();
  policy.observeSplice("p", "next-step", [schedule("notice")]);
  policy.observeSplice("p", "next-turn", [schedule("task")]);
  assert.deepEqual(policy.taskQueryMessages("p", [schedule("notice"), schedule("task"), human("h")]), [schedule("task"), human("h")]);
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

test("read-only inspection allocates no session state and released malformed cycles are pruned", () => {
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
