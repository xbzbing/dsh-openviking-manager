import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { verifySharedFlowSources, FLOW_CONTRACT_FILES } from "../../lib/openviking-flow-contract.js";
import { parseModule, declaration, expression, same, walk } from "../../lib/openviking-contract-ast.js";
import { scopeIdentityGuard } from "../../lib/openviking-scope-contract.js";

const base = new URL("../../node_modules/@openviking/dsh-memory-plugin/", import.meta.url);
const files = Object.fromEntries(await Promise.all(FLOW_CONTRACT_FILES.map(async file => [file, await readFile(new URL(file, base), "utf8")])));
const runtime = files["shared/agent-hook-runtime.mjs"];
const loggerReturn = 'return createLogger(`${clientId}:${hookName}`, cfg);';
const incompatible = { kind: "unavailable", reason: "contract-mismatch" };

test("published shared-flow baseline remains compatible with lexical identity checks", () => {
  assert.deepEqual(verifySharedFlowSources(files), { kind: "compatible", contract: "shared-flow-read-v1" });
});
for (const [title, code] of [
  ["catch parameter", "try { throw replayPending; } catch (createLogger) { createLogger(cfg); }"],
  ["catch object destructuring", "try { throw { createLogger: replayPending }; } catch ({ createLogger }) { createLogger(cfg); }"],
  ["catch array destructuring", "try { throw [replayPending]; } catch ([createLogger]) { createLogger(cfg); }"],
  ["block let", "{ let createLogger = replayPending; createLogger(cfg); }"],
  ["block const", "{ const { createLogger } = { createLogger: replayPending }; createLogger(cfg); }"],
  ["function var", "var createLogger = replayPending; createLogger(cfg);"],
  ["hoisted block var", "createLogger(cfg); { var createLogger = replayPending; }"],
  ["local function rewrite", "try { throw replayPending; } catch (createLogger) { createLogger = replayPending; createLogger(cfg); }"],
  ["implicit template callable member", 'const trap = { toString: process.exit }; const eager = `${trap}`;'],
  ["implicit unary callable member", 'const trap = { valueOf: process.exit }; const eager = +trap;'],
  ["implicit computed property key", 'const trap = { toString: process.exit }; const eager = cfg[trap];'],
  ["implicit array iterator member", 'const trap = { next: process.exit }; const [value] = trap;'],
  ["implicit object spread accessor origin", 'const trap = process; const eager = { ...trap };'],
  ["implicit call spread iterator origin", 'createLogger(...cfg);'],
  ["explicit coercion callable member", 'const trap = { toString: process.exit }; String(trap);'],
]) test(`pre-skip logger cannot execute an imported-name lookalike: ${title}`, () => {
  const source = runtime.replace(loggerReturn, `${code} ${loggerReturn}`);
  assert.notEqual(source, runtime, "mutation must alter the official factory");
  assert.deepEqual(verifySharedFlowSources({ ...files, "shared/agent-hook-runtime.mjs": source }), incompatible);
});

for (const [file, code] of [
  ["index.mjs", "function unused(String) { return String; }"],
  ["shared/flow/index.mjs", "function unused(createAgentLogger) { return createAgentLogger; }"],
]) test(`unexecuted unrelated shadow helper remains compatible in ${file}`, () => {
  assert.deepEqual(verifySharedFlowSources({ ...files, [file]: `${files[file]}\n${code}` }), { kind: "compatible", contract: "shared-flow-read-v1" });
});

function verifyFactoryMutation(body) {
  const source = runtime.replace(loggerReturn, `${body} ${loggerReturn}`);
  assert.notEqual(source, runtime, "mutation must alter the official factory");
  assert.deepEqual(verifySharedFlowSources({ ...files, "shared/agent-hook-runtime.mjs": source }), incompatible);
}
function verifyIdentity(body, globals = [], callable = ["trusted"], data = ["input"]) {
  const tree = parseModule(`import { trusted } from "./trusted.mjs"; function local(input) { return input; } function helper(input) { ${body} }`);
  const root = declaration(tree, "helper");
  walk(root, scopeIdentityGuard(root, globals, callable, data));
}
for (const [title, body, globals, callable, data] of [
  ["imported catch callable", "try {} catch (trusted) { trusted(input); }", [], ["trusted"], ["input"]],
  ["local helper catch callable", "try {} catch (local) { local(input); }", [], ["local"], ["input"]],
  ["builtin catch callable", "try {} catch (String) { String(input); }", ["String"], [], ["input"]],
  ["builtin catch constructor", "try {} catch (Error) { new Error(input); }", ["Error"], [], ["input"]],
  ["imported catch constructor", "try {} catch (trusted) { new trusted(input); }", [], ["trusted"], ["input"]],
  ["builtin member root", "try {} catch ({ JSON }) { JSON.parse(input); }", ["JSON"], [], ["input"]],
  ["method receiver catch", "try {} catch (input) { input.trim(); }", [], [], ["input"]],
  ["method receiver block binding", "{ const input = {}; input.trim(); }", [], [], ["input"]],
]) test(`canonical lexical identity metadata rejects ${title}`, () => {
  assert.throws(() => verifyIdentity(body, globals, callable, data));
});
test("official factory rejects a protected receiver rewrite", () => verifyFactoryMutation("cfg = {}; cfg.trim();"));

