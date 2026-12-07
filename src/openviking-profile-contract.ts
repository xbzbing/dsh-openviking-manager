import { bindings, declaration, expression, functionShape, parseModule, requireShape, same } from "./openviking-contract-ast.js";

/** Opaque compaction identifiers must remain equality-only state markers.
 * Profile construction/retry, note capture and state persistence are protected
 * together; unrelated declarations and comments are outside this grammar. */
export function verifyProfileContract(files: Record<string, string>): void {
  const prompt = parseModule(files["shared/flow/prompt.mjs"]!);
  bindings(prompt, "../agent-hook-runtime.mjs", ["readHookState", "recallDetailsForPrompt", "stableHash", "withAgentHookLock", "writeHookState"]);
  bindings(prompt, "../capture-utils.mjs", ["isCaptureEnabled"]);
  bindings(prompt, "./notes.mjs", ["appendNote"]);
  bindings(prompt, "./pointer.mjs", ["deliverPointer"]);
  bindings(prompt, "./start.mjs", ["archiveBlock", "contextBlock", "profileBlock"]);
  requireShape(declaration(prompt, "DUPLICATE_PROMPT_MS"), expression("500"));
  functionShape(prompt, "promptSubmit", [
    'async function promptSubmit(ctx) { const { host, read, logError } = ctx; const prompt = read.prompt || ""; if (!prompt) return {};',
    'const context = await withAgentHookLock(host.id, ctx.stateKey, async (stateFile) => {',
    'const state = await readHookState(host.id, ctx.stateKey); const promptHash = stableHash(prompt); const now = Date.now();',
    'const duplicate = read.eventId ? state.promptEventId === read.eventId : state.promptHash === promptHash && now - Number(state.promptAt || 0) < DUPLICATE_PROMPT_MS;',
    'if (duplicate) return ""; const parts = []; const firstPrompt = host.facts?.profileAt === "firstPrompt";',
    'let profileInjected = Boolean(state.profileInjected); const { compaction } = read;',
    'let profileStale = Boolean(state.profileStale) || (compaction !== undefined && compaction !== state.profileCompaction);',
    'if (profileStale || (firstPrompt && !profileInjected)) { const profile = await profileBlock(ctx);',
    'if (profile) { parts.push(profile); profileInjected = true; profileStale = false; } }',
    'if (state.archivePending) { const max = Number(ctx.cfg.sessionStartMaxBytes) || 0;',
    'const archive = await archiveBlock(ctx, Math.floor(max / 2), true).catch(() => ""); if (archive) parts.push(contextBlock("session-start", archive)); }',
    'let recallBlock = state.promptHash === promptHash ? state.recallBlock : "";',
    'if (!recallBlock) { const recall = await recallDetailsForPrompt(ctx.fetchJSON, ctx.cfg, prompt, ctx.cwd, ctx.log, {',
    'sessionId: ctx.sessionId, runCompressor: await host.compress?.(ctx.cfg, ctx.log, ctx),',
    '}).catch((error) => { logError("recall", error); return { block: "", stage: "error" }; });',
    'recallBlock = recall.block || null; ctx.outcome.recall = { ...recall, block: undefined, latencyMs: Date.now() - now }; }',
    'if (recallBlock) parts.push(recallBlock); const delivered = deliverPointer(ctx, state);',
    'if (delivered.pointer) parts.push(delivered.pointer);',
    'if (read.note && isCaptureEnabled(ctx.cfg)) await appendNote(stateFile, read.note, now);',
    'await writeHookState(host.id, ctx.stateKey, { ...delivered.state, promptHash, promptEventId: read.eventId || "", promptAt: now, recallBlock,',
    'profileStale, archivePending: undefined, ...(compaction !== undefined ? { profileCompaction: compaction } : {}),',
    '...(firstPrompt ? { profileInjected } : {}), }); return parts.join("\\n\\n"); }); return context ? { context } : {}; }',
  ].join("\n"));
  verifyStart(files);
  verifyPointer(files["shared/flow/pointer.mjs"]!);
  functionShape(parseModule(files["shared/capture-utils.mjs"]!), "isCaptureEnabled", [
    'function isCaptureEnabled(cfg = {}) { for (const value of [cfg.enabled, cfg.autoCapture, cfg.capture, cfg.syncTurns]) {',
    'if (value === false) return false; if (value && typeof value === "object" && !Array.isArray(value) && value.enabled === false) return false;',
    '} return true; }',
  ].join("\n"));
  const runtime = parseModule(files["shared/agent-hook-runtime.mjs"]!);
  bindings(runtime, "./profile-inject.mjs", ["buildProfileBlock"]);
  bindings(runtime, "./workspace-peer.mjs", ["resolveEffectivePeerId"]);
  functionShape(runtime, "buildAgentProfile", [
    'async function buildAgentProfile(fetchJSON, cfg, cwd) { if (cfg.noAutoInject) return null;',
    'const peer = resolveEffectivePeerId({ cfg, cwd }); const profile = await buildProfileBlock(fetchJSON, cfg.profileTokenBudget, peer.peerId, cfg);',
    'return profile?.block || null; }',
  ].join("\n"));
}

