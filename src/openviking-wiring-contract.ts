import { bindings, declaration, expression, functionShape, parseModule, property, requireShape } from "./openviking-contract-ast.js";

/** The DSH event-to-flow call graph, including prepend and the raw session id.
 * Synchronous runStage read happens before queued stage work; each listener
 * must call the same imported host, not a lookalike or a bypass helper. */
export function verifyWiringContract(source: string, hostSource: string, decodeSource: string): void {
  const tree = parseModule(source);
  bindings(tree, "./host.mjs", ["host"]);
  bindings(tree, "./shared/flow/index.mjs", ["runStage"]);
  bindings(tree, "./config.mjs", ["resolveConfig"]);
  bindings(tree, "./decode.mjs", ["promptText"]);
  requireShape(declaration(tree, "name"), expression('"openviking-memory"'));
  requireShape(declaration(tree, "inject"), expression('["agents", "sessions", "tools"]'));
  requireShape(declaration(tree, "CAPTURED_EVENTS"), expression('new Set(["user/message", "assistant/message", "tool/call", "tool/result"])'));
  functionShape(tree, "apply", [
    'function apply(ctx, input = {}) { const config = resolveConfig(input);',
    'const log = message => ctx.logger?.debug?.(`[openviking:dsh] ${message}`);',
    'const configs = new Map(); const configFor = cwd => { if (!configs.has(cwd)) configs.set(cwd, resolveConfig(input, process.env, cwd)); return configs.get(cwd); };',
    'const inFlight = new Map(); const run = (event, session, extra = {}) => {',
    'const cwd = session?.header?.cwd || process.cwd();',
    'const payload = { session_id: session?.id, cwd, subagent: session?.header?.origin === "subagent", ...extra };',
    'const pending = runStage(host, event, payload, { cfg: configFor(cwd) }).catch(error => {',
    'log(`${event} ${error instanceof Error ? error.message : String(error)}`); return {}; });',
    'const list = inFlight.get(session?.id) || new Set(); inFlight.set(session?.id, list.add(pending));',
    'pending.finally(() => { list.delete(pending); if (!list.size) inFlight.delete(session?.id); }); return pending; };',
    'const open = new Map(); const end = session => (open.delete(session.id) ? run("session/dispose", session) : undefined);',
    'ctx.effect(() => () => Promise.all([...open.values()].map(end)), "openvikingMemory.endSessions()");',
    'let unsupported = false; const started = new WeakSet();',
    'ctx.on("agent/created", async ({ agent, source, signal }) => { if (source === undefined) {',
    'if (!unsupported) ctx.logger?.warn?.("[openviking:dsh] this DeepSeek Harness version is not supported (needs 0.1.7-rc.2 or later); the OpenViking plugin stays off");',
    'unsupported = true; return undefined; } if (unsupported || started.has(agent)) return undefined;',
    'started.add(agent); open.set(agent.session.id, agent.session); agent.ctx.effect(() => () => end(agent.session), "openvikingMemory.endSession()");',
    'await untilAborted((async () => { const output = await run("agent/created", agent.session, { resumed: source, idle: agent.status === "idle" });',
    'const message = host.emit("agent/created", output); if (message && !signal?.aborted && agent.status === "idle") agent.inject(message); })(), signal); return undefined; });',
    'ctx.on("agent/pre-step", async ({ agent, signal }, next) => { const decision = await next();',
    'if (unsupported || decision.kind !== "enter" || signal.aborted) return decision;',
    'const prompt = promptText(decision.messages); if (!prompt) return decision;',
    'const output = await run("agent/pre-step", agent.session, { prompt, agent, signal }); const message = host.emit("agent/pre-step", output);',
    'return message && !signal.aborted ? { ...decision, messages: [...decision.messages, message] } : decision; }, { prepend: true });',
    'ctx.on("session/event", (session, event) => { if (unsupported) return;',
    'const kind = event?.type === "compaction/start" ? "compaction/start" : CAPTURED_EVENTS.has(event?.type) ? "session/event" : "";',
    'if (kind) run(kind, session, { event }); });',
    'ctx.on("session/flush", async session => { await Promise.all(inFlight.get(session.id) || []); });',
    'const skipMemory = session => config.skipSubagentSessions && session?.header?.origin === "subagent";',
    'ctx.on("tools/pre-execute", guardVikingUri); ctx.on("tools/post-execute", noticeVikingUri);',
    'ctx.on("tools/execute", (exec, next) => (unsupported || skipMemory(exec.agent?.session) ? next() : fillHistorySession(ctx.tools, exec, next, ctx.sessions)));',
    'if (config.mcpEnabled === false) return; mountOpenVikingMcp(ctx, config); mountOpenVikingSkills(ctx); }',
  ].join("\n"));
  functionShape(tree, "untilAborted", [
    'function untilAborted(promise, signal) { if (!signal) return promise; if (signal.aborted) return Promise.resolve();',
    'return new Promise(resolve => { const onAbort = () => resolve(); signal.addEventListener("abort", onAbort, { once: true });',
    'promise.finally(() => { signal.removeEventListener("abort", onAbort); resolve(); }); }); }',
  ].join("\n"));
  const host = parseModule(hostSource);
  bindings(host, "@deepseek-ai/dsh-llm", ["createUserMessage", "boundContextSummary"]);
  functionShape(host, "pluginMessage", [
    'function pluginMessage(content, source) { return createUserMessage({ content: [{ type: "text", text: content }],',
    'source: { kind: OPENVIKING_PLUGIN_KIND, plugin: OPENVIKING_PLUGIN_SOURCE, ...source }, }); }',
  ].join("\n"));
  requireShape(property(declaration(host, "dsh"), "emit"), property(expression([
    '({ emit(event, output, payload = {}) { if (output.deny) return { kind: "deny", reason: output.deny };',
    'if (output.notice) { const uri = JSON.stringify(payload.tool?.arguments ?? "").match(/viking:\\/\\/[^\\s"\'`]*/)?.[0] || "a viking:// URI";',
    'return pluginMessage(output.notice, { form: "notice", summary: boundContextSummary(`OpenViking URI guard: shell command contains ${uri}`), }); }',
    'if (!output.context) return null; return pluginMessage(output.context, { form: event === "agent/created" ? "instructions" : "recall" }); } })',
  ].join("\n")), "emit"));
  const decode = parseModule(decodeSource);
  requireShape(declaration(decode, "OPENVIKING_PLUGIN_SOURCE"), expression('"openviking-memory"'));
  requireShape(declaration(decode, "OPENVIKING_PLUGIN_KIND"), expression('`plugin:${OPENVIKING_PLUGIN_SOURCE}`'));
}
