import assert from "node:assert/strict";
import test from "node:test";
import {
  RECALL_CONTEXT_MARKER,
  installWorkProofObserver,
  recallOutcomeOf,
} from "../../lib/work-proof-observer.js";
import { workProofSourceIdOfConnection } from "../../lib/work-proof-source.js";

const cfg = { baseUrl: "http://ov.example:1933/", account: "acct", user: "alice" };
const sourceId = workProofSourceIdOfConnection({ url: cfg.baseUrl, account: cfg.account, user: cfg.user });
const ctx = { sessionId: "dsh-session-a", stage: "prompt", cfg };
const hit = { sessionId: "dsh-session-a", sourceId, recall: "hit" };

test("classifies generated recall outcomes from the official observer fields", () => {
  assert.deepEqual(recallOutcomeOf(ctx, { recall: { stage: "server_assembled", contentCount: 1 } }), hit);
  assert.deepEqual(recallOutcomeOf(ctx, { recall: { stage: "ranked", contentCount: 3 } }), hit);
  assert.deepEqual(recallOutcomeOf(ctx, { recall: { stage: "server_assembled", contentCount: 0 } }), hit);
  assert.deepEqual(recallOutcomeOf(ctx, { recall: { stage: "ranked", contentCount: 0 } }), hit);
  assert.deepEqual(recallOutcomeOf(ctx, { recall: { stage: "no_results", contentCount: 0 } }), { ...hit, recall: "miss" });
  assert.deepEqual(recallOutcomeOf(ctx, { recall: { stage: "filtered_out", contentCount: 0 } }), { ...hit, recall: "miss" });
  assert.deepEqual(recallOutcomeOf(ctx, { recall: { stage: "request_rejected", contentCount: 0 } }), { ...hit, recall: "error" });
  assert.deepEqual(recallOutcomeOf(ctx, { recall: { stage: "error", contentCount: 0 } }), { ...hit, recall: "error" });
  assert.deepEqual(recallOutcomeOf(ctx, { recall: { stage: "ranked", error: "timeout", contentCount: 0 } }), { ...hit, recall: "error" });
});

test("the metric is generation: a generated block remains counted after cancellation or an off switch", () => {
  const aborted = { ...ctx, payload: { signal: AbortSignal.abort() }, cfg: { ...cfg, enabled: false } };
  assert.deepEqual(recallOutcomeOf(aborted, { recall: { stage: "ranked", contentCount: 2 } }), hit);
});

test("deliberate non-attempts, unsourced events and unrelated stages are not counted", () => {
  assert.equal(recallOutcomeOf(ctx, { recall: { stage: "disabled" } }), undefined);
  assert.equal(recallOutcomeOf(ctx, { recall: { stage: "no_query" } }), undefined);
  assert.equal(recallOutcomeOf(ctx, { recall: { stage: "something-new" } }), undefined);
  assert.equal(recallOutcomeOf(ctx, { skip: "openviking-manager-disabled" }), undefined);
  assert.equal(recallOutcomeOf(ctx, { capture: { sent: 2, queued: 0, failed: 0, held: 0 } }), undefined);
  assert.equal(recallOutcomeOf(ctx, { committed: true }), undefined);
  assert.equal(recallOutcomeOf({ ...ctx, stage: "start" }, { context: `<openviking-context source="session-start">profile only</openviking-context>` }), undefined);
  assert.equal(recallOutcomeOf({ sessionId: "dsh-session-a" }, { recall: { stage: "ranked", contentCount: 1 } }), undefined, "without official cfg there is no source identity");
  assert.equal(recallOutcomeOf({ ...ctx, cfg: { baseUrl: "" } }, { recall: { stage: "ranked", contentCount: 1 } }), undefined);
  assert.equal(recallOutcomeOf({ ...ctx, sessionId: "" }, { recall: { stage: "ranked", contentCount: 1 } }), undefined);
  assert.equal(recallOutcomeOf({ ...ctx, sessionId: "x".repeat(513) }, { recall: { stage: "ranked", contentCount: 1 } }), undefined);
  assert.equal(recallOutcomeOf(null, { recall: { stage: "ranked", contentCount: 1 } }), undefined);
});

