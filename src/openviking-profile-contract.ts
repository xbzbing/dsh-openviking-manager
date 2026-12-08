import { bindings, declaration, expression, functionShape, parseModule, requireShape, type Ast } from "./openviking-contract-ast.js";
import type { FlowShape } from "./openviking-flow-shape.js";

// The prompt path of the resume architectures: profile, archive and recall are
// sequenced, and a duplicate prompt is dropped before any of them runs.
const RESUME_PROMPT = [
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
].join("\n");

// The compacted-stage prompt path. Profile construction, hook-state persistence
// and failed-profile retry stay official; the audited differences are that a
// duplicate prompt no longer suppresses a stale or compacted profile, that
// profile/archive/recall are awaited together, and that the counterpart branch
// — unreachable for DSH, whose host contract refuses the `peer` fact — adds a
// per-peer profile.
const COMPACTED_PROMPT = [
  'async function promptSubmit(ctx) {',
  'const { host, read, logError } = ctx;',
  'const prompt = read.prompt || "";',
  'if (!prompt) return {};',
  'const context = await withAgentHookLock(host.id, ctx.stateKey, async (stateFile) => {',
  'const state = await readHookState(host.id, ctx.stateKey, ctx.cfg);',
  'const counterpart = host.facts?.peer === "counterpart";',
  'const peerId = ctx.peer?.peerId || "";',
  'const promptHash = stableHash(counterpart ? `${peerId}\\0${prompt}` : prompt);',
  'const now = Date.now();',
  'const duplicate = read.eventId',
  '? state.promptEventId === read.eventId && (!counterpart || state.promptPeer === peerId)',
  ': state.promptHash === promptHash && now - Number(state.promptAt || 0) < DUPLICATE_PROMPT_MS;',
  'const { compaction } = read;',
  'const compacted = compaction !== undefined && compaction !== state.profileCompaction;',
  'if (duplicate && !state.profileStale && !compacted) return "";',
  'const parts = [];',
  'const firstPrompt = host.facts?.profileAt === "firstPrompt";',
  'let profileInjected = Boolean(state.profileInjected);',
  'let profileStale = Boolean(state.profileStale) || compacted;',
  'const profiledPeers = new Set(compacted ? [] : state.profiledPeers || []);',
  'const profiles = async () => {',
  'const blocks = [];',
  'if (profileStale || (firstPrompt && !profileInjected)) {',
  'const profile = await profileBlock(ctx);',
  'if (profile) { blocks.push(profile); profileInjected = true; profileStale = false; }',
  '}',
  'if (counterpart && peerId && !profiledPeers.has(peerId)) {',
  'const profile = await profileBlock(ctx, { peerOnly: true, userOnly: false });',
  'if (profile) { blocks.push(profile); profiledPeers.add(peerId); }',
  '}',
  'return blocks;',
  '};',
  'const recall = async () => {',
  'if (state.promptHash === promptHash && state.recallBlock) return state.recallBlock;',
  'const details = await recallDetailsForPrompt(ctx.fetchJSON, ctx.cfg, prompt, ctx.cwd, ctx.log, {',
  'sessionId: ctx.sessionId, peer: ctx.peer, strictPeerScope: counterpart || host.facts?.strictPeerScope,',
  'runCompressor: await host.compress?.(ctx.cfg, ctx.log, ctx),',
  '}).catch((error) => { logError("recall", error); return { block: "", stage: "error" }; });',
  'ctx.outcome.recall = { ...details, block: undefined, latencyMs: Date.now() - now };',
  'return details.block || null;',
  '};',
  'const [profileBlocks, archive, recallBlock] = await Promise.all([',
  'profiles(),',
  'state.archivePending ? archiveBlock(ctx, Math.floor((Number(ctx.cfg.sessionStartMaxBytes) || 0) / 2), true).catch(() => "") : "",',
  'recall(),',
  ']);',
  'parts.push(...profileBlocks);',
  'if (archive) parts.push(contextBlock("session-start", archive));',
  'if (recallBlock) parts.push(recallBlock);',
  'const delivered = deliverPointer(ctx, state);',
  'if (delivered.pointer) parts.push(delivered.pointer);',
  'if (read.note && isCaptureEnabled(ctx.cfg)) await appendNote(stateFile, read.note, now);',
  'await writeHookState(host.id, ctx.stateKey, {',
  '...delivered.state, promptHash, promptEventId: read.eventId || "", promptAt: now,',
  '...(counterpart ? { promptPeer: peerId, profiledPeers: [...profiledPeers] } : {}),',
  'recallBlock, profileStale, archivePending: undefined,',
  '...(compaction !== undefined ? { profileCompaction: compaction } : {}),',
  '...(firstPrompt ? { profileInjected } : {}),',
  '}, ctx.cfg);',
  'return parts.join("\\n\\n");',
  '}, { hookStateDir: ctx.cfg.hookStateDir });',
  'return context ? { context } : {};',
  '}',
].join("\n");

