import { bindings, declaration, expression, parseModule, property, requireShape, type Ast } from "./openviking-contract-ast.js";
import type { FlowShape } from "./openviking-flow-shape.js";

// The runStage decision spine of the architectures that answer a compaction
// event inline. Both resume variants share it: the difference between them is
// in pointer.mjs and start.mjs, which the profile contract pins per shape.
const RESUME_SPINE = [
  'const stage = stageOf(host, event);',
  'if (!stage) return {};',
  'if (stage === "toolCall") return toolCall(host, payload, event);',
  'const read = host.read(event, payload, { text: transcriptReader(host) }) || {};',
  'const cwd = read.cwd || resolveAgentCwd(payload);',
  'const cfg = given || loadAgentHookConfig(host.id, cwd, host.config);',
  'const { log, logError } = createAgentLogger(host.id, event, cfg);',
  'const nativeId = nativeSessionId(host, event, payload, read);',
  'const child = String(read.child || "");',
  'const writes = isWriteStage(stage);',
  'const agent = makeAgentFetchJSON(cfg, cwd, { requireJsonBody: writes });',
  'const ctx = { host, event, stage, read, payload, cfg, cwd, detached, inProcess: Boolean(given), nativeSessionId: nativeId,',
  'stateKey: child ? `${nativeId}__${child.replace(/[^A-Za-z0-9._-]/g, "-")}` : nativeId,',
  'sessionId: eventSessionId(host, read, nativeId), budgetMs: host.budgets?.[event] || 0,',
  'fetchJSON: withRequestBudget(agent.fetchJSON, host.budgets?.[event], writes ? cfg.captureTimeoutMs : cfg.timeoutMs),',
  'get peerId() { return agent.effectivePeer.peerId; }, log, logError, outcome };',
  'const skip = read.skip || (cfg.enabled === false && "disabled") || (cfg.configured === false && "unconfigured")',
  '|| (isBypassed(cfg, { sessionId: nativeId, cwd }) && "bypass") || (child && cfg.skipSubagentSessions && "subagent");',
  'let output = {};',
  'if (skip) { log("skip", { reason: skip }); ctx.outcome.skip = skip; }',
  'else if (stage === "start") output = await sessionStart(ctx);',
  'else if (stage === "prompt") output = await promptSubmit(ctx);',
  'else if (stage === "compacted") { const { pointer } = deliverPointer(ctx, {}); if (pointer) output = { context: pointer }; }',
  'else output = await capture(ctx);',
  'if (output.context && host.present) output = { ...output, context: host.present(ctx, output.context) };',
  'if (host.observe) { if (output.context) ctx.outcome.context = output.context;',
  'await Promise.resolve(host.observe(ctx, ctx.outcome)).catch((error) => logError("observe", error)); }',
  'return output;',
];

