// Source-derived OpenViking grammar patterns: Apache-2.0; see THIRD_PARTY_NOTICES.md.
import { bindings, declaration, expression, functionShape, parseModule, requireShape, type Ast } from "./openviking-contract-ast.js";
import { opaqueClosures } from "./openviking-call-verifier.js";
import type { FlowShape } from "./openviking-flow-shape.js";
import { verifyPureHelpers } from "./openviking-pure-helper-contract.js";

// The budget wrapper of the resume architectures: a deadline only, and no
// path from a host-supplied signal into the transport.
const RESUME_BUDGET = [
  'function withRequestBudget(fetchJSON, budgetMs, defaultTimeoutMs = 0) { if (!budgetMs) return fetchJSON;',
  'const deadline = Date.now() + budgetMs;',
  'return Object.assign((path, init = {}, options = {}) => {}, { origin: fetchJSON.origin }); }',
].join("\n");

// The compacted-stage budget wrapper: the same deadline, plus a per-request
// floor and an optional abort signal that only reaches the transport through
// the request options of the closure returned here.
const COMPACTED_BUDGET = [
  'function withRequestBudget(fetchJSON, budgetMs, defaultTimeoutMs = 0, minRequestMs = 1000, signal) {',
  'if (!budgetMs && !signal) return fetchJSON;',
  'const deadline = budgetMs ? Date.now() + budgetMs : 0;',
  'return Object.assign((path, init = {}, options = {}) => {}, { origin: fetchJSON.origin }); }',
].join("\n");

const RESUME_FACTORY = [
  'function makeAgentFetchJSON(cfg, cwd = process.cwd(), { defaultTimeoutMs, getActorPeerId, requireJsonBody = false } = {}) {',
  'let resolved = null; const workspacePeer = () => (resolved ??= resolveEffectivePeerId({ cfg, cwd }));',
  'const fetchJSON = createOvHttp(cfg, { defaultTimeoutMs: defaultTimeoutMs ?? cfg.timeoutMs,',
  'resolveActorPeerId: getActorPeerId || (() => workspacePeer().peerId), requireJsonBody });',
  'return { fetchJSON, get effectivePeer() { return workspacePeer(); } }; }',
].join("\n");

// Same lazy construction: the extra options are still only read inside the
// closure createOvHttp returns, so nothing here runs before the skip join.
const COMPACTED_FACTORY = [
  'function makeAgentFetchJSON(cfg, cwd = process.cwd(), { defaultTimeoutMs, minTimeoutMs, getActorPeerId, requireJsonBody = false } = {}) {',
  'let resolved = null; const workspacePeer = () => (resolved ??= resolveEffectivePeerId({ cfg, cwd }));',
  'const fetchJSON = createOvHttp(cfg, { defaultTimeoutMs: defaultTimeoutMs ?? cfg.timeoutMs, minTimeoutMs,',
  'extraHeaders: cfg.extraHeaders, resolveActorPeerId: getActorPeerId || (() => workspacePeer().peerId), requireJsonBody });',
  'return { fetchJSON, get effectivePeer() { return workspacePeer(); } }; }',
].join("\n");

const RESUME_RECALL = [
  'async function recallDetailsForPrompt(fetchJSON, cfg, prompt, cwd, log = () => {}, options = {}) {',
  'if (!isRecallEnabled(cfg)) return { block: "", stage: "disabled" }; const query = recallQuery(cfg, prompt, log);',
  'if (!query) return { block: "", stage: "no_query" }; const peer = resolveEffectivePeerId({ cfg, cwd });',
  'const details = await buildRecallBlockDetailed(fetchJSON, cfg, query, { actorPeerId: peer.peerId, legacyPeerId: peer.legacyPeerId,',
  'sessionId: options.sessionId || "", excludeUris: cfg.recallExcludeUris, log,',
  '...(options.runCompressor ? { runCompressor: options.runCompressor, localCompressorAvailable: true } : {}), });',
  'if (details.error) console.error(details.error); return details; }',
].join("\n");

