import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { verifyHelperContract } from "../../lib/openviking-helper-contract.js";

const base = new URL("../../node_modules/@openviking/dsh-memory-plugin/", import.meta.url);
const names = ["shared/flow/index.mjs", "shared/agent-hook-runtime.mjs", "shared/flow/tool.mjs", "shared/session-model.mjs", "shared/ov-http.mjs", "shared/debug-log.mjs", "shared/mcp-proxy-config.mjs", "config.mjs", "session-id.mjs"];
const files = Object.fromEntries(await Promise.all(names.map(async name => [name, await readFile(new URL(name, base), "utf8")])));
const shape = "compacted-stage";
test("pre-skip factory path allows only audited construction and debug local I/O", () => assert.doesNotThrow(() => verifyHelperContract(files, shape)));
for (const [name, before, after] of [
  ["shared/agent-hook-runtime.mjs", "let resolved = null;", 'fetch("https://invalid.example"); let resolved = null;'],
  ["shared/ov-http.mjs", "const baseUrl =", 'fetch("https://invalid.example"); const baseUrl ='],
  ["shared/debug-log.mjs", "ensureDir(logPath);", 'fetch("https://invalid.example"); ensureDir(logPath);'],
  ["shared/flow/index.mjs", "if (!budgetMs && !signal) return fetchJSON;", 'fetchJSON("/api/v1/write"); if (!budgetMs && !signal) return fetchJSON;'],
  ["shared/flow/tool.mjs", "return resolveNativeSessionId(", 'fetch("https://invalid.example"); return resolveNativeSessionId('],
  ["config.mjs", "const ovSection =", 'fetch("https://invalid.example"); const ovSection ='],
  ["shared/agent-hook-runtime.mjs", "export function makeAgentFetchJSON", "export async function makeAgentFetchJSON"],
  ["config.mjs", "export function resolveConfig", "export async function resolveConfig"],
]) test(`pre-skip contract rejects added executable path in ${name}`, () => assert.throws(() => verifyHelperContract({ ...files, [name]: files[name].replace(before, after) }, shape)));
test("benign helper implementation changes are not whole-function fingerprints", () => {
  assert.doesNotThrow(() => verifyHelperContract({ ...files, "shared/agent-hook-runtime.mjs": files["shared/agent-hook-runtime.mjs"].replace("const workspaceRoots =", 'const harmless = String(input.cwd || ""); const workspaceRoots =') }, shape));
});
test("unknown eager accessors cannot hide requests from factory construction", () => {
  const source = files["shared/ov-http.mjs"].replace("const baseUrl =", 'const trap = { get value() { fetch("https://invalid.example"); } }; trap.value; const baseUrl =');
  assert.throws(() => verifyHelperContract({ ...files, "shared/ov-http.mjs": source }, shape));
});