// The compacted-stage spine. It reads the host before anything else, still
// computes the same skip join from the manager's `read.skip`, and gains three
// audited differences: an explicit `compacted` stage handed to start.mjs, a
// per-request floor and abort signal threaded into the budget wrapper, and a
// counterpart branch that is unreachable for DSH because the host contract
// refuses the `peer` fact it keys off.
const COMPACTED_SPINE = [
  'const stage = stageOf(host, event);',
  'if (!stage) return {};',
  'if (stage === "toolCall") return toolCall(host, payload, event);',
  'const read = host.read(event, payload, { text: transcriptReader(host) }) || {};',
  'const cwd = read.cwd === null ? "" : read.cwd || resolveAgentCwd(payload);',
  'const cfg = given || loadAgentHookConfig(host.id, read.cwd === null ? null : cwd, host.config);',
  'const { log, logError } = createAgentLogger(host.id, event, cfg);',
  'const nativeId = nativeSessionId(host, event, payload, read);',
  'const child = String(read.child || "");',
  'const writes = isWriteStage(stage);',
  'const counterpart = host.facts?.peer === "counterpart";',
  'const peer = counterpart ? { peerId: String(read.peer || ""), legacyPeerId: "" } : undefined;',
  'const agent = makeAgentFetchJSON(cfg, cwd, {',
  'requireJsonBody: writes,',
  'minTimeoutMs: host.minRequestMs,',
  '...(counterpart ? { getActorPeerId: () => peer.peerId } : {}),',
  '});',
  'const ctx = {',
  'host, event, stage, read, payload, cfg, cwd, detached, inProcess: Boolean(given), nativeSessionId: nativeId,',
  'stateKey: child ? `${nativeId}__${child.replace(/[^A-Za-z0-9._-]/g, "-")}` : nativeId,',
  'sessionId: eventSessionId(host, read, nativeId),',
  'budgetMs: host.budgets?.[event] || 0,',
  'fetchJSON: withRequestBudget(agent.fetchJSON, host.budgets?.[event], writes ? cfg.captureTimeoutMs : cfg.timeoutMs, host.minRequestMs, read.signal),',
  'get peerId() { return counterpart ? "" : agent.effectivePeer.peerId; },',
  'peer, log, logError, outcome,',
  '};',
  'const skip = read.skip || (cfg.enabled === false && "disabled") || (cfg.configured === false && "unconfigured")',
  '|| (isBypassed(cfg, { sessionId: nativeId, cwd }) && "bypass") || (child && cfg.skipSubagentSessions && "subagent");',
  'let output = {};',
  'if (skip) { log("skip", { reason: skip }); ctx.outcome.skip = skip; }',
  'else if (stage === "start") output = await sessionStart(ctx);',
  'else if (stage === "prompt") output = await promptSubmit(ctx);',
  'else if (stage === "compacted") output = await sessionCompacted(ctx);',
  'else output = await capture(ctx);',
  'if (output.context && host.present) output = { ...output, context: host.present(ctx, output.context) };',
  'if (host.observe) { if (output.context) ctx.outcome.context = output.context;',
  'await Promise.resolve(host.observe(ctx, ctx.outcome)).catch((error) => logError("observe", error)); }',
  'return output;',
];

/** The complete runStage decision spine is protected. Every executable
 * pre-dispatch statement has an audited meaning; additions cannot silently
 * send HTTP, take a lock, or dispatch a write before read.skip is consumed. */
export function verifyStageContract(source: string, hostSource: string, shape: FlowShape): void {
  const tree = parseModule(source);
  bindings(tree, "../agent-hook-runtime.mjs", ["createAgentLogger", "loadAgentHookConfig", "makeAgentFetchJSON", "resolveAgentCwd"]);
  bindings(tree, "../capture-utils.mjs", ["isCaptureEnabled"]);
  bindings(tree, "../session-model.mjs", ["isBypassed"]);
  bindings(tree, "./capture.mjs", ["capture"]);
  bindings(tree, "./prompt.mjs", ["promptSubmit"]);
  bindings(tree, "./tool.mjs", ["eventSessionId", "nativeSessionId", "toolCall"]);
  if (shape === "compacted-stage") {
    // This architecture hands the after-compaction event to start.mjs and no
    // longer reaches pointer.mjs from the spine: that edge is part of the
    // audited shape, not a check that was dropped.
    bindings(tree, "./start.mjs", ["sessionCompacted", "sessionStart"]);
  } else {
    bindings(tree, "./pointer.mjs", ["deliverPointer"]);
    bindings(tree, "./start.mjs", ["sessionStart"]);
  }
  const run = declaration(tree, "runStage");
  requireShape(run.params, expression("async (host, event, payload = {}, { detached = false, cfg: given, outcome = {} } = {}) => {}").params);
  if (!run.async || run.generator) throw new Error("contract stage function");
  const spine = shape === "compacted-stage" ? COMPACTED_SPINE : RESUME_SPINE;
  const expected = parseModule('async function expected() {' + spine.join("\n") + '}').body[0].body.body;
  // Parse return statements in an async function context.
  requireShape(run.body.body, expected);
  requireShape(declaration(tree, "stageOf"), expression('(host, event) => host.events[event] || ""'));
  requireShape(declaration(tree, "isWriteStage"), expression('(stage) => WRITE_STAGES.has(stage)'));
  requireShape(declaration(tree, "WRITE_STAGES"), expression('new Set(["turnEnd", "compactSoon", "end", "toolResult"])'));
  verifyHost(hostSource);
}

