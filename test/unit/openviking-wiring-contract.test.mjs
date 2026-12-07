import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { verifyWiringContract } from "../../lib/openviking-wiring-contract.js";
const base = new URL("../../node_modules/@openviking/dsh-memory-plugin/", import.meta.url);
const [index, host, decode] = await Promise.all(["index.mjs", "host.mjs", "decode.mjs"].map(file => readFile(new URL(file, base), "utf8")));
test("wiring contract proves imported host identity and lifecycle/prepend dispatch", () => assert.doesNotThrow(() => verifyWiringContract(index, host, decode)));
for (const [before, after] of [
  ['from "./host.mjs"', 'from "./other-host.mjs"'],
  ['runStage(host, event, payload', 'runStage({}, event, payload'],
  ['run("agent/created", agent.session', 'run("agent/pre-step", agent.session'],
  ['{ prepend: true }', '{ prepend: false }'],
  ['session_id: session?.id', 'session_id: session?.header?.cwd'],
  ['"compaction/start" ? "compaction/start"', '"compaction/start" ? "session/event"'],
]) test(`wiring contract rejects ${before}`, () => assert.throws(() => verifyWiringContract(index.replace(before, after), host, decode)));
test("plugin-kind identity cannot change independently of message source", () => assert.throws(() => verifyWiringContract(index, host, decode.replace('`plugin:${OPENVIKING_PLUGIN_SOURCE}`', '"plugin"'))));
