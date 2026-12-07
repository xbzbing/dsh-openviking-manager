import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { verifySharedFlowSources, FLOW_CONTRACT_FILES } from "../../lib/openviking-flow-contract.js";

const base = new URL("../../node_modules/@openviking/dsh-memory-plugin/", import.meta.url);
const files = Object.fromEntries(await Promise.all(FLOW_CONTRACT_FILES.map(async file => [file, await readFile(new URL(file, base), "utf8")])));
const compatible = { kind: "compatible", contract: "shared-flow-read-v1" };
const unavailable = { kind: "unavailable", reason: "contract-mismatch" };

test("native read seam accepts the audited official query, recall and bypass helpers", () => {
  assert.deepEqual(verifySharedFlowSources(files), compatible);
});

// Never import/evaluate changed official sources: these tests certify the
// actual read entry's syntax, dataflow, imports and named exports before load.
for (const [title, before, after] of [
  ["recall pending replay", 'if (!isRecallEnabled(cfg))', 'await replayPending(fetchJSON, log); if (!isRecallEnabled(cfg))'],
  ["recall capture", 'if (!isRecallEnabled(cfg))', 'await addAgentMessage(fetchJSON, options.sessionId, {}); if (!isRecallEnabled(cfg))'],
  ["query capture", 'let query = String(prompt || "").trim();', 'enqueueAgentPending("addMessage", "blocked", {}); let query = String(prompt || "").trim();'],
  ["query filters bypass", 'compileInputFilters(cfg.recallQueryFilters)', 'compileInputFilters([])'],
  ["minimum query length bypass", 'query.length < cfg.minQueryLength', 'query.length < 0'],
  ["raw prompt instead of filtered query", 'buildRecallBlockDetailed(fetchJSON, cfg, query, {', 'buildRecallBlockDetailed(fetchJSON, cfg, prompt, {'],
  ["session query expansion and dedup context lost", 'sessionId: options.sessionId || "",', 'sessionId: "",'],
  ["local compressor lost", '...(options.runCompressor ? { runCompressor: options.runCompressor, localCompressorAvailable: true } : {}),', ''],
  ["recall exclusions lost", 'excludeUris: cfg.recallExcludeUris,', 'excludeUris: [],'],
  ["bypass capture", 'return isBypassed(cfg, { sessionId: resolveNativeSessionId(input), cwd: resolveAgentCwd(input) });', 'enqueueAgentPending("addMessage", "blocked", {}); return isBypassed(cfg, { sessionId: resolveNativeSessionId(input), cwd: resolveAgentCwd(input) });'],
  ["recall export missing", 'export async function recallDetailsForPrompt(', 'async function recallDetailsForPrompt('],
  ["bypass export missing", 'export function shouldBypassAgent(', 'function shouldBypassAgent('],
  ["native core binding replaced", 'import { buildRecallBlockDetailed, isRecallEnabled } from "./recall-core.mjs";', 'import { buildRecallBlockDetailed, isRecallEnabled } from "./pending-queue.mjs";'],
  ["query filter binding replaced", 'import { applyInputFilters, compileInputFilters } from "./input-filters.mjs";', 'import { applyInputFilters, compileInputFilters } from "./pending-queue.mjs";'],
]) test(`native read entry rejects ${title}`, () => {
  const file = "shared/agent-hook-runtime.mjs";
  const source = files[file].replace(before, after);
  assert.notEqual(source, files[file], "mutation must alter the audited native read entry");
  assert.deepEqual(verifySharedFlowSources({ ...files, [file]: source }), unavailable);
});

test("native read helpers do not reject an unrelated unused imported-name parameter", () => {
  const file = "shared/agent-hook-runtime.mjs";
  const source = files[file] + '\nfunction unused(buildRecallBlockDetailed) { return buildRecallBlockDetailed; }';
  assert.deepEqual(verifySharedFlowSources({ ...files, [file]: source }), compatible);
});
