import { expression, same, type Ast } from "./openviking-contract-ast.js";

export interface CallRules {
  calls: readonly string[];
  constructors?: readonly string[];
  /** Actual receiver ASTs, not a method-name allowlist. Their bindings are
   * separately constrained by the helper's small data-origin contracts. */
  methods?: Readonly<Record<string, readonly Ast[]>>;
  callbacks?: readonly Ast[];
  /** Only identified lazy-returned functions may hide stage work. */
  opaque?: readonly Ast[];
  exactCalls?: readonly Ast[];
  getters?: readonly Ast[];
  writes?: readonly Ast[];
  readonlyBindings?: readonly string[];
  iterables?: readonly Ast[];
  boundedLoops?: readonly Ast[];
}

export function receivers(patterns: Record<string, string[]>): Readonly<Record<string, readonly Ast[]>> {
  return Object.fromEntries(Object.entries(patterns).map(([method, values]) => [method, values.map(expression)]));
}

const GLOBALS = new Set(["Array", "Boolean", "Buffer", "Date", "Error", "JSON", "Map", "Math", "Number", "Object", "Promise", "RegExp", "Set", "String", "Symbol", "URL", "WeakSet", "process"]);
const UNSAFE = new Set(["globalThis", "global", "eval", "Function", "fetch", "require", "module", "WebSocket", "XMLHttpRequest"]);
const FUNCTIONS = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"]);

/** A nonexecuting, bounded grammar for the specifically audited helpers. It
 * does not infer arbitrary JS types or effects. Unknown callback, receiver,
 * write, dynamic dispatch, or loop structure is refused rather than guessed. */
export function assertCalls(root: Ast, rules: CallRules): void {
  if (root.type === "FunctionDeclaration" && (root.async || root.generator)) throw new Error("contract synchronous helper");
  const protectedNames = new Set([...GLOBALS, ...(rules.readonlyBindings || []), ...rules.calls.filter(name => !name.includes("."))]);
  let nodes = 0;
  const visit = (node: Ast, depth: number): void => {
    if (++nodes > 100_000 || depth > 128) throw new Error("contract helper budget");
    if (FUNCTIONS.has(node.type) && node !== root) {
      if (rules.opaque?.includes(node)) return;
      if (!rules.callbacks?.includes(node) || node.async || node.generator) throw new Error("contract unproved callback");
    }
    if (node.type === "Property" && (node.computed || node.kind !== "init")) {
      if (node.computed || node.kind !== "get" || !rules.getters?.includes(node)) throw new Error("contract eager accessor");
    }
    if (node.type === "Identifier" && UNSAFE.has(node.name)) throw new Error("contract unsafe reference");
    if (["ImportExpression", "TaggedTemplateExpression", "WithStatement", "WhileStatement", "DoWhileStatement", "ClassDeclaration", "ClassExpression", "YieldExpression", "AwaitExpression"].includes(node.type)) throw new Error("contract unknown execution shape");
    if (node.type === "AssignmentExpression" && !rules.writes?.includes(node)) rejectWrite(node.left, protectedNames);
    if (node.type === "UpdateExpression" || (node.type === "UnaryExpression" && node.operator === "delete")) rejectWrite(node.argument, protectedNames);
    if (node.type === "ForStatement" && !rules.boundedLoops?.includes(node)) throw new Error("contract unbounded for");
    if (node.type === "ForInStatement") throw new Error("contract unproved enumeration");
    if (node.type === "ForOfStatement") {
      if (node.await || !rules.iterables?.some(iterable => same(node.right, iterable))) throw new Error("contract unproved iterator");
      if (node.left.type !== "VariableDeclaration") rejectWrite(node.left, protectedNames);
    }
    if (node.type === "CallExpression" || node.type === "NewExpression") {
      const path = calleePath(node.callee);
      if (node.type === "NewExpression") {
        if (!rules.constructors?.includes(path)) throw new Error("contract helper constructor");
      } else if (!rules.exactCalls?.includes(node) && !rules.calls.includes(path)) {
        const member = node.callee;
        const method = member.type === "MemberExpression" && !member.computed ? member.property.name : undefined;
        if (!method || !rules.methods?.[method]?.some(receiver => same(member.object, receiver))) throw new Error("contract helper receiver");
      }
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) {
        for (const child of value) if (child?.type) visit(child, depth + 1);
      } else if (value?.type) visit(value, depth + 1);
    }
  };
  visit(root, 0);
}

function rejectWrite(target: Ast, protectedNames: Set<string>): void {
  if (target.type === "MemberExpression" || (target.type === "Identifier" && protectedNames.has(target.name))) throw new Error("contract protected write");
  if (target.type === "ObjectPattern") for (const item of target.properties) rejectWrite(item.value || item.argument, protectedNames);
  if (target.type === "ArrayPattern") for (const item of target.elements) if (item) rejectWrite(item, protectedNames);
  if (target.type === "AssignmentPattern") rejectWrite(target.left, protectedNames);
  if (target.type === "RestElement") rejectWrite(target.argument, protectedNames);
}

function calleePath(node: Ast): string {
  if (node.type === "Identifier") return node.name;
  if (node.type === "MemberExpression" && !node.computed && node.property.type === "Identifier") return `${calleePath(node.object)}.${node.property.name}`;
  return "<dynamic>";
}

/** Used only to check an identified returned closure's position/signature.
 * The caller must pass its actual node to opaque; this never authorizes other
 * nested functions or callbacks to hide from the call verifier. */
export function opaqueClosures(node: any): any {
  if (Array.isArray(node)) return node.map(opaqueClosures);
  if (!node || typeof node !== "object") return node;
  if (["FunctionExpression", "ArrowFunctionExpression"].includes(node.type)) return { ...node, body: { type: "BlockStatement", body: [] }, expression: false };
  return Object.fromEntries(Object.entries(node).map(([key, value]) => [key, opaqueClosures(value)]));
}
