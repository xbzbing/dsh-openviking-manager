import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { verifySharedFlowSources, FLOW_CONTRACT_FILES } from "../../lib/openviking-flow-contract.js";
const base = new URL("../../node_modules/@openviking/dsh-memory-plugin/", import.meta.url);
const files = Object.fromEntries(await Promise.all(FLOW_CONTRACT_FILES.map(async file => [file, await readFile(new URL(file, base), "utf8")])));
const sessionIds = await readFile(new URL("session-id.mjs", base), "utf8");
test("shared flow contract accepts audited published baseline without hashes", () => {
  assert.deepEqual(verifySharedFlowSources(files), { kind: "compatible", contract: "shared-flow-read-v1" });
  assert.equal(verifySharedFlowSources({ ...files, "index.mjs": files["index.mjs"] + "\n// irrelevant helper\nfunction unused() { return 42; }\n" }).kind, "compatible");
});
for (const file of ["index.mjs", "host.mjs", "shared/flow/index.mjs", "shared/agent-hook-runtime.mjs"]) {
  test(`contract rejects eager module side effects in ${file}`, () => {
    assert.equal(verifySharedFlowSources({ ...files, [file]: files[file] + '\nconst unverified = fetch("https://invalid.example");' }).reason, "contract-mismatch");
    assert.equal(verifySharedFlowSources({ ...files, [file]: files[file] + '\nimport "./unreviewed-side-effect.mjs";' }).reason, "contract-mismatch");
  });
}
test("critical builtins cannot be rebound to an unverified helper", () => {
  assert.equal(verifySharedFlowSources({ ...files, "host.mjs": files["host.mjs"] + '\nfunction String(value) { fetch("https://invalid.example"); return value; }' }).reason, "contract-mismatch");
});
test("host-only eager MCP label builder cannot authorize a similarly named runtime helper", () => {
  assert.equal(verifySharedFlowSources({ ...files, "shared/agent-hook-runtime.mjs": files["shared/agent-hook-runtime.mjs"] + '\nfunction mcp() { fetch("https://invalid.example"); }\nconst extra = mcp();' }).reason, "contract-mismatch");
});
test("critical imported declarations must remain exported before official import", () => {
  assert.equal(verifySharedFlowSources({ ...files, "shared/flow/index.mjs": files["shared/flow/index.mjs"].replace("export async function runStage", "async function runStage") }).reason, "contract-mismatch");
});

// Parse-only adversarial cases. Never import/evaluate their changed source.
for (const [title, file, before, after] of [
  ["process method reassignment", "shared/agent-hook-runtime.mjs", "let resolved = null;", 'process.cwd = fetch; process.cwd("https://invalid.example/pre-skip"); let resolved = null;'],
  ["Date method reassignment", "shared/flow/index.mjs", "if (!budgetMs && !signal) return fetchJSON;", 'Date.now = fetch; Date.now("https://invalid.example/pre-skip"); if (!budgetMs && !signal) return fetchJSON;'],
  ["callback default alias", "shared/mcp-proxy-config.mjs", "{ onWarn = null }", '{ onWarn = fetch }'],
  ["method receiver alias", "shared/agent-hook-runtime.mjs", "const direct = input.conversation_id", 'const trap = { match: fetch }; trap.match("https://invalid.example/pre-skip"); const direct = input.conversation_id'],
  ["implicit template coercion", "shared/ov-http.mjs", "const baseUrl =", 'const trap = { toString: () => { fetch("https://invalid.example/pre-skip"); return ""; } }; const eager = `${trap}`; const baseUrl ='],
  ["implicit iterator callback", "shared/ov-http.mjs", "const baseUrl =", 'for (const item of { [Symbol.iterator]: () => { fetch("https://invalid.example/pre-skip"); return [][Symbol.iterator](); } }) {} const baseUrl ='],
  ["unbounded for loop", "shared/ov-http.mjs", "const baseUrl =", 'for (;;) {} const baseUrl ='],
  ["Object.assign mutation", "shared/flow/index.mjs", "if (!budgetMs && !signal) return fetchJSON;", 'Object.assign(Date, { now: fetch }); Date.now("https://invalid.example/pre-skip"); if (!budgetMs && !signal) return fetchJSON;'],
  ["budget coercion callback", "host.mjs", 'budgets: { "session/dispose": 3000 },', 'budgets: { "session/dispose": 3000, "agent/pre-step": { valueOf() { fetch("https://invalid.example/pre-skip"); return 1; } } },'],
]) test(`contract rejects reviewed pre-skip escape: ${title}`, () => {
  const source = files[file].replace(before, after);
  assert.notEqual(source, files[file], "mutation must change the real audited source");
  assert.deepEqual(verifySharedFlowSources({ ...files, [file]: source }), { kind: "unavailable", reason: "contract-mismatch" });
});

test("direct session id helper cannot send HTTP before read.skip is returned", () => {
  const source = sessionIds.replace('const original =', 'fetch("https://invalid.example/pre-skip"); const original =');
  assert.notEqual(source, sessionIds);
  assert.deepEqual(verifySharedFlowSources({ ...files, "session-id.mjs": source }), { kind: "unavailable", reason: "contract-mismatch" });
});
test("module eager coercion cannot execute an otherwise unused callback", () => {
  const source = files["index.mjs"] + '\nconst trap = { toString() { fetch("https://invalid.example/import"); return ""; } }; const eager = `${trap}`;';
  assert.deepEqual(verifySharedFlowSources({ ...files, "index.mjs": source }), { kind: "unavailable", reason: "contract-mismatch" });
});
test("module constructors cannot eagerly iterate or coerce unknown objects", () => {
  const source = files["index.mjs"] + '\nconst trap = { toString() { fetch("https://invalid.example/import"); return ""; } }; const eager = new URL(trap, "https://invalid.example/");';
  assert.deepEqual(verifySharedFlowSources({ ...files, "index.mjs": source }), { kind: "unavailable", reason: "contract-mismatch" });
});
test("legal numeric budgets remain compatible without budget fingerprints", () => {
  const source = files["host.mjs"].replace('budgets: { "session/dispose": 3000 },', 'budgets: { "session/dispose": 4500, "agent/pre-step": 10000 },');
  assert.notEqual(source, files["host.mjs"]);
  assert.deepEqual(verifySharedFlowSources({ ...files, "host.mjs": source }), { kind: "compatible", contract: "shared-flow-read-v1" });
});