const RESUME_PROFILE = 'async function profile(ctx, cfg = ctx.cfg) { return buildAgentProfile(ctx.fetchJSON, cfg, ctx.cwd).catch((error) => { ctx.logError("profile", error); return null; }); }';
const COMPACTED_PROFILE = [
  'async function profile(ctx, cfg = ctx.cfg, options = {}) {',
  'return buildAgentProfile(ctx.fetchJSON, cfg, ctx.cwd, {',
  'peer: ctx.peer, userOnly: ctx.host.facts?.peer === "counterpart", ...options,',
  '}).catch((error) => { ctx.logError("profile", error); return null; });',
  '}',
].join("\n");

const RESUME_PROFILE_BLOCK = 'async function profileBlock(ctx) { return contextBlock("session-start", await profile(ctx)); }';
const COMPACTED_PROFILE_BLOCK = 'async function profileBlock(ctx, options = {}) { return contextBlock("session-start", await profile(ctx, ctx.cfg, options)); }';

const RESUME_START = [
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
].join("\n");

const COMPACTED_START = [
  'async function sessionStart(ctx) {',
  'const { host, log, logError } = ctx;',
  'const context = await withAgentHookLock(host.id, ctx.stateKey, async () => {',
  'const state = await readHookState(host.id, ctx.stateKey, ctx.cfg);',
  'const now = Date.now();',
  'const reaches = reachesModel(ctx);',
  'const delivered = reaches ? deliverPointer(ctx, state) : { pointer: "", state: deferContext(ctx, state) };',
  'let next = delivered.state;',
  'const answersCompaction = reaches && contextEvent(ctx) === "compact";',
  'if (now - Number(state.lastSessionStartAt || 0) < DUPLICATE_START_MS && !answersCompaction && reaches) {',
  'if (next !== state) await writeHookState(host.id, ctx.stateKey, next, ctx.cfg);',
  'return delivered.pointer;',
  '}',
  'next = { ...next, lastSessionStartAt: now,',
  '...(answersCompaction && host.facts?.peer === "counterpart" ? { profiledPeers: [] } : {}),',
  '};',
  'await writeHookState(host.id, ctx.stateKey, next, ctx.cfg);',
  'if (isCaptureEnabled(ctx.cfg)) {',
  'await replayAgentPending(ctx.fetchJSON, log, { limit: host.facts?.replayLimit, pendingDir: ctx.cfg.pendingDir })',
  '.catch((error) => logError("pending", error));',
  '}',
  'if (!reaches) return "";',
  'const opened = await opening(ctx, delivered.pointer, next.profileHash);',
  'if (opened.profileHash !== next.profileHash || next.archivePending) {',
  'await writeHookState(host.id, ctx.stateKey, { ...next, profileHash: opened.profileHash, archivePending: undefined }, ctx.cfg);',
  '}',
  'return [opened.block, delivered.pointer].filter(Boolean).join("\\n\\n");',
  '}, { hookStateDir: ctx.cfg.hookStateDir });',
  'return context ? { context } : {};',
  '}',
].join("\n");

// Only the compacted-stage architecture answers an after-compaction event from
// start.mjs. DSH never reaches it: the host contract pins an event map without
// a `compacted` stage, so stageOf returns "" before this runs.
const COMPACTED_SESSION_COMPACTED = [
  'async function sessionCompacted(ctx) {',
  'const context = await withAgentHookLock(ctx.host.id, ctx.stateKey, async () => {',
  'const state = await readHookState(ctx.host.id, ctx.stateKey, ctx.cfg);',
  'const delivered = deliverPointer(ctx, deferContext(ctx, state));',
  'await writeHookState(ctx.host.id, ctx.stateKey, delivered.state, ctx.cfg);',
  'return delivered.pointer;',
  '}, { hookStateDir: ctx.cfg.hookStateDir });',
  'return context ? { context } : {};',
  '}',
].join("\n");

const RESUME_CONTEXT_EVENT = 'function contextEvent(ctx) { if (ctx.stage === "compactSoon") return "compact"; return ctx.read.resumed || ""; }';
const COMPACTED_CONTEXT_EVENT = 'function contextEvent(ctx) { if (ctx.stage === "compactSoon" || ctx.stage === "compacted") return "compact"; return ctx.read.resumed || ""; }';