function verifyStart(files: Record<string, string>): void {
  const start = parseModule(files["shared/flow/start.mjs"]!);
  bindings(start, "../agent-hook-runtime.mjs", ["buildAgentProfile", "getAgentSessionContext", "readHookState", "replayAgentPending", "stableHash", "withAgentHookLock", "writeHookState"]);
  bindings(start, "../capture-utils.mjs", ["isCaptureEnabled"]);
  bindings(start, "../profile-inject.mjs", ["truncateToBytes"]);
  bindings(start, "./pointer.mjs", ["contextEvent", "deferContext", "deliverPointer", "reachesModel"]);
  requireShape(declaration(start, "contextBlock"), expression('(source, body) => (body ? `<openviking-context source="${source}">\\n${body}\\n</openviking-context>` : "")'));
  functionShape(start, "profile", 'async function profile(ctx, cfg = ctx.cfg) { return buildAgentProfile(ctx.fetchJSON, cfg, ctx.cwd).catch((error) => { ctx.logError("profile", error); return null; }); }');
  functionShape(start, "profileBlock", 'async function profileBlock(ctx) { return contextBlock("session-start", await profile(ctx)); }');
  functionShape(start, "archiveBlock", [
    'async function archiveBlock(ctx, maxBytes, owed = false) { if (!ctx.cfg.resumeArchiveInject || !(owed || contextEvent(ctx))) return "";',
    'const context = await getAgentSessionContext(ctx.fetchJSON, ctx.sessionId, ctx.cfg.resumeContextBudget);',
    'let overview = String(context?.latest_archive_overview || "").trim(); if (!overview) return "";',
    'const cut = truncateToBytes(overview, maxBytes); if (cut !== overview) {',
    'overview = `${cut}\\nMore detail: read viking://~/sessions/${ctx.sessionId}/history/ with the OpenViking MCP read tool.`; }',
    'return `<session-archive>\\n  <archive-overview>${overview}</archive-overview>\\n</session-archive>`; }',
  ].join("\n"));
  requireShape(declaration(start, "DUPLICATE_START_MS"), expression("2000"));
  // The only accepted alternative is an audited generic-resume hold predicate.
  // DSH has no resumeDropsStart fact (verified in the host contract), so these
  // two grammars are equivalent for this adapter. No release version branching.
  const openingPrefix = [
    'const max = Number(ctx.cfg.sessionStartMaxBytes) || 0;',
    'const archive = await archiveBlock(ctx, Math.floor(max / 2));',
    'const room = max > 0 ? Math.max(1, max - bytes(archive) - bytes(pointer) - 100) : 0;',
    'let text = await profile(ctx, { ...ctx.cfg, sessionStartMaxBytes: room });',
    'const profileHash = text ? stableHash(text) : sentHash;',
  ];
  const suffix = 'return { block: contextBlock("session-start", [text, archive].filter(Boolean).join("\\n")), profileHash };';
  const alternatives = [
    'if (text && ctx.read.resumed === "resume" && profileHash === sentHash) text = null;',
    'const held = ctx.read.resumed === "resume" && !ctx.host.facts?.resumeDropsStart; if (text && held && profileHash === sentHash) text = null;',
  ].map(middle => declaration(parseModule('async function opening(ctx, pointer, sentHash) {' + openingPrefix.join("\n") + middle + suffix + '}'), "opening"));
  if (!alternatives.some(shape => same(declaration(start, "opening"), shape))) throw new Error("contract resume");
  requireShape(declaration(start, "bytes"), expression('(text) => Buffer.byteLength(text || "", "utf8")'));
  functionShape(start, "sessionStart", [
    'async function sessionStart(ctx) { const { host, log, logError } = ctx;',
    'const context = await withAgentHookLock(host.id, ctx.stateKey, async () => { const state = await readHookState(host.id, ctx.stateKey);',
    'const now = Date.now(); const reaches = reachesModel(ctx);',
    'const delivered = reaches ? deliverPointer(ctx, state) : { pointer: "", state: deferContext(ctx, state) };',
    'let next = delivered.state; const answersCompaction = reaches && contextEvent(ctx) === "compact";',
    'if (now - Number(state.lastSessionStartAt || 0) < DUPLICATE_START_MS && !answersCompaction) {',
    'if (next !== state) await writeHookState(host.id, ctx.stateKey, next); return delivered.pointer; }',
    'next = { ...next, lastSessionStartAt: now }; await writeHookState(host.id, ctx.stateKey, next);',
    'if (isCaptureEnabled(ctx.cfg)) { await replayAgentPending(ctx.fetchJSON, log, { limit: host.facts?.replayLimit }).catch((error) => logError("pending", error)); }',
    'if (!reaches) return ""; const opened = await opening(ctx, delivered.pointer, next.profileHash);',
    'if (opened.profileHash !== next.profileHash || next.archivePending) { await writeHookState(host.id, ctx.stateKey, { ...next, profileHash: opened.profileHash, archivePending: undefined }); }',
    'return [opened.block, delivered.pointer].filter(Boolean).join("\\n\\n"); }); return context ? { context } : {}; }',
  ].join("\n"));
}

