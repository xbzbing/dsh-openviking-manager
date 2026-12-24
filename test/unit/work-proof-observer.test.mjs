import assert from "node:assert/strict";
import test from "node:test";
import {
  RECALL_CONTEXT_MARKER,
  installWorkProofObserver,
  recallOutcomeOf,
} from "../../lib/work-proof-observer.js";

const ctx = { sessionId: "dsh-session-a" };

test("classifies recall outcomes from the official observer fields", () => {
  assert.deepEqual(recallOutcomeOf(ctx, { recall: { stage: "server_assembled", contentCount: 1 } }), { sessionId: "dsh-session-a", recall: "hit" });
  assert.deepEqual(recallOutcomeOf(ctx, { recall: { stage: "ranked", contentCount: 3 } }), { sessionId: "dsh-session-a", recall: "hit" });
  assert.deepEqual(recallOutcomeOf(ctx, { recall: { stage: "server_assembled", contentCount: 0 } }), { sessionId: "dsh-session-a", recall: "hit" });
  assert.deepEqual(recallOutcomeOf(ctx, { recall: { stage: "ranked", contentCount: 0 } }), { sessionId: "dsh-session-a", recall: "hit" });
  assert.deepEqual(recallOutcomeOf(ctx, { recall: { stage: "no_results", contentCount: 0 } }), { sessionId: "dsh-session-a", recall: "miss" });
  assert.deepEqual(recallOutcomeOf(ctx, { recall: { stage: "filtered_out", contentCount: 0 } }), { sessionId: "dsh-session-a", recall: "miss" });
  assert.deepEqual(recallOutcomeOf(ctx, { recall: { stage: "request_rejected", contentCount: 0 } }), { sessionId: "dsh-session-a", recall: "error" });
  assert.deepEqual(recallOutcomeOf(ctx, { recall: { stage: "error", contentCount: 0 } }), { sessionId: "dsh-session-a", recall: "error" });
  assert.deepEqual(recallOutcomeOf(ctx, { recall: { stage: "ranked", error: "timeout", contentCount: 0 } }), { sessionId: "dsh-session-a", recall: "error" });
});

test("deliberate non-attempts and unrelated stages are not counted", () => {
  assert.equal(recallOutcomeOf(ctx, { recall: { stage: "disabled" } }), undefined);
  assert.equal(recallOutcomeOf(ctx, { recall: { stage: "no_query" } }), undefined);
  assert.equal(recallOutcomeOf(ctx, { recall: { stage: "something-new" } }), undefined);
  assert.equal(recallOutcomeOf(ctx, { skip: "openviking-manager-disabled" }), undefined);
  assert.equal(recallOutcomeOf(ctx, { capture: { sent: 2, queued: 0, failed: 0, held: 0 } }), undefined);
  assert.equal(recallOutcomeOf(ctx, { committed: true }), undefined);
  assert.equal(recallOutcomeOf(ctx, { context: "<openviking-context source=\"session-start\">profile only</openviking-context>" }), undefined);
  assert.equal(recallOutcomeOf({}, { recall: { stage: "ranked", contentCount: 1 } }), undefined);
  assert.equal(recallOutcomeOf({ sessionId: "" }, { recall: { stage: "ranked", contentCount: 1 } }), undefined);
  assert.equal(recallOutcomeOf({ sessionId: "x".repeat(513) }, { recall: { stage: "ranked", contentCount: 1 } }), undefined);
  assert.equal(recallOutcomeOf(null, { recall: { stage: "ranked", contentCount: 1 } }), undefined);
});

test("a cached recall block delivered without a fresh recall result still counts as a hit", () => {
  const prompt = { sessionId: "dsh-session-a", stage: "prompt" };
  const context = `<openviking-context>\n${RECALL_CONTEXT_MARKER}\n- memory one\n</openviking-context>`;
  assert.deepEqual(recallOutcomeOf(prompt, { context }), { sessionId: "dsh-session-a", recall: "hit" });
  assert.deepEqual(
    recallOutcomeOf(prompt, { recall: { stage: "no_results", contentCount: 0 }, context: "<openviking-context source=\"session-start\">profile</openviking-context>" }),
    { sessionId: "dsh-session-a", recall: "miss" },
    "a fresh recall outcome wins over the injected-context fallback",
  );
  assert.equal(recallOutcomeOf({ sessionId: "dsh-session-a" }, { context }), undefined, "without the prompt stage the block is not proven to be a recall");
  assert.equal(recallOutcomeOf({ sessionId: "dsh-session-a", stage: "start" }, { context }), undefined, "a start-stage profile quoting the sentence is not a recall");
  assert.equal(
    recallOutcomeOf(prompt, { context: `<openviking-context source="session-start">\n${RECALL_CONTEXT_MARKER}\n</openviking-context>` }),
    undefined,
    "a sourced context block is not the recall-core template",
  );
  assert.equal(
    recallOutcomeOf(prompt, { context: `<openviking-context>\nA profile quoting ${RECALL_CONTEXT_MARKER}\n</openviking-context>` }),
    undefined,
    "the marker must open the recall-core template, not merely appear somewhere",
  );
});

test("installs on the shared host, chains an existing observer and restores exactly its own slot", () => {
  const calls = [];
  const host = { read: () => ({}), observe: (c, o) => { calls.push(["previous", c, o]); return "previous-result"; } };
  const original = host.observe;
  const recorded = [];
  const dispose = installWorkProofObserver(host, { record: (observation) => recorded.push(observation) });
  assert.notEqual(host.observe, original);
  const result = host.observe(ctx, { recall: { stage: "ranked", contentCount: 1 } });
  assert.equal(result, "previous-result", "the previous observer's answer is preserved");
  assert.deepEqual(calls.map((entry) => entry[0]), ["previous"]);
  assert.deepEqual(recorded, [{ sessionId: "dsh-session-a", recall: "hit" }]);
  dispose();
  assert.equal(host.observe, original);
  host.observe(ctx, { recall: { stage: "ranked", contentCount: 1 } });
  assert.deepEqual(recorded.length, 1, "an uninstalled observer records nothing");
  assert.equal(calls.length, 2, "the original observer still runs after disposal");
});

test("removes its property when there was no observer, and never overwrites a later replacement", () => {
  const host = { read: () => ({}) };
  const dispose = installWorkProofObserver(host, { record() {} });
  assert.equal(typeof host.observe, "function");
  dispose();
  assert.equal("observe" in host, false);

  const host2 = { read: () => ({}) };
  const dispose2 = installWorkProofObserver(host2, { record() {} });
  const replacement = () => "later";
  host2.observe = replacement;
  dispose2();
  assert.equal(host2.observe, replacement, "dispose must not restore over another owner's observer");
});

test("a throwing recorder never breaks the flow or the chained observer", () => {
  let chained = 0;
  const host = { read: () => ({}), observe: () => { chained += 1; } };
  const dispose = installWorkProofObserver(host, { record() { throw new Error("disk full"); } });
  assert.doesNotThrow(() => host.observe(ctx, { recall: { stage: "ranked", contentCount: 1 } }));
  assert.equal(chained, 1);
  dispose();
});
