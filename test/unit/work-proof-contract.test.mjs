import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import {
  FLOW_CONTRACT_FILES,
  WORK_PROOF_CONTRACT_FILES,
  verifySharedFlowSources,
  verifyWorkProofContract,
  verifyWorkProofSources,
} from "../../lib/openviking-flow-contract.js";

const base = new URL("../../node_modules/@openviking/dsh-memory-plugin/", import.meta.url);
const FLOW = "shared/flow/index.mjs";
const PROMPT = "shared/flow/prompt.mjs";
const [flow, prompt] = await Promise.all([
  readFile(new URL(FLOW, base), "utf8"),
  readFile(new URL(PROMPT, base), "utf8"),
]);
const sharedFiles = Object.fromEntries(await Promise.all(FLOW_CONTRACT_FILES.map(async (file) => [file, await readFile(new URL(file, base), "utf8")])));
const files = { [FLOW]: flow, [PROMPT]: prompt };
const compatible = { kind: "compatible", contract: "shared-flow-read-v1" };

test("the installed official package exposes the work-proof observer", () => {
  assert.equal(verifyWorkProofSources(files), true);
  assert.equal(verifyWorkProofContract(new URL("index.mjs", base).href), true);
  assert.deepEqual([...WORK_PROOF_CONTRACT_FILES], [FLOW, PROMPT]);
  assert.deepEqual([...FLOW_CONTRACT_FILES], ["index.mjs", "host.mjs", FLOW], "the capability probe stays out of the gate contract");
});

test("removing host.observe hides recall statistics without disabling the session gate", () => {
  const mutated = flow.replace("host.observe(ctx, ctx.outcome)", "host.observer(ctx, ctx.outcome)");
  assert.notEqual(mutated, flow);
  assert.equal(verifyWorkProofSources({ ...files, [FLOW]: mutated }), false);
  assert.deepEqual(verifySharedFlowSources({ ...sharedFiles, [FLOW]: mutated }), compatible, "the gate contract does not depend on recall observation");
});

test("removing the prompt recall outcome hides recall statistics", () => {
  const mutated = prompt.replace("ctx.outcome.recall =", "ctx.review.recall =");
  assert.notEqual(mutated, prompt);
  assert.equal(verifyWorkProofSources({ ...files, [PROMPT]: mutated }), false);
  assert.deepEqual(verifySharedFlowSources(sharedFiles), compatible);
});

test("a missing or unparseable work-proof module is unavailable without throwing", () => {
  assert.equal(verifyWorkProofSources({ ...files, [FLOW]: undefined }), false);
  assert.equal(verifyWorkProofSources({ ...files, [PROMPT]: undefined }), false);
  assert.equal(verifyWorkProofSources({ ...files, [FLOW]: "not javascript {" }), false);
  assert.equal(verifyWorkProofSources({ ...files, [PROMPT]: "not javascript {" }), false);
  assert.equal(verifyWorkProofContract("https://example.invalid/index.mjs"), false);
});

test("a lookalike observe call outside runStage is not capability evidence", () => {
  const withoutObserve = flow.replace("host.observe(ctx, ctx.outcome)", "host.observer(ctx, ctx.outcome)");
  const decoy = `${withoutObserve}\nfunction elsewhere() { host.observe(ctx, ctx.outcome); }\n`;
  assert.equal(verifyWorkProofSources({ ...files, [FLOW]: decoy }), false);
});

test("observe must receive the same runStage context and outcome, not lookalike arguments", () => {
  const otherArgs = flow.replace("host.observe(ctx, ctx.outcome)", "host.observe({}, { recall: {} })");
  assert.notEqual(otherArgs, flow);
  assert.equal(verifyWorkProofSources({ ...files, [FLOW]: otherArgs }), false);
});

test("a recall assignment outside promptSubmit is not evidence for the prompt stage", () => {
  const without = prompt.replace("ctx.outcome.recall =", "ctx.review.recall =");
  const decoy = `${without}\nfunction elsewhere(ctx) { ctx.outcome.recall = {}; }\n`;
  assert.notEqual(without, prompt);
  assert.equal(verifyWorkProofSources({ ...files, [PROMPT]: decoy }), false);
});