function verifyPointer(source: string): void {
  const tree = parseModule(source);
  bindings(tree, "../capture-utils.mjs", ["isCaptureEnabled"]);
  bindings(tree, "../session-history-pointer.mjs", ["formatSessionHistoryPointer"]);
  functionShape(tree, "contextEvent", 'function contextEvent(ctx) { if (ctx.stage === "compactSoon") return "compact"; return ctx.read.resumed || ""; }');
  functionShape(tree, "reachesModel", 'function reachesModel(ctx) { if (ctx.stage === "prompt") return true; if (ctx.read.defer) return false; if (ctx.stage === "start") return ctx.host.facts?.profileAt !== "firstPrompt"; return ctx.stage === "compacted"; }');
  functionShape(tree, "pointerEnabled", 'function pointerEnabled(ctx) { return Boolean(ctx.cfg.sessionHistoryPointer) && isCaptureEnabled(ctx.cfg); }');
  const original = 'function pointerFor(state, kind) { return kind === "resume" && (state.historyPointerSent || state.historyPointer) ? "" : kind; }';
  const generic = 'function pointerFor(ctx, state, kind) { if (kind !== "resume") return kind; if (state.historyPointer) return ""; return state.historyPointerSent && !ctx.host.facts?.resumeDropsStart ? "" : kind; }';
  const legacyShape = declaration(parseModule(original), "pointerFor");
  const newerShape = declaration(parseModule(generic), "pointerFor");
  const actual = declaration(tree, "pointerFor");
  if (!same(actual, legacyShape) && !same(actual, newerShape)) throw new Error("contract pointer resume");
  const arg = same(actual, newerShape) ? "ctx, " : "";
  functionShape(tree, "deferContext", [
    'function deferContext(ctx, state) { const kind = contextEvent(ctx); if (!kind) return state; let next = state;',
    `const pointer = pointerEnabled(ctx) ? pointerFor(${arg}state, kind) : "";`,
    'if (pointer) next = { ...next, historyPointer: pointer };',
    'if (kind === "compact" && ctx.host.facts?.compactionDropsProfile) next = { ...next, profileStale: true };',
    'if (ctx.cfg.resumeArchiveInject && !next.archivePending) next = { ...next, archivePending: true }; return next; }',
  ].join("\n"));
  functionShape(tree, "deliverPointer", [
    'function deliverPointer(ctx, state) {',
    `const kind = pointerEnabled(ctx) ? pointerFor(${arg}state, contextEvent(ctx)) || state.historyPointer || "" : "";`,
    'if (!kind) return { pointer: "", state }; return { pointer: formatPointer(ctx, kind), state: { ...state, historyPointer: undefined, historyPointerSent: true } }; }',
  ].join("\n"));
}
