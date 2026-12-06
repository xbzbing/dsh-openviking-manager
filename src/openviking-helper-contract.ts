import { bindings, declaration, expression, functionShape, parseModule, requireShape, walk, type Ast } from "./openviking-contract-ast.js";
import { assertCalls, opaqueClosures, receivers } from "./openviking-call-verifier.js";
import { constant, params, verifyPureHelpers } from "./openviking-pure-helper-contract.js";

/** The executed preparation path uses explicit factories, callback placement,
 * data receivers and imports. Configuration/peer providers remain named trust
 * boundaries, not a universal proof about future transitive implementations.
 * Debug mkdir/append and warning stderr are the known local-I/O exceptions. */
export function verifyHelperContract(files: Record<string, string>): void {
  const flow = parseModule(files["shared/flow/index.mjs"]!);
  const transcript = declaration(flow, "transcriptReader");
  params(transcript, "host => {}");
  const textReader = transcript.body.body.at(-1).argument;
  requireShape(opaqueClosures(textReader), opaqueClosures(expression("ref => {}")));
  // The verified DSH read method never invokes this returned file reader.
  assertCalls(transcript, { calls: [], opaque: [textReader], readonlyBindings: ["host"] });
  const budget = declaration(flow, "withRequestBudget");
  params(budget, "(fetchJSON, budgetMs, defaultTimeoutMs = 0) => {}");
  const budgetReturn = budget.body.body.at(-1).argument;
  requireShape(opaqueClosures(budgetReturn), opaqueClosures(expression('Object.assign((path, init = {}, options = {}) => {}, { origin: fetchJSON.origin })')));
  // Object.assign is admitted only at this exact factory return, not as an
  // unrestricted mutator of a trusted object. Its callback runs after skip.
  assertCalls(budget, { calls: ["Date.now"], exactCalls: [budgetReturn], opaque: [budgetReturn.arguments[0]], readonlyBindings: ["fetchJSON", "budgetMs", "defaultTimeoutMs"] });

  const runtime = parseModule(files["shared/agent-hook-runtime.mjs"]!);
  bindings(runtime, "./ov-http.mjs", ["createOvHttp"]);
  bindings(runtime, "./debug-log.mjs", ["createLogger"]);
  bindings(runtime, "node:crypto", ["createHash"]);
  bindings(runtime, "./workspace-peer.mjs", ["resolveEffectivePeerId"]);
  const logger = declaration(runtime, "createAgentLogger");
  params(logger, "(clientId, hookName, cfg) => {}");
  assertCalls(logger, { calls: ["createLogger"], readonlyBindings: ["clientId", "hookName", "cfg"] });
  const factory = declaration(runtime, "makeAgentFetchJSON");
  params(factory, "(cfg, cwd = process.cwd(), { defaultTimeoutMs, getActorPeerId, requireJsonBody = false } = {}) => {}");
  const result = factory.body.body.at(-1).argument;
  requireShape(result, expression('({ fetchJSON, get effectivePeer() { return workspacePeer(); } })'));
  const getter = result.properties.find((node: Ast) => node.key.name === "effectivePeer");
  const workspacePeer = constant(factory, "workspacePeer", '() => (resolved ??= resolveEffectivePeerId({ cfg, cwd }))');
  const http = requireCall(factory, "createOvHttp", 'createOvHttp(cfg, { defaultTimeoutMs: defaultTimeoutMs ?? cfg.timeoutMs, resolveActorPeerId: getActorPeerId || (() => workspacePeer().peerId), requireJsonBody })');
  const peerCallback = http.arguments[1].properties.find((node: Ast) => node.key.name === "resolveActorPeerId").value.right;
  assertCalls(factory, { calls: ["process.cwd", "createOvHttp"], opaque: [workspacePeer.init, peerCallback, getter.value], getters: [getter], readonlyBindings: ["cfg", "cwd", "defaultTimeoutMs", "getActorPeerId", "requireJsonBody", "workspacePeer", "fetchJSON"] });
  verifyPureHelpers(files);
  const tool = parseModule(files["shared/flow/tool.mjs"]!);
  bindings(tool, "../agent-hook-runtime.mjs", ["resolveNativeSessionId"]);
  bindings(tool, "../session-model.mjs", ["deriveHarnessSessionId"]);
  functionShape(tool, "nativeSessionId", 'function nativeSessionId(host, event, payload, read = host.read(event, payload, NO_FILES)) { return resolveNativeSessionId(read?.sessionId ? { session_id: read.sessionId } : payload); }');
  functionShape(tool, "eventSessionId", 'function eventSessionId(host, read, nativeId) { return read?.session || ovSessionId(host, nativeId, String(read?.child || "")); }');
  functionShape(tool, "ovSessionId", 'function ovSessionId(host, nativeId, child = "") { return deriveHarnessSessionId(host.sessionPrefix, nativeId, child); }');
  verifyHttpFactory(files["shared/ov-http.mjs"]!, files["shared/mcp-proxy-config.mjs"]!);
  verifyDebug(files["shared/debug-log.mjs"]!);
  verifyDshConfig(files["config.mjs"]!);
}