const COMPACTED_DEFER = [
  'function deferContext(ctx, state) {',
  'const kind = contextEvent(ctx);',
  'if (!kind) return state;',
  'let next = state;',
  'const pointer = pointerEnabled(ctx) ? pointerFor(ctx, state, kind) : "";',
  'if (pointer) next = { ...next, historyPointer: pointer };',
  'if (kind === "compact" && ctx.host.facts?.compactionDropsProfile) next = { ...next, profileStale: true };',
  'if (kind === "compact" && ctx.host.facts?.peer === "counterpart") {',
  'next = { ...next, profiledPeers: [], promptHash: undefined, promptEventId: undefined };',
  '}',
  'if (ctx.cfg.resumeArchiveInject && !next.archivePending) next = { ...next, archivePending: true };',
  'return next;',
  '}',
].join("\n");

const RESUME_AGENT_PROFILE = [
  'async function buildAgentProfile(fetchJSON, cfg, cwd) { if (cfg.noAutoInject) return null;',
  'const peer = resolveEffectivePeerId({ cfg, cwd }); const profile = await buildProfileBlock(fetchJSON, cfg.profileTokenBudget, peer.peerId, cfg);',
  'return profile?.block || null; }',
].join("\n");

const COMPACTED_AGENT_PROFILE = [
  'async function buildAgentProfile(fetchJSON, cfg, cwd, options = {}) {',
  'if (cfg.noAutoInject) return null;',
  'const peer = options.peer ?? resolveEffectivePeerId({ cfg, cwd });',
  'const profile = await buildProfileBlock(fetchJSON, cfg.profileTokenBudget, peer.peerId, { ...cfg, ...options });',
  'return profile?.block || null;',
  '}',
].join("\n");

/** Opaque compaction identifiers must remain equality-only state markers.
 * Profile construction/retry, note capture and state persistence are protected
 * together; unrelated declarations and comments are outside this grammar. */
export function verifyProfileContract(files: Record<string, string>, shape: FlowShape): void {
  const compacted = shape === "compacted-stage";
  const prompt = parseModule(files["shared/flow/prompt.mjs"]!);
  bindings(prompt, "../agent-hook-runtime.mjs", ["readHookState", "recallDetailsForPrompt", "stableHash", "withAgentHookLock", "writeHookState"]);
  bindings(prompt, "../capture-utils.mjs", ["isCaptureEnabled"]);
  bindings(prompt, "./notes.mjs", ["appendNote"]);
  bindings(prompt, "./pointer.mjs", ["deliverPointer"]);
  bindings(prompt, "./start.mjs", ["archiveBlock", "contextBlock", "profileBlock"]);
  requireShape(declaration(prompt, "DUPLICATE_PROMPT_MS"), expression("500"));
  functionShape(prompt, "promptSubmit", compacted ? COMPACTED_PROMPT : RESUME_PROMPT);
  verifyStart(files, shape);
  verifyPointer(files["shared/flow/pointer.mjs"]!, shape);
  functionShape(parseModule(files["shared/capture-utils.mjs"]!), "isCaptureEnabled", [
    'function isCaptureEnabled(cfg = {}) { for (const value of [cfg.enabled, cfg.autoCapture, cfg.capture, cfg.syncTurns]) {',
    'if (value === false) return false; if (value && typeof value === "object" && !Array.isArray(value) && value.enabled === false) return false;',
    '} return true; }',
  ].join("\n"));
  const runtime = parseModule(files["shared/agent-hook-runtime.mjs"]!);
  bindings(runtime, "./profile-inject.mjs", ["buildProfileBlock"]);
  bindings(runtime, "./workspace-peer.mjs", ["resolveEffectivePeerId"]);
  functionShape(runtime, "buildAgentProfile", compacted ? COMPACTED_AGENT_PROFILE : RESUME_AGENT_PROFILE);
}

