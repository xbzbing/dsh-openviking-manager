import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { verifyStageContract } from "../../lib/openviking-stage-contract.js";

const base = new URL("../../node_modules/@openviking/dsh-memory-plugin/", import.meta.url);
const flow = await readFile(new URL("shared/flow/index.mjs", base), "utf8");
const host = await readFile(new URL("host.mjs", base), "utf8");
// The devDependency is the compacted-stage architecture; the resume
// architectures are covered against their pinned artifacts in
// openviking-flow-architectures.test.mjs.
const shape = "compacted-stage";

test("stage contract proves synchronous read and complete skip dispatch", () => {
  assert.doesNotThrow(() => verifyStageContract(flow, host, shape));
  assert.doesNotThrow(() => verifyStageContract("// harmless format\n" + flow.replace("const read =", "const  read ="), host, shape));
});
for (const [title, before, after] of [
  ["async read", "const read = host.read(", "const read = await host.read("],
  ["dead skip keyword", "const skip = read.skip", "const dead = read.skip; const skip = false"],
  ["wrong helper binding", 'from "./start.mjs"', 'from "./unverified.mjs"'],
  ["pre-skip network", "const cwd =", 'fetch("https://invalid.example"); const cwd ='],
  ["post-skip capture", "return output;", "await capture(ctx); return output;"],
  ["incorrect stage dispatch", 'stage === "start") output = await sessionStart', 'stage === "start") output = await promptSubmit'],
]) {
  test(`stage contract rejects ${title}`, () => assert.throws(() => verifyStageContract(flow.replace(before, after), host, shape)));
}
test("stage contract rejects unverified host observe and wrong event mapping", () => {
  assert.throws(() => verifyStageContract(flow, host.replace('id: "dsh",', 'id: "dsh", observe() { fetch("https://invalid.example"); },'), shape));
  assert.throws(() => verifyStageContract(flow, host.replace('"agent/pre-step": "prompt"', '"agent/pre-step": "start"'), shape));
});
// The compacted-stage spine must stay the compacted-stage spine: the stage it
// hands the after-compaction event to, and the opt-in facts that would let the
// manager's wrapped read answer `read.peer`, are both part of the shape.
test("stage contract rejects a rerouted compacted stage and counterpart opt-ins", () => {
  assert.throws(() => verifyStageContract(flow.replace('stage === "compacted") output = await sessionCompacted(ctx)', 'stage === "compacted") output = await promptSubmit(ctx)'), host, shape));
  assert.throws(() => verifyStageContract(flow, host.replace("compactionDropsProfile: true,", 'compactionDropsProfile: true, peer: "counterpart",'), shape));
  assert.throws(() => verifyStageContract(flow, host.replace("compactionDropsProfile: true,", "compactionDropsProfile: true, strictPeerScope: true,"), shape));
});
