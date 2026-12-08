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

test("only two memory modes are accepted", () => {
  assert.equal(isMemoryMode("full"), true);
  assert.equal(isMemoryMode("off"), true);
  assert.equal(isMemoryMode("read-only"), false);
  assert.equal(isMemoryMode(undefined), false);
});
