import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_RESTRICTED_SESSION_DEFAULTS, isMemoryMode, resolveMemoryAdmission } from "../../lib/session-admission.js";

test("ordinary and unclassified main sessions keep the read/write default", () => {
  assert.deepEqual(resolveMemoryAdmission(), {
    mode: "full", reason: "default", canRead: true, canWrite: true,
  });
  assert.equal(resolveMemoryAdmission({ origin: "side", parentMode: "off" }).mode, "full");
  assert.equal(resolveMemoryAdmission({ title: "temporary automation", sessionId: "uuid" }).mode, "full");
});

test("subagents and automation tasks default to full, not a tightened mode", () => {
  assert.deepEqual(DEFAULT_RESTRICTED_SESSION_DEFAULTS, { subagent: "full", automation: "full" });
  assert.deepEqual(resolveMemoryAdmission({ origin: "subagent", parentMode: "full" }), {
    mode: "full", reason: "subagent", canRead: true, canWrite: true,
  });
  assert.deepEqual(resolveMemoryAdmission({ automation: true }), {
    mode: "full", reason: "schedule-task", canRead: true, canWrite: true,
  });
});

test("a user may still close subagents or automation tasks through their defaults", () => {
  const defaults = { subagent: "off", automation: "off" };
  assert.deepEqual(resolveMemoryAdmission({ origin: "subagent" }, defaults), {
    mode: "off", reason: "subagent", canRead: false, canWrite: false,
  });
  assert.deepEqual(resolveMemoryAdmission({ automation: true }, defaults), {
    mode: "off", reason: "schedule-task", canRead: false, canWrite: false,
  });
  assert.equal(resolveMemoryAdmission({}, defaults).mode, "full", "main sessions are unaffected");
});

test("manual off and a confirmed parent off are still stricter than any default", () => {
  assert.deepEqual(resolveMemoryAdmission({ enabled: false, origin: "subagent" }), {
    mode: "off", reason: "user", canRead: false, canWrite: false,
  });
  assert.equal(resolveMemoryAdmission({ requestedMode: "off", automation: true }).mode, "off");
  assert.deepEqual(resolveMemoryAdmission({ origin: "subagent", parentMode: "off" }), {
    mode: "off", reason: "parent-task", canRead: false, canWrite: false,
  });
  // Parent lineage wins even when the subagent default is full.
  assert.equal(resolveMemoryAdmission({ origin: "subagent", parentMode: "off" }, { subagent: "full", automation: "full" }).mode, "off");
});

test("full, read-only and off are the accepted memory modes", () => {
  assert.equal(isMemoryMode("full"), true);
  assert.equal(isMemoryMode("off"), true);
  assert.equal(isMemoryMode("read-only"), true);
  assert.equal(isMemoryMode(undefined), false);
  assert.equal(isMemoryMode("readonly"), false);
});

test("read-only keeps reads, blocks writes and propagates the strictest parent mode", () => {
  assert.deepEqual(resolveMemoryAdmission({ requestedMode: "read-only" }), {
    mode: "read-only", reason: "user", canRead: true, canWrite: false,
  });
  assert.deepEqual(resolveMemoryAdmission({ origin: "subagent", parentMode: "read-only" }), {
    mode: "read-only", reason: "parent-task", canRead: true, canWrite: false,
  });
  assert.deepEqual(resolveMemoryAdmission({ origin: "side", parentMode: "read-only", inheritParentOff: true }), {
    mode: "read-only", reason: "parent-task", canRead: true, canWrite: false,
  });
  assert.equal(resolveMemoryAdmission({ origin: "side", parentMode: "read-only" }).mode, "full",
    "older versions keep the subagent-only lineage rule");
  assert.equal(resolveMemoryAdmission({ requestedMode: "read-only", parentMode: "off", inheritParentOff: true }).mode, "off");
});

test("restricted defaults can choose read-only without overriding parent off", () => {
  const defaults = { subagent: "read-only", automation: "read-only" };
  assert.deepEqual(resolveMemoryAdmission({ origin: "subagent" }, defaults), {
    mode: "read-only", reason: "subagent", canRead: true, canWrite: false,
  });
  assert.deepEqual(resolveMemoryAdmission({ automation: true }, defaults), {
    mode: "read-only", reason: "schedule-task", canRead: true, canWrite: false,
  });
  assert.equal(resolveMemoryAdmission({ origin: "subagent", parentMode: "off" }, defaults).mode, "off");
});

test("an explicit read-only choice cannot reopen restricted defaults that are off", () => {
  const closed = { subagent: "off", automation: "off" };
  assert.deepEqual(resolveMemoryAdmission({ requestedMode: "read-only", origin: "subagent" }, closed), {
    mode: "off", reason: "subagent", canRead: false, canWrite: false,
  });
  assert.deepEqual(resolveMemoryAdmission({ requestedMode: "read-only", automation: true }, closed), {
    mode: "off", reason: "schedule-task", canRead: false, canWrite: false,
  });
  assert.deepEqual(resolveMemoryAdmission({ origin: "subagent", parentMode: "read-only" }, closed), {
    mode: "off", reason: "subagent", canRead: false, canWrite: false,
  });
  assert.deepEqual(resolveMemoryAdmission({ requestedMode: "read-only", origin: "subagent", parentMode: "read-only" },
    { subagent: "full", automation: "full" }), {
    mode: "read-only", reason: "parent-task", canRead: true, canWrite: false,
  });
});
