import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { FLOW_CONTRACT_FILES, verifySharedFlowContract, verifySharedFlowSources } from "../../lib/openviking-flow-contract.js";
import { extractFlowArtifact } from "../fixtures/openviking-artifact.mjs";

/**
 * The seam is unchanged across the published shared-flow releases: every
 * pinned artifact must route events through `runStage`, expose a `read`
 * function and consume `read.skip` before the stage dispatch. The contract
 * deliberately ignores the release number.
 */
const compatible = { kind: "compatible", contract: "shared-flow-read-v1" };
const mismatch = { kind: "unavailable", reason: "contract-mismatch" };
const VERSIONS = ["1.0.0", "1.0.1", "1.0.2", "1.0.8", "1.0.12"];

const root = await realpath(await mkdtemp(join(tmpdir(), "ovm-architectures-")));
const sources = {};
for (const version of VERSIONS) {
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

for (const version of VERSIONS) {
  test(`pinned ${version} matches the minimal seam in the source view`, () => {
    assert.deepEqual(verifySharedFlowSources(sources[version].files), compatible);
  });
  test(`pinned ${version} matches the minimal seam through the package entry`, () => {
    assert.deepEqual(verifySharedFlowContract(pathToFileURL(join(sources[version].directory, "index.mjs")).href), compatible);
  });
  test(`pinned ${version} loses the switch when host.read disappears`, () => {
    const host = sources[version].files["host.mjs"].replace("  read(event, payload) {", "  readValue(event, payload) {");
    assert.notEqual(host, sources[version].files["host.mjs"]);
    assert.deepEqual(verifySharedFlowSources({ ...sources[version].files, "host.mjs": host }), mismatch);
  });
  test(`pinned ${version} loses the switch when read.skip stops gating stages`, () => {
    const flow = sources[version].files["shared/flow/index.mjs"].replace("const skip = read.skip", "const dead = read.skip; const skip = false");
    assert.notEqual(flow, sources[version].files["shared/flow/index.mjs"]);
    assert.deepEqual(verifySharedFlowSources({ ...sources[version].files, "shared/flow/index.mjs": flow }), mismatch);
  });
  test(`pinned ${version} loses the switch when the entry stops calling runStage`, () => {
    const entry = sources[version].files["index.mjs"].replaceAll("runStage(", "otherStage(");
    assert.notEqual(entry, sources[version].files["index.mjs"]);
    assert.deepEqual(verifySharedFlowSources({ ...sources[version].files, "index.mjs": entry }), mismatch);
  });
}

// A package entry that is not the module we inspect cannot certify anything.
test("an alternate entry next to an audited index stays unavailable", () => {
  assert.deepEqual(verifySharedFlowContract(pathToFileURL(join(sources["1.0.2"].directory, "alternate.mjs")).href), mismatch);
});