function verifyHttpFactory(source: string, headersSource: string): void {
  const tree = parseModule(source);
  bindings(tree, "./mcp-proxy-config.mjs", ["parseExtraHeaders"]);
  const factory = declaration(tree, "createOvHttp");
  params(factory, '(cfg = {}, { defaultTimeoutMs = 0, resolveActorPeerId = () => "", identityHeaders, extraHeaders, requireJsonBody = false } = {}) => {}');
  const last: Ast = factory.body.body.at(-1);
  if (last.type !== "ReturnStatement" || last.argument?.type !== "FunctionExpression" || !last.argument.async) throw new Error("contract delayed HTTP factory");
  const defaultPeer = factory.params[1].left.properties.find((node: Ast) => node.key.name === "resolveActorPeerId").value.right;
  assertCalls(factory, { calls: ["parseExtraHeaders"], opaque: [last.argument], callbacks: [defaultPeer], readonlyBindings: ["cfg", "defaultTimeoutMs", "resolveActorPeerId", "identityHeaders", "extraHeaders", "requireJsonBody"] });
  requireCall(factory, "parseExtraHeaders", 'parseExtraHeaders(process.env.OPENVIKING_EXTRA_HEADERS)');
  const headers = parseModule(headersSource);
  const parser = declaration(headers, "parseExtraHeaders");
  params(parser, "(raw, { onWarn = null } = {}) => {}");
  const warn = constant(parser, "warn", 'message => { if (typeof onWarn === "function") onWarn(message); else process.stderr.write(`${message}\\n`); }');
  constant(parser, "out", "{}");
  constant(parser, "name", 'String(key || "").trim()');
  const names = declaration(headers, "RESERVED_HEADER_NAMES");
  if (names.type !== "NewExpression" || names.callee.name !== "Set" || names.arguments.length !== 1 || names.arguments[0].type !== "ArrayExpression"
    || names.arguments[0].elements.some((node: Ast) => node.type !== "Literal" || typeof node.value !== "string")) throw new Error("contract header Set receiver");
  const writes: Ast[] = [];
  walk(parser, node => { if (node.type === "AssignmentExpression" && node.left.type === "MemberExpression") writes.push(node); });
  if (writes.length !== 1) throw new Error("contract header output write");
  requireShape(writes[0], expression("out[name] = String(value)"));
  assertCalls(parser, { calls: ["String", "JSON.parse", "Array.isArray", "Object.entries", "onWarn", "process.stderr.write", "warn"], methods: receivers({ trim: ['String(raw || "")', 'String(key || "")'], has: ["RESERVED_HEADER_NAMES"], toLowerCase: ["name"] }), callbacks: [warn.init], writes, readonlyBindings: ["raw", "onWarn", "warn", "out", "name", "RESERVED_HEADER_NAMES"], iterables: [expression("Object.entries(parsed)")] });
}

function verifyDebug(source: string): void {
  const tree = parseModule(source);
  bindings(tree, "node:fs", ["appendFileSync", "mkdirSync"]);
  bindings(tree, "node:path", ["dirname"]);
  requireShape(declaration(tree, "noop"), expression("() => {}"));
  assertCalls(declaration(tree, "ensureDir"), { calls: ["mkdirSync", "dirname"], readonlyBindings: ["filePath"] });
  assertCalls(declaration(tree, "writeLine"), { calls: ["appendFileSync", "JSON.stringify"], readonlyBindings: ["filePath", "obj"] });
  const logger = declaration(tree, "createLogger");
  const callbacks = logger.body.body.filter((node: Ast) => node.type === "FunctionDeclaration" && ["log", "logError"].includes(node.id?.name));
  if (callbacks.length !== 2) throw new Error("contract logger callbacks");
  assertCalls(logger, { calls: ["ensureDir", "writeLine", "localISO", "String"], callbacks, readonlyBindings: ["hookName", "overrideCfg", "c", "logPath", "log", "logError"] });
  const clock = declaration(tree, "localISO");
  constant(clock, "d", "new Date()");
  constant(clock, "off", "d.getTimezoneOffset()");
  constant(clock, "abs", "Math.abs(off)");
  constant(clock, "local", "new Date(d.getTime() - off * 60000)");
  assertCalls(clock, { calls: ["Math.abs", "Math.floor", "String"], constructors: ["Date"], methods: receivers({ getTimezoneOffset: ["d"], getTime: ["d"], toISOString: ["local"], replace: ["local.toISOString()"], padStart: ["String(Math.floor(abs / 60))", "String(abs % 60)"] }), readonlyBindings: ["d", "off", "abs", "local", "sign"] });
}

function verifyDshConfig(source: string): void {
  const tree = parseModule(source);
  bindings(tree, "./shared/plugin-config.mjs", ["buildPluginConfig"]);
  bindings(tree, "./shared/credentials.mjs", ["loadCredentialFiles", "readManifestVersion"]);
  const resolver = declaration(tree, "resolveConfig");
  params(resolver, "(input = {}, env = process.env, cwd = process.cwd()) => {}");
  assertCalls(resolver, { calls: ["loadCredentialFiles", "buildPluginConfig", "process.cwd"], readonlyBindings: ["input", "env", "cwd", "config"] });
  requireShape(resolver.body.body.at(-1).argument, expression("({ ...config, peerId: config.effectivePeer.peerId })"));
  // These official configuration/credential providers are the explicit trust
  // boundary; no universal effect guarantee is claimed for their internals.
  requireShape(expression('"openviking"'), declaration(tree, "MCP_SERVER_NAME"));
  requireCall(resolver, "loadCredentialFiles", "loadCredentialFiles(env)");
}

function requireCall(root: Ast, name: string, expected: string): Ast {
  const calls: Ast[] = [];
  walk(root, node => { if (node.type === "CallExpression" && node.callee.type === "Identifier" && node.callee.name === name) calls.push(node); });
  if (calls.length !== 1) throw new Error("contract factory binding");
  requireShape(calls[0], expression(expected));
  return calls[0]!;
}
