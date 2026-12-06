import { bindings, declaration, expression, parseModule, requireShape, walk, type Ast } from "./openviking-contract-ast.js";
import { assertCalls, receivers } from "./openviking-call-verifier.js";

/** Small data-origin contracts for the synchronous identifier/string helpers.
 * These preserve known native receivers and callback bindings, without freezing
 * complete functions or attempting arbitrary JS abstract interpretation. */
export function verifyPureHelpers(files: Record<string, string>): void {
  const runtime = moduleOf(files, "shared/agent-hook-runtime.mjs");
  const cwd = declaration(runtime, "resolveAgentCwd");
  params(cwd, "(input = {}) => {}");
  constant(cwd, "workspaceRoots", 'Array.isArray(input.workspace_roots) ? input.workspace_roots : Array.isArray(input.workspaceRoots) ? input.workspaceRoots : []');
  const find = callback(cwd, "find", 'value => typeof value === "string" && value.trim()');
  assertCalls(cwd, { calls: ["Array.isArray", "String", "process.cwd"], methods: receivers({ find: ["workspaceRoots"], trim: ["value"] }), callbacks: [find], readonlyBindings: ["input", "workspaceRoots"] });
  const native = declaration(runtime, "resolveNativeSessionId");
  params(native, "(input = {}) => {}");
  constant(native, "direct", "input.conversation_id || input.session_id || input.sessionId || input.generation_id");
  constant(native, "transcript", "input.transcript_path || input.transcriptPath");
  constant(native, "cwd", "resolveAgentCwd(input)");
  assertCalls(native, { calls: ["String", "safePart", "stableHash", "resolveAgentCwd"], methods: receivers({ match: ["String(transcript)"], slice: ["stableHash(transcript)", "stableHash(cwd)"] }), readonlyBindings: ["input", "direct", "transcript", "cwd"] });
  const safe = declaration(runtime, "safePart");
  params(safe, "value => {}");
  assertCalls(safe, { calls: ["String"], methods: receivers({ replace: ['String(value || "unknown")'] }), readonlyBindings: ["value"] });
  const hash = declaration(runtime, "stableHash");
  params(hash, "(...values) => {}");
  const map = callback(hash, "map", 'value => String(value ?? "")');
  assertCalls(hash, { calls: ["createHash", "String"], methods: receivers({ update: ['createHash("sha256")'], map: ["values"], join: ['values.map(value => String(value ?? ""))'], digest: ['createHash("sha256").update(values.map(value => String(value ?? "")).join("\\n"))'] }), callbacks: [map], readonlyBindings: ["values"] });
  verifyModel(moduleOf(files, "shared/session-model.mjs"));
  verifyDshIds(moduleOf(files, "session-id.mjs"));
}

function moduleOf(files: Record<string, string>, file: string): Ast {
  // Kept here to avoid passing mutable parse trees between independent checks.
  return parseModule(files[file]!);
}

function verifyModel(tree: Ast): void {
  const derive = declaration(tree, "deriveHarnessSessionId");
  params(derive, '(prefix, sessionId, suffix = "") => {}');
  constant(derive, "base", "`${prefix}${sessionId}`");
  constant(derive, "normalized", 'String(suffix).replace(/:/g, "-").replace(/[^A-Za-z0-9._-]/g, "-")');
  assertCalls(derive, { calls: ["String"], constructors: ["Error"], methods: receivers({ replace: ["String(suffix)", 'String(suffix).replace(/:/g, "-")'] }), readonlyBindings: ["prefix", "sessionId", "suffix", "base", "normalized"] });
  const bypass = declaration(tree, "isBypassed");
  params(bypass, "(cfg, { sessionId, cwd } = {}) => {}");
  constant(bypass, "patterns", "cfg.bypassSessionPatterns || []");
  constant(bypass, "haystacks", "[sessionId, cwd, slashCwd].filter(Boolean)");
  constant(bypass, "re", "globToRe(pat)");
  const some = callback(bypass, "some", "h => re.test(h)");
  assertCalls(bypass, { calls: ["globToRe"], methods: receivers({ includes: ["cwd"], replace: ["cwd"], filter: ["[sessionId, cwd, slashCwd]"], some: ["haystacks"], test: ["re"] }), callbacks: [some], readonlyBindings: ["cfg", "sessionId", "cwd", "patterns", "haystacks", "re"], iterables: [expression("patterns")] });
  const glob = declaration(tree, "globToRe");
  params(glob, "glob => {}");
  const loops = glob.body.body.filter((node: Ast) => node.type === "ForStatement");
  if (loops.length !== 1) throw new Error("contract glob loop");
  const header = parseModule('function expected(glob) { for (let i = 0; i < glob.length; i++) {} }').body[0].body.body[0];
  for (const field of ["init", "test", "update"]) requireShape(loops[0][field], header[field]);
  const regexes: Ast[] = [];
  walk(glob, node => { if (node.type === "Literal" && node.regex) regexes.push(node); });
  requireShape(glob.body.body.at(-1).argument, expression("new RegExp(re)"));
  assertCalls(glob, { calls: [], constructors: ["RegExp"], methods: { test: regexes }, boundedLoops: loops, readonlyBindings: ["glob"] });
}

function verifyDshIds(tree: Ast): void {
  bindings(tree, "node:crypto", ["createHash"]);
  bindings(tree, "./shared/session-model.mjs", ["deriveHarnessSessionId"]);
  const derive = declaration(tree, "deriveDshSessionId");
  params(derive, "sessionId => {}");
  constant(derive, "original", 'deriveHarnessSessionId("dsh-", String(sessionId))');
  for (const field of ["WINDOWS_UNSAFE", "WINDOWS_UNSAFE_TRAILING"]) {
    const regex = declaration(tree, field);
    if (regex.type !== "Literal" || !regex.regex) throw new Error("contract native id regex");
  }
  const replace = callback(derive, "replace", 'match => "_".repeat(match.length)');
  const crypto = 'createHash("sha256").update(original)';
  assertCalls(derive, { calls: ["deriveHarnessSessionId", "String", "createHash"], methods: receivers({ replace: ["original", 'original.replace(WINDOWS_UNSAFE, "_")'], repeat: ['"_"'], update: ['createHash("sha256")'], digest: [crypto], slice: [`${crypto}.digest("hex")`] }), callbacks: [replace], readonlyBindings: ["sessionId", "original", "portable", "digest", "WINDOWS_UNSAFE", "WINDOWS_UNSAFE_TRAILING"] });
}

export function params(fn: Ast, pattern: string): void { requireShape(fn.params, expression(pattern).params); }

export function constant(root: Ast, name: string, pattern: string): Ast {
  const matches: Ast[] = [];
  walk(root, node => {
    if (node.type === "VariableDeclaration") for (const value of node.declarations) {
      if (value.id?.name === name) { if (node.kind !== "const") throw new Error("contract data origin binding"); matches.push(value); }
    }
  });
  if (matches.length !== 1) throw new Error("contract data origin declaration");
  requireShape(matches[0]!.init, expression(pattern));
  return matches[0]!;
}

export function callback(root: Ast, method: string, pattern: string): Ast {
  const matches: Ast[] = [];
  walk(root, node => {
    if (node.type === "CallExpression" && node.callee.type === "MemberExpression" && node.callee.property?.name === method) {
      for (const value of node.arguments) if (["ArrowFunctionExpression", "FunctionExpression"].includes(value.type)) matches.push(value);
    }
  });
  if (matches.length !== 1) throw new Error("contract callback binding");
  requireShape(matches[0], expression(pattern));
  return matches[0]!;
}
