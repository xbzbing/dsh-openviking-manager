import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { FLOW_CONTRACT_FILES, WORK_PROOF_CONTRACT_FILES, verifySharedFlowSources, verifyWorkProofContract, verifyWorkProofSources } from "../../lib/openviking-flow-contract.js";

const base = new URL("../../node_modules/@openviking/dsh-memory-plugin/", import.meta.url);
const flow = "shared/flow/index.mjs", prompt = "shared/flow/prompt.mjs", capture = "shared/flow/capture.mjs", commit = "shared/flow/commit.mjs";
const files = Object.fromEntries(await Promise.all([...new Set([...FLOW_CONTRACT_FILES, ...WORK_PROOF_CONTRACT_FILES])].map(async name => [name, await readFile(new URL(name, base), "utf8")])));
const yes = { capture: true, commit: true, recall: true, skip: true };
const no = { capture: false, commit: false, recall: false, skip: false };

test("installed official module provides independently audited observer fields", () => {
  assert.deepEqual(verifyWorkProofSources(files), yes);
  assert.deepEqual(verifyWorkProofContract(new URL("index.mjs", base).href), yes);
  assert.deepEqual(verifyWorkProofContract("https://example.invalid/index.mjs"), no);
});
test("observer ABI drift disables statistics, never the shared-flow session gate", () => {
  for (const [before, after] of [["host.observe(ctx, ctx.outcome)", "host.observe(other, ctx.outcome)"], ["nativeSessionId: nativeId", "sourceSessionId: nativeId"]]) {
    const mutated = { ...files, [flow]: files[flow].replace(before, after) + "\nfunction decoy(){host.observe(ctx, ctx.outcome)}" };
    assert.notEqual(mutated[flow], files[flow]);
    assert.deepEqual(verifyWorkProofSources(mutated), no);
    assert.equal(verifySharedFlowSources(mutated).kind, "compatible");
  }
});
test("a missing, unparseable or lookalike outcome disables only its own capability", () => {
  for (const [module, before, after, expected] of [
    [prompt, "ctx.outcome.recall =", "ctx.other.recall =", { recall: false }],
    [flow, "ctx.outcome.skip = skip", "ctx.outcome.skip = false", { skip: false }],
    [capture, "queued: result.queued, failed: result.failed, held: unsettled };", "queued: result.failed, failed: result.failed, held: unsettled };", { capture: false }],
    [commit, "if (committed.ok) ctx.outcome.committed = true", "if (committed.pendingQueued) ctx.outcome.committed = true", { commit: false }],
  ]) {
    const changed = files[module].replace(before, after);
    assert.notEqual(changed, files[module]);
    assert.deepEqual(verifyWorkProofSources({ ...files, [module]: changed }), { ...yes, ...expected });
  }
  assert.deepEqual(verifyWorkProofSources({ ...files, [prompt]: "invalid {" }), { ...yes, recall: false });
  assert.deepEqual(verifyWorkProofSources({ ...files, [commit]: undefined }), { ...yes, commit: false });
});
