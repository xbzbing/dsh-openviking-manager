import test from "node:test";
import assert from "node:assert/strict";
import { sharedFlowPolicy, wrapOpenVikingFlow } from "../../lib/openviking-flow-gate.js";

function fixture() {
  const live = new Map();
  const steps = new Map();
  const isEnabled = (id) => live.get(id) ?? true;
  const isEnabledForStep = (id) => steps.get(id) ?? isEnabled(id);
  const host = {
    read(event, payload, extra) {
      assert.equal(this, host, "keep the official receiver");
      return { sessionId: payload.session_id, prompt: payload.prompt, defer: payload.defer, extra };
    },
  };
  const original = host.read;
  const gate = wrapOpenVikingFlow(host, isEnabled, isEnabledForStep);
  return { host, gate, original, live, steps, isEnabled, isEnabledForStep };
}

test("start and end use live policy; prompt, capture and compact use the step snapshot", () => {
  const f = fixture();
  try {
    f.live.set("off", false);
    assert.equal(f.host.read("agent/created", { session_id: "off" }).skip, "openviking-manager-disabled");
    f.steps.set("off", true);
    for (const event of ["agent/pre-step", "session/event", "compaction/start"]) {
      assert.equal(f.host.read(event, { session_id: "off" }).skip, undefined);
    }
    assert.equal(f.host.read("session/dispose", { session_id: "off" }).skip, "openviking-manager-disabled");
    f.live.set("off", true);
    f.steps.set("off", false);
    assert.equal(f.host.read("agent/pre-step", { session_id: "off" }).skip, "openviking-manager-disabled");
    assert.equal(f.host.read("session/event", { session_id: "off" }).skip, "openviking-manager-disabled");
    assert.equal(f.host.read("agent/created", { session_id: "off" }).skip, undefined);
  } finally { f.gate.dispose(); }
});

test("read-only fallback skips startup replay and write stages but keeps the prompt read path", () => {
  let mode = "read-only";
  const host = { read: (_event, payload) => ({ sessionId: payload.session_id, note: "capture note" }) };
  const gate = wrapOpenVikingFlow(host, () => true, () => true, { modeForEvent: () => mode });
  try {
    assert.equal(host.read("agent/created", { session_id: "reader" }).skip, "openviking-manager-read-only");
    const first = host.read("agent/pre-step", { session_id: "reader" });
    assert.equal(first.skip, undefined);
    assert.equal(first.note, undefined, "a read-only prompt must not persist a capture note");
    assert.equal(typeof first.compaction, "string", "the prompt refreshes the skipped startup profile");
    for (const event of ["session/event", "compaction/start", "session/dispose"]) {
      assert.equal(host.read(event, { session_id: "reader" }).skip, "openviking-manager-read-only");
    }
    mode = "full";
    assert.equal(host.read("session/event", { session_id: "reader" }).skip, undefined);
    assert.equal(host.read("agent/pre-step", { session_id: "reader" }).note, "capture note");
  } finally { gate.dispose(); }
});

test("a read-only compaction refreshes the official profile without skipping later recall", () => {
  const host = { read: () => ({}) };
  const gate = wrapOpenVikingFlow(host, () => true, () => true, { modeForEvent: () => "read-only" });
  try {
    const before = host.read("agent/pre-step", { session_id: "reader" }).compaction;
    host.read("compaction/start", { session_id: "reader" });
    const after = host.read("agent/pre-step", { session_id: "reader" });
    assert.equal(after.skip, undefined);
    assert.notEqual(after.compaction, before);
    assert.equal(host.read("agent/pre-step", { session_id: "reader" }).compaction, after.compaction);
  } finally { gate.dispose(); }
});

test("a skipped start or compaction leaves a stable refresh token for the next allowed prompt", () => {
  const f = fixture();
  try {
    f.live.set("s", false);
    f.host.read("agent/created", { session_id: "s" });
    f.live.set("s", true);
    const first = f.host.read("agent/pre-step", { session_id: "s" });
    assert.equal(typeof first.compaction, "string");
    assert.equal(f.host.read("agent/pre-step", { session_id: "s" }).compaction, first.compaction,
      "read alone cannot acknowledge successful injection");
    f.live.set("s", false);
    f.host.read("compaction/start", { session_id: "s" });
    f.live.set("s", true);
    const afterCompact = f.host.read("agent/pre-step", { session_id: "s" });
    assert.notEqual(afterCompact.compaction, first.compaction);
    assert.equal(f.host.read("agent/pre-step", { session_id: "s" }).compaction, afterCompact.compaction);
  } finally { f.gate.dispose(); }
});

