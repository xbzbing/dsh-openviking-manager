import assert from "node:assert/strict";
import test from "node:test";
import { activityOf, installWorkProofObserver } from "../../lib/work-proof-observer.js";

const caps = { capture: true, recall: true, commit: true, skip: true };
const ctx = { nativeSessionId: "local-id", sessionId: "remote-id", stage: "prompt" };
const context = "<openviking-context>\nRelevant context from OpenViking. Some private context\n</openviking-context>";
const record = (metric, count = 1, extra = {}) => ({ sessionId: "local-id", metric, count, ...extra });

test("records local capture message counts and confirmed boundary commits, without guessing failures", () => {
  const outcome = { capture: { sent: 2, queued: 3, failed: 8 }, committed: true };
  assert.deepEqual(activityOf({ ...ctx, stage: "compactSoon" }, outcome, caps), [record("sent", 2), record("queued", 3), record("commitCompact")]);
  assert.deepEqual(activityOf({ ...ctx, stage: "end" }, { committed: true }, caps), [record("commitEnd")]);
  assert.deepEqual(activityOf({ ...ctx, stage: "turnEnd" }, { capture: { sent: -1, queued: 0.5 }, committed: true }, caps), []);
  assert.deepEqual(activityOf({ ...ctx, stage: "end" }, { pendingQueued: true, error: "private response" }, caps), []);
  assert.deepEqual(activityOf(ctx, outcome, caps), []);
  assert.deepEqual(activityOf({ ...ctx, stage: "end", nativeSessionId: undefined }, outcome, caps), [], "never infer native id from remote name");
  assert.deepEqual(activityOf({ ...ctx, stage: "end" }, outcome, { ...caps, capture: false }), [record("commitEnd")]);
});

test("separates fresh recall outcomes, generated cached context and deliberate non-attempts", () => {
  for (const [stage, metric] of [["ranked", "recallHit"], ["server_assembled", "recallHit"], ["filtered_out", "recallMiss"], ["no_results", "recallMiss"], ["error", "recallError"], ["request_rejected", "recallError"]]) {
    assert.deepEqual(activityOf(ctx, { recall: { stage }, context }, caps), [record(metric)]);
  }
  assert.deepEqual(activityOf(ctx, { recall: { stage: "ranked", error: "private response" } }, caps), [record("recallError")]);
  assert.deepEqual(activityOf(ctx, { context }, caps), [record("recallCache")]);
  const wrapped = `<openviking-context source="session-start">\n${context}\n</openviking-context>`;
  assert.deepEqual(activityOf(ctx, { context: wrapped }, caps), [], "quoted marker in profile/archive is not cache reuse");
  assert.deepEqual(activityOf(ctx, { context: `${wrapped}\n\n${context}` }, caps), [record("recallCache")]);
  for (const stage of ["disabled", "no_query", "unknown"]) assert.deepEqual(activityOf(ctx, { recall: { stage }, context }, caps), []);
  assert.deepEqual(activityOf(ctx, { context }, { ...caps, recall: false }), []);
  assert.deepEqual(activityOf({ ...ctx, stage: "start" }, { context }, caps), []);
});

test("only explicit flow skips count, once, with allowlisted stage and reason", () => {
  for (const [skip, reason] of [["openviking-manager-disabled", "off"], ["openviking-manager-read-only", "readOnly"], ["disabled", "disabled"], ["subagent", "subagent"], ["bypass", "bypass"], ["unconfigured", "unconfigured"], ["private upstream text", "other"]]) {
    assert.deepEqual(activityOf(ctx, { skip, recall: { stage: "ranked" } }, caps), [record("skip", 1, { stage: "prompt", reason })]);
  }
  assert.deepEqual(activityOf({ ...ctx, stage: "untrusted stage" }, { skip: "disabled" }, caps), [record("skip", 1, { stage: "other", reason: "disabled" })]);
  assert.deepEqual(activityOf(ctx, { skip: "bypass" }, { ...caps, skip: false }), []);
});

test("observes only a live owned slot, preserves the previous observer, never blocks official flow", () => {
  const calls = []; const rows = [];
  const previous = function(...args) { calls.push([this, ...args]); return 123; };
  const host = { observe: previous };
  let active = true;
  const observer = installWorkProofObserver(host, { record(input) { rows.push(input); throw Error("disk full"); } }, { capabilities: caps, isActive: () => active });
  const wrapper = host.observe;
  assert.equal(observer.isInstalled(), true);
  const outcome = { recall: { stage: "ranked" } };
  assert.equal(host.observe(ctx, outcome), 123);
  assert.deepEqual(rows, [record("recallHit")]);
  assert.deepEqual(calls, [[host, ctx, outcome]]);
  active = false;
  host.observe(ctx, outcome);
  active = true;
  host.observe = (...args) => wrapper.call(host, ...args);
  assert.equal(observer.isInstalled(), false);
  host.observe(ctx, outcome);
  const replacement = host.observe;
  observer.dispose();
  assert.equal(host.observe, replacement);
  assert.deepEqual(rows, [record("recallHit")]);
  assert.equal(calls.length, 3);
  const clean = {};
  const only = installWorkProofObserver(clean, { record() {} }, { capabilities: caps, isActive() { throw Error("registry unavailable"); } });
  assert.doesNotThrow(() => clean.observe(ctx, outcome));
  only.dispose();
  assert.equal("observe" in clean, false);
});

test("two managers sharing an official host disable ambiguous attribution until one remains", () => {
  const host = { observe() { return 123; } };
  const original = host.observe; const rowsA = []; const rowsB = [];
  const add = rows => installWorkProofObserver(host, { record: row => rows.push(row) }, { capabilities: caps });
  const first = add(rowsA); const second = add(rowsB);
  assert.equal(first.isInstalled(), false); assert.equal(second.isInstalled(), false);
  assert.equal(host.observe(ctx, { context }), 123);
  assert.deepEqual([rowsA, rowsB], [[], []]);
  first.dispose();
  assert.equal(second.isInstalled(), true);
  host.observe(ctx, { context });
  assert.deepEqual(rowsB, [record("recallCache")]);
  second.dispose(); assert.equal(host.observe, original);
});