const COMPACTED_RECALL = [
  'async function recallDetailsForPrompt(fetchJSON, cfg, prompt, cwd, log = () => {}, options = {}) {',
  'if (!isRecallEnabled(cfg)) return { block: "", stage: "disabled" }; const query = recallQuery(cfg, prompt, log);',
  'if (!query) return { block: "", stage: "no_query" }; const peer = options.peer ?? resolveEffectivePeerId({ cfg, cwd });',
  'const details = await buildRecallBlockDetailed(fetchJSON, cfg, query, { actorPeerId: peer.peerId, legacyPeerId: peer.legacyPeerId,',
  'strictPeerScope: options.strictPeerScope, sessionId: options.sessionId || "", excludeUris: cfg.recallExcludeUris, log,',
  '...(options.runCompressor ? { runCompressor: options.runCompressor, localCompressorAvailable: true } : {}), });',
  'if (details.error) console.error(details.error); return details; }',
].join("\n");

/** Preparation uses complete small statement/dataflow grammars. Callee,
 * receiver, initialized value and argument placement are proved together;
 * unrelated declarations are not evidence about an executed helper. Only the
 * identified returned HTTP/file/budget closures remain lazy trust boundaries. */
export function verifyHelperContract(files: Record<string, string>, shape: FlowShape): void {
  const compacted = shape === "compacted-stage";
  const flow = parseModule(files["shared/flow/index.mjs"]!);
  lazyShape(flow, "transcriptReader", 'function transcriptReader(host) { return ref => {}; }');
  lazyShape(flow, "withRequestBudget", compacted ? COMPACTED_BUDGET : RESUME_BUDGET);
  const runtime = parseModule(files["shared/agent-hook-runtime.mjs"]!);
  bindings(runtime, "./ov-http.mjs", ["createOvHttp"]);
  bindings(runtime, "./debug-log.mjs", ["createLogger"]);
  bindings(runtime, "node:crypto", ["createHash"]);
  bindings(runtime, "./workspace-peer.mjs", ["resolveEffectivePeerId"]);
  functionShape(runtime, "createAgentLogger", 'function createAgentLogger(clientId, hookName, cfg) { return createLogger(`${clientId}:${hookName}`, cfg); }');
  functionShape(runtime, "makeAgentFetchJSON", compacted ? COMPACTED_FACTORY : RESUME_FACTORY);
  verifyNativeReadEntries(runtime, compacted);
  verifyPureHelpers(files);
  const tool = parseModule(files["shared/flow/tool.mjs"]!);
  bindings(tool, "../agent-hook-runtime.mjs", ["resolveNativeSessionId"]);
  bindings(tool, "../session-model.mjs", ["deriveHarnessSessionId"]);
  functionShape(tool, "nativeSessionId", 'function nativeSessionId(host, event, payload, read = host.read(event, payload, NO_FILES)) { return resolveNativeSessionId(read?.sessionId ? { session_id: read.sessionId } : payload); }');
  functionShape(tool, "eventSessionId", 'function eventSessionId(host, read, nativeId) { return read?.session || ovSessionId(host, nativeId, String(read?.child || "")); }');
  functionShape(tool, "ovSessionId", 'function ovSessionId(host, nativeId, child = "") { return deriveHarnessSessionId(host.sessionPrefix, nativeId, child); }');
  verifyHttpFactory(files["shared/ov-http.mjs"]!, files["shared/mcp-proxy-config.mjs"]!, compacted);
  verifyDebug(files["shared/debug-log.mjs"]!);
  verifyDshConfig(files["config.mjs"]!);
}

/** Only these named helpers return a closure the pre-skip path does not call.
 * Its position and complete signature remain part of the outer grammar. */
function lazyShape(tree: Ast, name: string, source: string): void {
  requireShape(opaqueClosures(declaration(tree, name)), opaqueClosures(declaration(parseModule(source), name)));
}

