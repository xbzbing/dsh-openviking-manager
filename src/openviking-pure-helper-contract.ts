// Source-derived OpenViking grammar patterns: Apache-2.0; see THIRD_PARTY_NOTICES.md.
import { bindings, declaration, expression, functionShape, parseModule, requireShape, same, type Ast } from "./openviking-contract-ast.js";
import { referenceNames } from "./openviking-scope-contract.js";

/** Complete small helper grammars prove their data origins and argument paths
 * together. A known operation in an unused variable cannot certify the value
 * actually consumed by a coercion. No whole-file hashes or release whitelist. */
export function verifyPureHelpers(files: Record<string, string>): void {
  const runtime = parseModule(files["shared/agent-hook-runtime.mjs"]!);
  verifyCwd(runtime);
  functionShape(runtime, "resolveNativeSessionId", [
    'function resolveNativeSessionId(input = {}) {',
    'const direct = input.conversation_id || input.session_id || input.sessionId || input.generation_id;',
    'if (direct) return safePart(direct); const transcript = input.transcript_path || input.transcriptPath;',
    'if (transcript) { const match = String(transcript).match(/([0-9a-f]{8}-[0-9a-f-]{20,})/i);',
    'return safePart(match?.[1] || stableHash(transcript).slice(0, 24)); }',
    'const cwd = resolveAgentCwd(input); return `cwd-${stableHash(cwd).slice(0, 20)}`; }',
  ].join("\n"));
  functionShape(runtime, "safePart", 'function safePart(value) { return String(value || "unknown").replace(/[^A-Za-z0-9._-]/g, "-"); }');
  functionShape(runtime, "stableHash", 'function stableHash(...values) { return createHash("sha256").update(values.map(value => String(value ?? "")).join("\\n")).digest("hex"); }');
  verifyModel(parseModule(files["shared/session-model.mjs"]!));
  verifyDshIds(parseModule(files["session-id.mjs"]!));
}

function verifyCwd(tree: Ast): void {
  const actual = declaration(tree, "resolveAgentCwd");
  const expected = declaration(parseModule([
    'function resolveAgentCwd(input = {}) {',
    'const workspaceRoots = Array.isArray(input.workspace_roots) ? input.workspace_roots : Array.isArray(input.workspaceRoots) ? input.workspaceRoots : [];',
    'return String(input.cwd || workspaceRoots.find(value => typeof value === "string" && value.trim()) || process.env.CURSOR_PROJECT_DIR || process.cwd()); }',
  ].join("\n")), "resolveAgentCwd");
  // Explicit compatibility edge: an unused conversion of the same validated
  // host cwd may precede its normal preparation. It cannot shadow a consumed
  // identifier, acquire a new origin, or replace a statement of the real spine.
  const body = [...(actual.body?.body || [])];
  const first = body[0];
  const value = first?.declarations?.[0];
  if (first?.type === "VariableDeclaration" && first.kind === "const" && first.declarations.length === 1
    && value.id.type === "Identifier" && same(value.init, expression('String(input.cwd || "")'))
    && !referenceNames(actual).includes(value.id.name)) body.shift();
  requireShape({ ...actual, body: { ...actual.body, body } }, expected);
}

function verifyModel(tree: Ast): void {
  functionShape(tree, "deriveHarnessSessionId", [
    'function deriveHarnessSessionId(prefix, sessionId, suffix = "") {',
    'if (!prefix || typeof prefix !== "string") { throw new Error("deriveHarnessSessionId requires a non-empty prefix"); }',
    'if (!sessionId || typeof sessionId !== "string") { throw new Error("deriveHarnessSessionId requires a non-empty sessionId"); }',
    'const base = `${prefix}${sessionId}`; if (!suffix) return base;',
    'const normalized = String(suffix).replace(/:/g, "-").replace(/[^A-Za-z0-9._-]/g, "-"); return `${base}__${normalized}`; }',
  ].join("\n"));
  functionShape(tree, "isBypassed", [
    'function isBypassed(cfg, { sessionId, cwd } = {}) { if (cfg.bypassSession) return true;',
    'const patterns = cfg.bypassSessionPatterns || []; if (patterns.length === 0) return false;',
    'const slashCwd = typeof cwd === "string" && cwd.includes("\\\\") ? cwd.replace(/\\\\/g, "/") : "";',
    'const haystacks = [sessionId, cwd, slashCwd].filter(Boolean);',
    'for (const pat of patterns) { const re = globToRe(pat); if (haystacks.some(h => re.test(h))) return true; } return false; }',
  ].join("\n"));
  functionShape(tree, "globToRe", [
    'function globToRe(glob) { let re = "^"; for (let i = 0; i < glob.length; i++) { const c = glob[i];',
    'if (c === "*") { if (glob[i + 1] === "*") { re += ".*"; i++; } else re += "[^/]*"; }',
    'else if (/[.+?^${}()|[\\]\\\\]/.test(c)) { re += "\\\\" + c; } else { re += c; }',
    '} re += "$"; return new RegExp(re); }',
  ].join("\n"));
}

function verifyDshIds(tree: Ast): void {
  bindings(tree, "node:crypto", ["createHash"]);
  bindings(tree, "./shared/session-model.mjs", ["deriveHarnessSessionId"]);
  for (const name of ["WINDOWS_UNSAFE", "WINDOWS_UNSAFE_TRAILING"]) {
    const regex = declaration(tree, name);
    if (regex.type !== "Literal" || !regex.regex) throw new Error("contract native id regex");
  }
  functionShape(tree, "deriveDshSessionId", [
    'function deriveDshSessionId(sessionId) { const original = deriveHarnessSessionId("dsh-", String(sessionId));',
    'const portable = original.replace(WINDOWS_UNSAFE, "_").replace(WINDOWS_UNSAFE_TRAILING, match => "_".repeat(match.length));',
    'if (portable === original) return original;',
    'const digest = createHash("sha256").update(original).digest("hex").slice(0, 12); return `${portable}__${digest}`; }',
  ].join("\n"));
}
