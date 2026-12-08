import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { verifyProfileContract } from "../../lib/openviking-profile-contract.js";
const base = new URL("../../node_modules/@openviking/dsh-memory-plugin/", import.meta.url);
const names = ["shared/flow/prompt.mjs", "shared/flow/start.mjs", "shared/flow/pointer.mjs", "shared/agent-hook-runtime.mjs", "shared/capture-utils.mjs"];
const files = Object.fromEntries(await Promise.all(names.map(async name => [name, await readFile(new URL(name, base), "utf8")])));
const shape = "compacted-stage";
test("profile contract proves opaque compaction equality and failure retry", () => assert.doesNotThrow(() => verifyProfileContract(files, shape)));
for (const [name, before, after] of [
  ["shared/flow/prompt.mjs", "compaction !== state.profileCompaction", "String(compaction) !== state.profileCompaction"],
  ["shared/flow/prompt.mjs", "profileCompaction: compaction", "profileCompaction: Date.now()"],
  ["shared/flow/prompt.mjs", "profileStale = false;", "profileStale = false; await appendNote(stateFile, compaction, now);"],
  ["shared/flow/prompt.mjs", "read.note && isCaptureEnabled(ctx.cfg)", "read.note"],
  ["shared/flow/start.mjs", 'return contextBlock("session-start", await profile(ctx, ctx.cfg, options));', 'await replayAgentPending(ctx.fetchJSON); return contextBlock("session-start", await profile(ctx, ctx.cfg, options));'],
  ["shared/flow/pointer.mjs", "profileStale: true", "profileStale: false"],
]) test(`profile contract rejects ${before}`, () => assert.throws(() => verifyProfileContract({ ...files, [name]: files[name].replace(before, after) }, shape)));