/** Direct native reads do not enter mixed-stage locks, hook-state or pending
 * capture. Official config/peer/filter/recall providers are explicit trust
 * boundaries: recall may update its own ledger/cache, perform server query
 * expansion and use a host compressor, not client capture/commit/replay. */
function verifyNativeReadEntries(runtime: Ast, compacted: boolean): void {
  bindings(runtime, "./recall-core.mjs", ["isRecallEnabled", "buildRecallBlockDetailed"]);
  bindings(runtime, "./input-filters.mjs", ["compileInputFilters", "applyInputFilters"]);
  bindings(runtime, "./session-model.mjs", ["isBypassed"]);
  functionShape(runtime, "recallQuery", [
    'function recallQuery(cfg, prompt, log = () => {}) { let query = String(prompt || "").trim();',
    'const filters = compileInputFilters(cfg.recallQueryFilters); if (filters.errors.length) log("query_filter_errors", filters.errors);',
    'if (filters.rules.length) { const verdict = applyInputFilters(query, filters.rules, { role: "user" });',
    'if (verdict.dropped) { log("skip", { reason: "query_filter", rule: verdict.ruleIndex, op: verdict.op }); return ""; }',
    'query = verdict.text; } if (query.length < cfg.minQueryLength) { log("skip", { reason: "short_query" }); return ""; } return query; }',
  ].join("\n"));
  functionShape(runtime, "recallDetailsForPrompt", compacted ? COMPACTED_RECALL : RESUME_RECALL);
  functionShape(runtime, "shouldBypassAgent", 'function shouldBypassAgent(cfg, input = {}) { return isBypassed(cfg, { sessionId: resolveNativeSessionId(input), cwd: resolveAgentCwd(input) }); }');
}

function verifyHttpFactory(source: string, headersSource: string, compacted: boolean): void {
  const tree = parseModule(source);
  bindings(tree, "./mcp-proxy-config.mjs", ["parseExtraHeaders"]);
  const factory = declaration(tree, "createOvHttp");
  const expected = declaration(parseModule([
    'function createOvHttp(cfg = {}, { defaultTimeoutMs = 0, ' + (compacted ? "minTimeoutMs = MIN_TIMEOUT_MS, " : "")
      + 'resolveActorPeerId = () => "", identityHeaders, extraHeaders, requireJsonBody = false } = {}) {',
    'const baseUrl = cfg.baseUrl || cfg.endpoint || "";',
    'const resolvedExtraHeaders = extraHeaders ?? parseExtraHeaders(process.env.OPENVIKING_EXTRA_HEADERS);',
    'return async function fetchJSON(path, init = {}, options = {}) {}; }',
  ].join("\n")), "createOvHttp");
  requireShape(factory.params, expected.params);
  const last = factory.body.body.at(-1);
  if (last?.type !== "ReturnStatement" || last.argument?.type !== "FunctionExpression" || !last.argument.async) throw new Error("contract delayed HTTP transport");
  requireShape({ ...factory, body: { ...factory.body, body: [...factory.body.body.slice(0, -1), { ...last, argument: opaqueClosures(last.argument) }] } },
    { ...expected, body: { ...expected.body, body: [...expected.body.body.slice(0, -1), { ...expected.body.body.at(-1), argument: opaqueClosures(expected.body.body.at(-1).argument) }] } });
  const headers = parseModule(headersSource);
  const names = declaration(headers, "RESERVED_HEADER_NAMES");
  if (names.type !== "NewExpression" || names.callee.name !== "Set" || names.arguments.length !== 1 || names.arguments[0].type !== "ArrayExpression"
    || names.arguments[0].elements.some((node: Ast) => node.type !== "Literal" || typeof node.value !== "string")) throw new Error("contract header Set receiver");
  functionShape(headers, "parseExtraHeaders", [
    'function parseExtraHeaders(raw, { onWarn = null } = {}) { const source = String(raw || "").trim(); if (!source) return {};',
    'const warn = message => { if (typeof onWarn === "function") onWarn(message); else process.stderr.write(`${message}\\n`); };',
    'let parsed; try { parsed = JSON.parse(source); } catch (err) { warn(`OPENVIKING_EXTRA_HEADERS is not valid JSON; ignoring (${err.message})`); return {}; }',
    'if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) { warn("OPENVIKING_EXTRA_HEADERS must be a JSON object of string values; ignoring"); return {}; }',
    'const out = {}; for (const [key, value] of Object.entries(parsed)) { const name = String(key || "").trim(); if (!name) continue;',
    'if (RESERVED_HEADER_NAMES.has(name.toLowerCase())) { warn(`OPENVIKING_EXTRA_HEADERS: ignoring reserved header "${name}"`); continue; }',
    'if (value === null || value === undefined) continue; if (typeof value === "object") { warn(`OPENVIKING_EXTRA_HEADERS: header "${name}" must be a scalar; ignoring`); continue; }',
    'out[name] = String(value); } return out; }',
  ].join("\n"));
}