function verifyHost(source: string): void {
  const tree = parseModule(source);
  bindings(tree, "./decode.mjs", ["decode", "OPENVIKING_PLUGIN_KIND", "OPENVIKING_PLUGIN_SOURCE"]);
  bindings(tree, "./session-id.mjs", ["deriveDshSessionId"]);
  bindings(tree, "./config.mjs", ["MCP_SERVER_NAME"]);
  bindings(tree, "./compressor.mjs", ["createRecallCompressor"]);
  const host = declaration(tree, "dsh");
  requireShape(declaration(tree, "mcp"), expression('rawName => `mcp__${MCP_SERVER_NAME}__${rawName}`'));
  requireShape(property(host, "id"), expression('"dsh"'));
  requireShape(property(host, "sessionPrefix"), expression('"dsh-"'));
  requireShape(property(host, "events"), expression('({ "agent/created": "start", "agent/pre-step": "prompt", "session/event": "turnEnd", "compaction/start": "compactSoon", "session/dispose": "end", "tools/pre-execute": "toolCall" })'));
  const budgets = property(host, "budgets");
  if (budgets.type !== "ObjectExpression" || budgets.properties.length > 32) throw new Error("contract budget shape");
  const budgetKeys = new Set<string>();
  for (const budget of budgets.properties) {
    const key = budget.key?.name ?? budget.key?.value;
    if (budget.type !== "Property" || budget.computed || budget.kind !== "init" || typeof key !== "string" || budgetKeys.has(key)
      || budget.value.type !== "Literal" || typeof budget.value.value !== "number"
      || !Number.isFinite(budget.value.value) || budget.value.value < 0 || budget.value.value > 300_000) throw new Error("contract numeric budget");
    budgetKeys.add(key);
  }
  const facts = property(host, "facts");
  requireShape(property(facts, "compactionDropsProfile"), expression("true"));
  requireShape(property(facts, "transcript"), expression("false"));
  // Optional shared generic resume facts must not opt DSH into the new path,
  // and the compacted-stage opt-ins must not be present either: `peer` would
  // let the manager's wrapped read answer `read.peer` and become an input to
  // the outbound actor-peer header, and `strictPeerScope` would change recall
  // scoping from a host fact the audited DSH host never declares.
  for (const field of ["profileAt", "resumeDropsStart", "peer", "strictPeerScope"]) {
    if (facts.properties.some((item: Ast) => item.key?.name === field)) throw new Error("contract DSH facts");
  }
  const read = property(host, "read");
  requireShape(read, property(expression('({ read(event, payload) { const id = String(payload.session_id ?? ""); return { sessionId: id, session: id ? deriveDshSessionId(id) : undefined, cwd: payload.cwd || undefined, child: payload.subagent ? "subagent" : undefined, prompt: event === "agent/pre-step" ? String(payload.prompt || "") : undefined, resumed: payload.resumed === "resume" ? "resume" : "", defer: event === "agent/created" && payload.idle === false }; } })'), "read"));
  requireShape(property(host, "compress"), expression('(cfg, _log, ctx) => (ctx?.payload?.agent ? createRecallCompressor(ctx.payload.agent, cfg, ctx.payload.signal) : null)'));
  // These optional callbacks run after the skip join. DSH has none: an added
  // observe could otherwise send network even though all stage work was skipped.
  for (const field of ["observe", "present", "locate"]) {
    if (host.properties.some((item: Ast) => item.key?.name === field)) throw new Error("contract host callback");
  }
}