test("audited import remains callable outside an unrelated catch binding", () => {
  assert.doesNotThrow(() => verifyIdentity("try {} catch (error) {} trusted(input);"));
});

for (const [title, body] of [
  ["computed key conversion", "const trap = { toString: process.exit }; const value = cfg[trap];"],
  ["aliased computed key conversion", "const trap = { toString: process.exit }; const key = trap; const value = cfg[key];"],
  ["method numeric conversion", 'const trap = { valueOf: process.exit }; "_".repeat(trap);'],
  ["method callback reference", "cfg.some(process.exit);"],
]) test(`official factory argument grammar rejects ${title}`, () => verifyFactoryMutation(body));

test("actual bypass helper cannot add an unaudited implicit method callback", () => {
  const before = "const haystacks = [sessionId, cwd, slashCwd].filter(Boolean);";
  const source = files["shared/session-model.mjs"].replace(before, `${before} haystacks.some(process.exit);`);
  assert.notEqual(source, files["shared/session-model.mjs"]);
  assert.deepEqual(verifySharedFlowSources({ ...files, "shared/session-model.mjs": source }), incompatible);
});

for (const [title, file, before, after] of [
  ["glob mutable string replaced", "shared/session-model.mjs", 'let re = "^";', 'let re = { toString: process.exit };'],
  ["bypass string replaced", "shared/session-model.mjs", 'const slashCwd = typeof cwd === "string"', 'const slashCwd = { toString: process.exit }; const unused = typeof cwd === "string"'],
  ["clock sign replaced", "shared/debug-log.mjs", 'const sign = off <= 0 ? "+" : "-";', 'const sign = { toString: process.exit };'],
  ["portable string replaced with unused old operation", "session-id.mjs", 'const portable = original', 'const portable = { toString: process.exit }; const unusedPortable = original'],
  ["safePart receives a forged data object", "shared/agent-hook-runtime.mjs", 'const direct = input.conversation_id', 'const trap = { toString: process.exit }; const eager = safePart(trap); const direct = input.conversation_id'],
  ["stableHash receives a forged data object", "shared/agent-hook-runtime.mjs", 'const direct = input.conversation_id', 'const trap = { toString: process.exit }; const eager = stableHash(trap); const direct = input.conversation_id'],
  ["logger forwards a forged JSON data object", "shared/debug-log.mjs", 'ensureDir(logPath);', 'ensureDir(logPath); writeLine(logPath, { toJSON: process.exit });'],
  ["logger callback forwards a forged JSON data object", "shared/debug-log.mjs", 'writeLine(logPath, { ts: localISO(), hook: hookName, stage, data });', 'writeLine(logPath, { toJSON: process.exit });'],
  ["async variable helper", "shared/agent-hook-runtime.mjs", 'function safePart(value) {', 'const safePart = async (value) => {'],
  ["nonfinite literal cannot masquerade as null", "shared/agent-hook-runtime.mjs", 'let resolved = null;', 'let resolved = 1e309;'],
  ["nonfinite callback default cannot masquerade as null", "shared/mcp-proxy-config.mjs", '{ onWarn = null }', '{ onWarn = 1e309 }'],
]) test(`complete helper dataflow rejects ${title}`, () => {
  const source = files[file].replace(before, after);
  assert.notEqual(source, files[file]);
  assert.deepEqual(verifySharedFlowSources({ ...files, [file]: source }), incompatible);
});

for (const body of ["let value; [value] = cfg;", "let value; ({ value } = cfg);"]) {
  test(`official factory rejects unknown assignment destructure origin: ${body}`, () => verifyFactoryMutation(body));
}
test("module eager object spreads cannot enumerate an unproved origin", () => {
  const source = files["index.mjs"] + "\nconst trap = { ...process };";
  assert.deepEqual(verifySharedFlowSources({ ...files, "index.mjs": source }), incompatible);
});
test("module eager destructuring defaults cannot execute unaudited calls", () => {
  const source = files["index.mjs"] + "\nconst { missing = process.exit() } = {};";
  assert.deepEqual(verifySharedFlowSources({ ...files, "index.mjs": source }), incompatible);
});
test("structural comparison rejects nonfinite-number and null collisions", () => {
  assert.throws(() => expression("1e309"));
  assert.throws(() => same({ type: "Literal", value: Infinity }, expression("null")));
  assert.equal(same(expression("123"), expression("null")), false);
});