test("existing agents, deferred starts and prompts after end get a profile refresh", () => {
  const f = fixture();
  try {
    assert.equal(typeof f.host.read("agent/pre-step", { session_id: "existing" }).compaction, "string");
    f.host.read("agent/created", { session_id: "idle" });
    assert.equal(f.host.read("agent/pre-step", { session_id: "idle" }).compaction, undefined);
    f.host.read("agent/created", { session_id: "running", defer: true });
    assert.equal(typeof f.host.read("agent/pre-step", { session_id: "running" }).compaction, "string");
    f.host.read("session/dispose", { session_id: "idle" });
    assert.equal(typeof f.host.read("agent/pre-step", { session_id: "idle" }).compaction, "string");
  } finally { f.gate.dispose(); }
});

test("unrelated events, fields, arguments and session ids stay unchanged", () => {
  const f = fixture();
  try {
    f.live.set("native:id", false);
    const extra = { text: () => "fixture" };
    const result = f.host.read("agent/created", { session_id: "native:id", prompt: "text" }, extra);
    assert.equal(result.sessionId, "native:id");
    assert.equal(result.prompt, "text");
    assert.equal(result.extra, extra);
    assert.equal(result.skip, "openviking-manager-disabled");
    assert.equal(f.host.read("unrelated", { session_id: "native:id" }).skip, undefined);
    assert.equal(f.host.read("agent/pre-step", { session_id: "another" }).skip, undefined);
  } finally { f.gate.dispose(); }
});

test("multiple owners share a wrapper and only the last owner restores it", () => {
  const f = fixture();
  const second = wrapOpenVikingFlow(f.host, f.isEnabled, f.isEnabledForStep);
  const wrapper = f.host.read;
  f.gate.dispose();
  assert.equal(f.host.read, wrapper);
  assert.equal(second.isInstalled(), true);
  second.dispose();
  assert.equal(f.host.read, f.original);
  second.dispose();
  assert.equal(f.host.read, f.original, "dispose is idempotent");
});

test("a manager reapply can join a delayed wrapper with its new policy", () => {
  const host = { read(event, payload) { return { sessionId: payload.session_id }; } };
  const live = () => true;
  const step = () => true;
  const firstPolicy = sharedFlowPolicy(host, () => "off");
  const first = wrapOpenVikingFlow(host, live, step, firstPolicy);
  const secondPolicy = sharedFlowPolicy(host, () => "full");
  assert.equal(firstPolicy, secondPolicy, "the policy identity survives reapply");
  const second = wrapOpenVikingFlow(host, live, step, secondPolicy);
  assert.equal(host.read("agent/pre-step", { session_id: "s" }).skip, undefined);
  first.dispose();
  assert.equal(host.read("agent/pre-step", { session_id: "s" }).skip, undefined,
    "the old delayed owner cannot remove the new owner's wrapper");
  second.dispose();
});

test("external replacement is detected and cleanup never clobbers it", () => {
  const f = fixture();
  const replacement = () => ({});
  f.host.read = replacement;
  assert.equal(f.gate.isInstalled(), false);
  f.gate.dispose();
  assert.equal(f.host.read, replacement);
});

test("noteSkipped mirrors the flow bookkeeping when official policy short-circuits before read", () => {
  const f = fixture();
  try {
    f.live.set("s", false);
    f.gate.noteSkipped("agent/created", "s");
    f.live.set("s", true);
    const afterStart = f.host.read("agent/pre-step", { session_id: "s" });
    assert.equal(typeof afterStart.compaction, "string");

    f.gate.noteSkipped("compaction/start", "s");
    const afterCompact = f.host.read("agent/pre-step", { session_id: "s" });
    assert.equal(typeof afterCompact.compaction, "string");
    assert.notEqual(afterCompact.compaction, afterStart.compaction);

    f.gate.noteSkipped("session/dispose", "s");
    const afterDispose = f.host.read("agent/pre-step", { session_id: "s" });
    assert.equal(typeof afterDispose.compaction, "string");
    assert.notEqual(afterDispose.compaction, afterCompact.compaction);
  } finally { f.gate.dispose(); }
});