function verifyDebug(source: string): void {
  const tree = parseModule(source);
  bindings(tree, "node:fs", ["appendFileSync", "mkdirSync"]);
  bindings(tree, "node:path", ["dirname"]);
  requireShape(declaration(tree, "noop"), expression("() => {}"));
  functionShape(tree, "ensureDir", 'function ensureDir(filePath) { try { mkdirSync(dirname(filePath), { recursive: true }); } catch {} }');
  functionShape(tree, "writeLine", 'function writeLine(filePath, obj) { try { appendFileSync(filePath, JSON.stringify(obj) + "\\n"); } catch {} }');
  functionShape(tree, "createLogger", [
    'function createLogger(hookName, overrideCfg) { const c = overrideCfg || {}; if (!c.debug) return { log: noop, logError: noop };',
    'const logPath = c.debugLogPath; if (!logPath) return { log: noop, logError: noop }; ensureDir(logPath);',
    'function log(stage, data) { writeLine(logPath, { ts: localISO(), hook: hookName, stage, data }); }',
    'function logError(stage, err) { const error = err instanceof Error ? { message: err.message, stack: err.stack } : String(err);',
    'writeLine(logPath, { ts: localISO(), hook: hookName, stage, error }); } return { log, logError }; }',
  ].join("\n"));
  functionShape(tree, "localISO", [
    'function localISO() { const d = new Date(); const off = d.getTimezoneOffset(); const sign = off <= 0 ? "+" : "-";',
    'const abs = Math.abs(off); const local = new Date(d.getTime() - off * 60000);',
    'return local.toISOString().replace("Z", `${sign}${String(Math.floor(abs / 60)).padStart(2, "0")}:${String(abs % 60).padStart(2, "0")}`); }',
  ].join("\n"));
}

function verifyDshConfig(source: string): void {
  const tree = parseModule(source);
  bindings(tree, "./shared/plugin-config.mjs", ["buildPluginConfig"]);
  bindings(tree, "./shared/credentials.mjs", ["loadCredentialFiles", "readManifestVersion"]);
  functionShape(tree, "resolveConfig", [
    'function resolveConfig(input = {}, env = process.env, cwd = process.cwd()) { const ovSection = loadCredentialFiles(env).ovFile.dsh;',
    'const config = buildPluginConfig("dsh", { env, cwd, legacy: { ...(ovSection && typeof ovSection === "object" ? ovSection : {}), ...input },',
    'version: PLUGIN_VERSION, hostInput: { peerId: input.peerId, account: input.account, user: input.user, apiKey: input.apiKey, baseUrl: input.endpoint,',
    'authMode: input.authMode || input.auth_mode, }, deriveEffectivePeer: true }); return { ...config, peerId: config.effectivePeer.peerId }; }',
  ].join("\n"));
  // These official configuration/credential providers are the explicit trust
  // boundary; no universal effect guarantee is claimed for their internals.
  requireShape(expression('"openviking"'), declaration(tree, "MCP_SERVER_NAME"));
}