function verifyStart(files: Record<string, string>, shape: FlowShape): void {
  const compacted = shape === "compacted-stage";
  const start = parseModule(files["shared/flow/start.mjs"]!);
  bindings(start, "../agent-hook-runtime.mjs", ["buildAgentProfile", "getAgentSessionContext", "readHookState", "replayAgentPending", "stableHash", "withAgentHookLock", "writeHookState"]);
  bindings(start, "../capture-utils.mjs", ["isCaptureEnabled"]);
  bindings(start, "../profile-inject.mjs", ["truncateToBytes"]);
  bindings(start, "./pointer.mjs", ["contextEvent", "deferContext", "deliverPointer", "reachesModel"]);
  requireShape(declaration(start, "contextBlock"), expression('(source, body) => (body ? `<openviking-context source="${source}">\\n${body}\\n</openviking-context>` : "")'));
  functionShape(start, "profile", compacted ? COMPACTED_PROFILE : RESUME_PROFILE);
  functionShape(start, "profileBlock", compacted ? COMPACTED_PROFILE_BLOCK : RESUME_PROFILE_BLOCK);
  functionShape(start, "archiveBlock", [
    'async function archiveBlock(ctx, maxBytes, owed = false) { if (!ctx.cfg.resumeArchiveInject || !(owed || contextEvent(ctx))) return "";',
    'const context = await getAgentSessionContext(ctx.fetchJSON, ctx.sessionId, ctx.cfg.resumeContextBudget);',
    'let overview = String(context?.latest_archive_overview || "").trim(); if (!overview) return "";',
    'const cut = truncateToBytes(overview, maxBytes); if (cut !== overview) {',
    'overview = `${cut}\\nMore detail: read viking://~/sessions/${ctx.sessionId}/history/ with the OpenViking MCP read tool.`; }',
    'return `<session-archive>\\n  <archive-overview>${overview}</archive-overview>\\n</session-archive>`; }',
  ].join("\n"));
  requireShape(declaration(start, "DUPLICATE_START_MS"), expression("2000"));
  // The resume hold predicate is part of the audited shape: the inline
  // architecture decides from the read alone, the later ones consult a host
  // fact the DSH host contract refuses. No release version branching.
  const openingPrefix = [
    'const max = Number(ctx.cfg.sessionStartMaxBytes) || 0;',
    'const archive = await archiveBlock(ctx, Math.floor(max / 2));',
    'const room = max > 0 ? Math.max(1, max - bytes(archive) - bytes(pointer) - 100) : 0;',
    'let text = await profile(ctx, { ...ctx.cfg, sessionStartMaxBytes: room });',
    'const profileHash = text ? stableHash(text) : sentHash;',
  ];
  const middle = shape === "inline-resume"
    ? 'if (text && ctx.read.resumed === "resume" && profileHash === sentHash) text = null;'
    : 'const held = ctx.read.resumed === "resume" && !ctx.host.facts?.resumeDropsStart; if (text && held && profileHash === sentHash) text = null;';
  const suffix = 'return { block: contextBlock("session-start", [text, archive].filter(Boolean).join("\\n")), profileHash };';
  requireShape(declaration(start, "opening"), declaration(parseModule('async function opening(ctx, pointer, sentHash) {' + openingPrefix.join("\n") + middle + suffix + '}'), "opening"));
  requireShape(declaration(start, "bytes"), expression('(text) => Buffer.byteLength(text || "", "utf8")'));
  functionShape(start, "sessionStart", compacted ? COMPACTED_START : RESUME_START);
  if (compacted) functionShape(start, "sessionCompacted", COMPACTED_SESSION_COMPACTED);
}

function verifyPointer(source: string, shape: FlowShape): void {
  const compacted = shape === "compacted-stage";
  const tree = parseModule(source);
  bindings(tree, "../capture-utils.mjs", ["isCaptureEnabled"]);
  bindings(tree, "../session-history-pointer.mjs", ["formatSessionHistoryPointer"]);
  functionShape(tree, "contextEvent", compacted ? COMPACTED_CONTEXT_EVENT : RESUME_CONTEXT_EVENT);
  functionShape(tree, "reachesModel", 'function reachesModel(ctx) { if (ctx.stage === "prompt") return true; if (ctx.read.defer) return false; if (ctx.stage === "start") return ctx.host.facts?.profileAt !== "firstPrompt"; return ctx.stage === "compacted"; }');
  functionShape(tree, "pointerEnabled", 'function pointerEnabled(ctx) { return Boolean(ctx.cfg.sessionHistoryPointer) && isCaptureEnabled(ctx.cfg); }');
  const generic = shape !== "inline-resume";
  functionShape(tree, "pointerFor", generic
    ? 'function pointerFor(ctx, state, kind) { if (kind !== "resume") return kind; if (state.historyPointer) return ""; return state.historyPointerSent && !ctx.host.facts?.resumeDropsStart ? "" : kind; }'
    : 'function pointerFor(state, kind) { return kind === "resume" && (state.historyPointerSent || state.historyPointer) ? "" : kind; }');
  const arg = generic ? "ctx, " : "";
  functionShape(tree, "deferContext", compacted ? COMPACTED_DEFER : [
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