test("a cached generated recall block without a fresh recall result still counts as a hit", () => {
  const context = `<openviking-context>\n${RECALL_CONTEXT_MARKER}\n- memory one\n</openviking-context>`;
  assert.deepEqual(recallOutcomeOf(ctx, { context }), hit);
  assert.deepEqual(
    recallOutcomeOf(ctx, { recall: { stage: "no_results", contentCount: 0 }, context: "<openviking-context source=\"session-start\">profile</openviking-context>" }),
    { ...hit, recall: "miss" },
    "a fresh recall outcome wins over the generated-context fallback",
  );
  assert.equal(recallOutcomeOf({ ...ctx, stage: undefined }, { context }), undefined);
  assert.equal(recallOutcomeOf({ ...ctx, stage: "start" }, { context }), undefined);
  assert.equal(
    recallOutcomeOf(ctx, { context: `<openviking-context source="session-start">\n${RECALL_CONTEXT_MARKER}\n</openviking-context>` }),
    undefined,
    "a sourced context block is not the recall-core template",
  );
  assert.equal(
    recallOutcomeOf(ctx, { context: `<openviking-context>\nA profile quoting ${RECALL_CONTEXT_MARKER}\n</openviking-context>` }),
    undefined,
  );
});

test("installs on the shared host, checks active ownership and restores exactly its own slot", () => {
  const calls = [];
  const host = { read: () => ({}), observe: (c, o) => { calls.push(["previous", c, o]); return "previous-result"; } };
  const original = host.observe;
  const recorded = [];
  let active = true;
  const observer = installWorkProofObserver(host, { record: (observation) => recorded.push(observation) }, { isActive: () => active });
  assert.notEqual(host.observe, original);
  assert.equal(observer.isInstalled(), true);
  assert.equal(host.observe(ctx, { recall: { stage: "ranked", contentCount: 1 } }), "previous-result");
  assert.deepEqual(calls.map((entry) => entry[0]), ["previous"]);
  assert.deepEqual(recorded, [hit], "the previous observer's answer and arguments are preserved");
  active = false;
  host.observe(ctx, { recall: { stage: "ranked", contentCount: 1 } });
  assert.equal(recorded.length, 1, "a pending or replaced official instance records nothing");
  active = true;
  observer.dispose();
  assert.equal(observer.isInstalled(), false);
  assert.equal(host.observe, original);
  host.observe(ctx, { recall: { stage: "ranked", contentCount: 1 } });
  assert.equal(recorded.length, 1);
  assert.equal(calls.length, 3);
});

test("removes its property when there was no observer, and never overwrites a later replacement", () => {
  const host = { read: () => ({}) };
  const observer = installWorkProofObserver(host, { record() {} });
  assert.equal(typeof host.observe, "function");
  observer.dispose();
  assert.equal("observe" in host, false);
  assert.equal(observer.isInstalled(), false);

  const host2 = { read: () => ({}) };
  const observer2 = installWorkProofObserver(host2, { record() {} });
  const replacement = () => "later";
  host2.observe = replacement;
  assert.equal(observer2.isInstalled(), false, "a later writer means the manager no longer owns observation");
  observer2.dispose();
  assert.equal(host2.observe, replacement);
});

test("a throwing recorder or activity probe never breaks the flow or the chained observer", () => {
  let chained = 0;
  const host = { read: () => ({}), observe: () => { chained += 1; } };
  const observer = installWorkProofObserver(host, { record() { throw new Error("disk full"); } });
  assert.doesNotThrow(() => host.observe(ctx, { recall: { stage: "ranked", contentCount: 1 } }));
  assert.equal(chained, 1);
  observer.dispose();
  const observer2 = installWorkProofObserver(host, { record() {} }, { isActive: () => { throw new Error("gate gone"); } });
  assert.doesNotThrow(() => host.observe(ctx, { recall: { stage: "ranked", contentCount: 1 } }));
  assert.equal(chained, 2);
  observer2.dispose();
});
