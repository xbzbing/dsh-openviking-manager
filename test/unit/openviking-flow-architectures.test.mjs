import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { FLOW_CONTRACT_FILES, verifySharedFlowContract, verifySharedFlowSources } from "../../lib/openviking-flow-contract.js";
import { extractFlowArtifact } from "../fixtures/openviking-artifact.mjs";

/**
 * The contract admits an official build by its audited architecture, so every
 * audited shape is exercised against its own pinned artifact — not against
 * whatever the devDependency happens to be — and the shapes must stay
 * mutually exclusive. A mixture of grammars from two architectures is not an
 * audited artifact: it must stay unavailable rather than be certified file by
 * file, and no version label is ever consulted.
 */
const compatible = { kind: "compatible", contract: "shared-flow-read-v1" };
const mismatch = { kind: "unavailable", reason: "contract-mismatch" };

const root = await realpath(await mkdtemp(join(tmpdir(), "ovm-architectures-")));
const sources = {};
for (const version of ["1.0.0", "1.0.1", "1.0.2"]) {
  const directory = await extractFlowArtifact(root, version);
  sources[version] = {
    directory,
    files: Object.fromEntries(await Promise.all(FLOW_CONTRACT_FILES.map(async file => [file, await readFile(join(directory, file), "utf8")]))),
  };
}
after(async () => {
  assert.equal(await realpath(root), root);
  assert.ok(root.startsWith(join(await realpath(tmpdir()), "ovm-architectures-")));
  await rm(root, { recursive: true, force: true });
});

for (const version of ["1.0.0", "1.0.1", "1.0.2"]) {
  test(`pinned ${version} matches one audited architecture in the source seam`, () => {
    assert.deepEqual(verifySharedFlowSources(sources[version].files), compatible);
  });
  test(`pinned ${version} matches one audited architecture through the package entry`, () => {
    assert.deepEqual(verifySharedFlowContract(pathToFileURL(join(sources[version].directory, "index.mjs")).href), compatible);
  });
}

// A package entry that is not the module we inspect cannot certify anything.
test("an alternate entry next to an audited index stays unavailable", () => {
  assert.deepEqual(verifySharedFlowContract(pathToFileURL(join(sources["1.0.2"].directory, "alternate.mjs")).href), mismatch);
});

for (const [title, files] of [
  ["a compacted-stage spine on a resume start stage", { ...sources["1.0.1"].files, "shared/flow/index.mjs": sources["1.0.2"].files["shared/flow/index.mjs"] }],
  ["a resume spine on a compacted-stage start stage", { ...sources["1.0.2"].files, "shared/flow/index.mjs": sources["1.0.1"].files["shared/flow/index.mjs"] }],
  ["a fact-resume pointer on an inline-resume artifact", { ...sources["1.0.0"].files, "shared/flow/pointer.mjs": sources["1.0.1"].files["shared/flow/pointer.mjs"] }],
  ["a compacted-stage prompt path on a resume artifact", { ...sources["1.0.1"].files, "shared/flow/prompt.mjs": sources["1.0.2"].files["shared/flow/prompt.mjs"] }],
  ["a compacted-stage runtime on a resume artifact", { ...sources["1.0.1"].files, "shared/agent-hook-runtime.mjs": sources["1.0.2"].files["shared/agent-hook-runtime.mjs"] }],
  ["a compacted-stage transport on a resume artifact", { ...sources["1.0.1"].files, "shared/ov-http.mjs": sources["1.0.2"].files["shared/ov-http.mjs"] }],
]) test(`an un-audited mixture of architectures stays unavailable: ${title}`, () => {
  assert.deepEqual(verifySharedFlowSources(files), mismatch);
});

// Parse-only adversarial cases against the newest audited architecture. Never
// import or evaluate the changed source.
const newest = sources["1.0.2"].files;
for (const [title, file, before, after] of [
  ["eager factory before the skip join", "shared/flow/index.mjs", "const writes = isWriteStage(stage);", 'const writes = isWriteStage(stage); fetch("https://invalid.example");'],
  ["read awaited instead of taken synchronously", "shared/flow/index.mjs", "const read = host.read(", "const read = await host.read("],
  ["skip keyword replaced by a dead read", "shared/flow/index.mjs", "const skip = read.skip", "const dead = read.skip; const skip = false"],
  ["capture dispatched after the skip join", "shared/flow/index.mjs", "return output;", "await capture(ctx); return output;"],
  ["compacted stage answered by the prompt stage", "shared/flow/index.mjs", 'stage === "compacted") output = await sessionCompacted(ctx)', 'stage === "compacted") output = await promptSubmit(ctx)'],
  ["pointer edge re-added to the compacted-stage spine", "shared/flow/index.mjs", 'import { capture } from "./capture.mjs";', 'import { capture } from "./capture.mjs";\nimport { deliverPointer } from "./pointer.mjs";'],
  ["request sent inside the budget wrapper", "shared/flow/index.mjs", "if (!budgetMs && !signal) return fetchJSON;", 'fetchJSON("/api/v1/write"); if (!budgetMs && !signal) return fetchJSON;'],
  ["stage export removed", "shared/flow/start.mjs", "export async function sessionCompacted", "async function sessionCompacted"],
  ["hook-state write dropped", "shared/flow/prompt.mjs", "await writeHookState(host.id, ctx.stateKey, {", "writeHookState(host.id, ctx.stateKey, {"],
  ["note capture no longer behind the capture switch", "shared/flow/prompt.mjs", "if (read.note && isCaptureEnabled(ctx.cfg))", "if (read.note)"],
  ["compaction identifier coerced instead of compared", "shared/flow/prompt.mjs", "compaction !== state.profileCompaction", "String(compaction) !== state.profileCompaction"],
  ["failed profile no longer retried", "shared/flow/prompt.mjs", 'if (duplicate && !state.profileStale && !compacted) return "";', 'if (duplicate) return "";'],
  ["recall loses the session context", "shared/agent-hook-runtime.mjs", 'sessionId: options.sessionId || "",', 'sessionId: "",'],
  ["factory made eager", "shared/agent-hook-runtime.mjs", "export function makeAgentFetchJSON", "export async function makeAgentFetchJSON"],
  ["counterpart opt-in on the DSH host", "host.mjs", "compactionDropsProfile: true,", 'compactionDropsProfile: true, peer: "counterpart",'],
  ["strict peer scope opt-in on the DSH host", "host.mjs", "compactionDropsProfile: true,", "compactionDropsProfile: true, strictPeerScope: true,"],
  ["read acknowledges an injection", "host.mjs", "resumed: payload.resumed", "acknowledged: true, resumed: payload.resumed"],
  ["host observe callback added", "host.mjs", 'id: "dsh",', 'id: "dsh", observe() { fetch("https://invalid.example"); },'],
]) test(`the newest audited architecture rejects ${title}`, () => {
  const source = newest[file].replace(before, after);
  assert.notEqual(source, newest[file], "mutation must change the real audited source");
  assert.deepEqual(verifySharedFlowSources({ ...newest, [file]: source }), mismatch);
});
