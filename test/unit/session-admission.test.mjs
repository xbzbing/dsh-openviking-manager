import assert from "node:assert/strict";
import test from "node:test";
import { resolveMemoryAdmission } from "../../lib/session-admission.js";

test("ordinary and unclassified main sessions keep the read/write default", () => {
  assert.deepEqual(resolveMemoryAdmission(), {
    mode: "full", reason: "default", canRead: true, canWrite: true,
  });
  assert.equal(resolveMemoryAdmission({ origin: "side", parentMode: "off" }).mode, "full");
  assert.equal(resolveMemoryAdmission({ title: "temporary automation", sessionId: "uuid" }).mode, "full");
});

test("a project subagent keeps reads but never inherits its parent's write permission", () => {
  assert.deepEqual(resolveMemoryAdmission({ origin: "subagent", parentMode: "full" }), {
    mode: "read-only", reason: "subagent", canRead: true, canWrite: false,
  });
  assert.equal(resolveMemoryAdmission({ origin: "subagent", requestedMode: "full" }).mode, "read-only");
});

test("manual off and confirmed parent off are stricter than the subagent read-only rule", () => {
  assert.deepEqual(resolveMemoryAdmission({ enabled: false, origin: "subagent" }), {
    mode: "off", reason: "user", canRead: false, canWrite: false,
  });
  assert.equal(resolveMemoryAdmission({ requestedMode: "off", automation: true }).mode, "off");
  assert.deepEqual(resolveMemoryAdmission({ origin: "subagent", parentMode: "off" }), {
    mode: "off", reason: "parent-task", canRead: false, canWrite: false,
  });
});

test("confirmed automation and explicit read-only choices cannot capture or submit", () => {
  assert.deepEqual(resolveMemoryAdmission({ automation: true }), {
    mode: "read-only", reason: "schedule-task", canRead: true, canWrite: false,
  });
  assert.deepEqual(resolveMemoryAdmission({ requestedMode: "read-only" }), {
    mode: "read-only", reason: "user", canRead: true, canWrite: false,
  });
});

test("configured restricted defaults change only classified sessions", () => {
  const defaults = { subagent: "off", automation: "full" };
  assert.deepEqual(resolveMemoryAdmission({ origin: "subagent" }, defaults), {
    mode: "off", reason: "subagent", canRead: false, canWrite: false,
  });
  assert.deepEqual(resolveMemoryAdmission({ automation: true }, defaults), {
    mode: "full", reason: "schedule-task", canRead: true, canWrite: true,
  });
  // A closed parent and an explicit per-session choice still win.
  assert.equal(resolveMemoryAdmission({ origin: "subagent", parentMode: "off" }, defaults).reason, "parent-task");
  assert.equal(resolveMemoryAdmission({ origin: "subagent", requestedMode: "read-only" }, { subagent: "full", automation: "read-only" }).mode, "read-only");
  // The defaults never change what an ordinary main session gets.
  assert.equal(resolveMemoryAdmission({}, defaults).mode, "full");
});
