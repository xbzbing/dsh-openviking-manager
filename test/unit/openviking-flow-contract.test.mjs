import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { verifySharedFlowContract, verifySharedFlowSources, FLOW_CONTRACT_FILES } from "../../lib/openviking-flow-contract.js";

const base = new URL("../../node_modules/@openviking/dsh-memory-plugin/", import.meta.url);
const files = Object.fromEntries(await Promise.all(FLOW_CONTRACT_FILES.map(async file => [file, await readFile(new URL(file, base), "utf8")])));
const compatible = { kind: "compatible", contract: "shared-flow-read-v1" };
const mismatch = { kind: "unavailable", reason: "contract-mismatch" };

test("the installed official package matches the minimal shared-flow seam", () => {
  assert.deepEqual(verifySharedFlowSources(files), compatible);
  assert.deepEqual(verifySharedFlowContract(new URL("index.mjs", base).href), compatible);
  // The seam is three modules: unrelated modules are not part of it, so an
  // upstream update that only touches them cannot take the switch down.
  assert.deepEqual([...FLOW_CONTRACT_FILES], ["index.mjs", "host.mjs", "shared/flow/index.mjs"]);
});

test("the host default export must still carry a read function", () => {
  const source = files["host.mjs"].replace("  read(event, payload) {", "  readValue(event, payload) {");
  assert.notEqual(source, files["host.mjs"]);
  assert.deepEqual(verifySharedFlowSources({ ...files, "host.mjs": source }), mismatch);
});

test("the host default export must still be an object", () => {
  const source = files["host.mjs"].replace("export default dsh;", 'export default { name: "unverified" };');
  assert.notEqual(source, files["host.mjs"]);
  assert.deepEqual(verifySharedFlowSources({ ...files, "host.mjs": source }), mismatch);
});

test("a missing host module stays unavailable", () => {
  assert.deepEqual(verifySharedFlowSources({ ...files, "host.mjs": undefined }), mismatch);
});

test("the flow must call host.read, not a lookalike", () => {
  const source = files["shared/flow/index.mjs"].replace("const read = host.read(", "const read = other.read(");
  assert.notEqual(source, files["shared/flow/index.mjs"]);
  assert.deepEqual(verifySharedFlowSources({ ...files, "shared/flow/index.mjs": source }), mismatch);
});

test("a dead read.skip cannot leave the stage dispatch unguarded", () => {
  const source = files["shared/flow/index.mjs"].replace("const skip = read.skip", "const dead = read.skip; const skip = false");
  assert.notEqual(source, files["shared/flow/index.mjs"]);
  assert.deepEqual(verifySharedFlowSources({ ...files, "shared/flow/index.mjs": source }), mismatch);
});

test("negating the skip guard is not the same as blocking stages", () => {
  const source = files["shared/flow/index.mjs"].replace("if (skip) {", "if (!skip) {");
  assert.notEqual(source, files["shared/flow/index.mjs"]);
  assert.deepEqual(verifySharedFlowSources({ ...files, "shared/flow/index.mjs": source }), mismatch);
});

test("a work stage dispatched outside the skip guard stays unavailable", () => {
  const source = files["shared/flow/index.mjs"].replace("return output;", "capture(ctx); return output;");
  assert.notEqual(source, files["shared/flow/index.mjs"]);
  assert.deepEqual(verifySharedFlowSources({ ...files, "shared/flow/index.mjs": source }), mismatch);
});

test("the entry must still import and call runStage", () => {
  const renamedImport = files["index.mjs"].replace('import { runStage } from "./shared/flow/index.mjs";', 'import { runStage as runFlow } from "./shared/flow/index.mjs";');
  assert.notEqual(renamedImport, files["index.mjs"]);
  assert.deepEqual(verifySharedFlowSources({ ...files, "index.mjs": renamedImport }), mismatch);
  const noCall = files["index.mjs"].replaceAll("runStage(", "otherStage(");
  assert.notEqual(noCall, files["index.mjs"]);
  assert.deepEqual(verifySharedFlowSources({ ...files, "index.mjs": noCall }), mismatch);
});

test("the entry cannot reach around the skip join through a stage import", () => {
  const staticImport = files["index.mjs"] + '\nimport { capture } from "./shared/flow/capture.mjs";\n';
  assert.deepEqual(verifySharedFlowSources({ ...files, "index.mjs": staticImport }), mismatch);
  const dynamicImport = files["index.mjs"] + '\nawait import("./shared/flow/prompt.mjs");\n';
  assert.deepEqual(verifySharedFlowSources({ ...files, "index.mjs": dynamicImport }), mismatch);
  const directCall = files["index.mjs"] + '\ncapture({});\n';
  assert.deepEqual(verifySharedFlowSources({ ...files, "index.mjs": directCall }), mismatch);
  const namespaceImport = files["index.mjs"].replace('import { runStage } from "./shared/flow/index.mjs";', 'import * as flow from "./shared/flow/index.mjs";');
  assert.notEqual(namespaceImport, files["index.mjs"]);
  assert.deepEqual(verifySharedFlowSources({ ...files, "index.mjs": namespaceImport }), mismatch);
});

test("unrelated functions in either module remain outside the seam", () => {
  const host = files["host.mjs"] + '\n// harmless helper\nfunction unused() { return 42; }\n';
  const flow = files["shared/flow/index.mjs"] + '\n// harmless helper\nexport function unusedFlow() { return 42; }\n';
  assert.deepEqual(verifySharedFlowSources({ ...files, "host.mjs": host, "shared/flow/index.mjs": flow }), compatible);
});
