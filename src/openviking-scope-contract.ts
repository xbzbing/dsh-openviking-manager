import type { Ast } from "./openviking-contract-ast.js";

type Scope = { parent?: Scope; kind: "module" | "function" | "params" | "block" | "class"; bindings: Map<string, Binding> };
type Binding = { name: string; kind: string; scope: Scope; declarations: Ast[] };
type Location = { scope: Scope; reference: boolean; binding?: Binding };
type Index = { module: Scope; locations: WeakMap<Ast, Location> };
const indexes = new WeakMap<Ast, Index>();
const FUNCTIONS = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"]);

/** Lexical identities only: no evaluation, control-flow interpretation or alias
 * inference. Hoisted var/function declarations are indexed before any lookup.
 * Parameter defaults have their own environment, outside function-body vars. */
export function indexScopes(tree: Ast): void {
  const module: Scope = { kind: "module", bindings: new Map() };
  const index: Index = { module, locations: new WeakMap() };
  const childScope = (parent: Scope, kind: Scope["kind"]): Scope => ({ parent, kind, bindings: new Map() });
  const mark = (node: Ast, scope: Scope, reference = false, binding?: Binding): void => {
    index.locations.set(node, { scope, reference, binding });
    indexes.set(node, index);
  };
  const bind = (id: Ast, scope: Scope, kind: string): void => {
    let binding = scope.bindings.get(id.name);
    if (!binding) { binding = { name: id.name, kind, scope, declarations: [] }; scope.bindings.set(id.name, binding); }
    binding.declarations.push(id);
    mark(id, scope, false, binding);
  };
  const pattern = (node: Ast, scope: Scope, target: Scope, kind: string, depth: number): void => {
    if (depth > 128) throw new Error("contract scope depth");
    mark(node, scope);
    switch (node.type) {
      case "Identifier": bind(node, target, kind); return;
      case "RestElement": pattern(node.argument, scope, target, kind, depth + 1); return;
      case "AssignmentPattern": pattern(node.left, scope, target, kind, depth + 1); visit(node.right, scope, depth + 1); return;
      case "ArrayPattern": for (const item of node.elements) if (item) pattern(item, scope, target, kind, depth + 1); return;
      case "ObjectPattern":
        for (const item of node.properties) {
          mark(item, scope);
          if (item.type === "RestElement") pattern(item.argument, scope, target, kind, depth + 1);
          else {
            if (item.computed) visit(item.key, scope, depth + 1);
            else mark(item.key, scope);
            pattern(item.value, scope, target, kind, depth + 1);
          }
        }
        return;
      default: throw new Error("contract binding pattern");
    }
  };
  const visit = (node: Ast, outer: Scope, depth: number): void => {
    if (depth > 128) throw new Error("contract scope depth");
    mark(node, outer);
    if (FUNCTIONS.has(node.type)) {
      if (node.type === "FunctionDeclaration" && node.id) bind(node.id, outer, "function");
      const params = childScope(outer, "params");
      if (node.type === "FunctionExpression" && node.id) bind(node.id, params, "function-name");
      for (const param of node.params) pattern(param, params, params, "param", depth + 1);
      const body = childScope(params, "function");
      mark(node.body, body);
      if (node.body.type === "BlockStatement") for (const item of node.body.body) visit(item, body, depth + 1);
      else visit(node.body, body, depth + 1);
      return;
    }
    if (node.type === "ImportDeclaration") {
      for (const spec of node.specifiers) { mark(spec, outer); bind(spec.local, outer, "import"); }
      return;
    }
    if (node.type === "VariableDeclaration") {
      let target = outer;
      if (node.kind === "var") while (target.parent && !["function", "module"].includes(target.kind)) target = target.parent;
      for (const value of node.declarations) {
        mark(value, outer);
        pattern(value.id, outer, target, node.kind, depth + 1);
        if (value.init) visit(value.init, outer, depth + 1);
      }
      return;
    }
    if (node.type === "CatchClause") {
      const scope = childScope(outer, "block");
      if (node.param) pattern(node.param, scope, scope, "catch", depth + 1);
      visit(node.body, scope, depth + 1);
      return;
    }
    if (node.type === "ClassDeclaration" || node.type === "ClassExpression") {
      if (node.type === "ClassDeclaration" && node.id) bind(node.id, outer, "class");
      const scope = childScope(outer, "class");
      if (node.id) bind(node.id, scope, "class-name");
      if (node.superClass) visit(node.superClass, scope, depth + 1);
      visit(node.body, scope, depth + 1);
      return;
    }
    let scope = outer;
    if (["BlockStatement", "SwitchStatement", "ForStatement", "ForOfStatement", "ForInStatement", "StaticBlock"].includes(node.type)) scope = childScope(outer, "block");
    mark(node, scope, node.type === "Identifier");
    for (const [key, value] of Object.entries(node)) {
      // Property names and labels are not lexical reads. Shorthand values are.
      if ((key === "property" && node.type === "MemberExpression" && !node.computed)
        || (key === "key" && ["Property", "MethodDefinition", "PropertyDefinition"].includes(node.type) && !node.computed)
        || (key === "label" && ["LabeledStatement", "BreakStatement", "ContinueStatement"].includes(node.type))
        || node.type === "MetaProperty" || node.type.startsWith("Export") && key === "specifiers") continue;
      if (Array.isArray(value)) { for (const item of value) if (item?.type) visit(item, scope, depth + 1); }
      else if (value?.type) visit(value, scope, depth + 1);
    }
  };
  visit(tree, module, 0);
}

function indexOf(node: Ast): Index {
  const index = indexes.get(node);
  if (!index) throw new Error("contract missing scope provenance");
  return index;
}
function resolve(scope: Scope, name: string): Binding | undefined {
  for (let current: Scope | undefined = scope; current; current = current.parent) {
    const binding = current.bindings.get(name);
    if (binding) return binding;
  }
  return undefined;
}

/** Module-level builtin declarations affect executed audited closures; an
 * unrelated closure's parameters do not. Initializer grammar checks execution. */
export function assertModuleGlobals(tree: Ast, names: readonly string[]): void {
  const index = indexOf(tree);
  if (names.some(name => index.module.bindings.has(name))) throw new Error("contract builtin shadow");
}

export function referenceNames(root: Ast): string[] {
  const index = indexOf(root);
  const names = new Set<string>();
  const visit = (node: Ast): void => {
    if (node.type === "Identifier" && index.locations.get(node)?.reference) names.add(node.name);
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) { for (const item of value) if (item?.type) visit(item); }
      else if (value?.type) visit(value);
    }
  };
  visit(root);
  return [...names];
}

/** Resolve specifically named canonical lexical identities. This metadata
 * check does not prove value types or execution effects; production helpers
 * use complete statement/dataflow grammars for that separate obligation. */
export function scopeIdentityGuard(root: Ast, globals: readonly string[], calls: readonly string[], readonlyNames: readonly string[], opaque: readonly Ast[] = []): (node: Ast) => void {
  const index = indexOf(root);
  const local = new Map<string, Set<Binding>>();
  const collect = (node: Ast): void => {
    if (opaque.includes(node)) return;
    const binding = index.locations.get(node)?.binding;
    if (binding && binding.scope !== index.module && !["class-name", "function-name"].includes(binding.kind)) {
      const values = local.get(binding.name) || new Set<Binding>();
      values.add(binding); local.set(binding.name, values);
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) { for (const item of value) if (item?.type) collect(item); }
      else if (value?.type) collect(value);
    }
  };
  collect(root);
  const expected = new Map<string, Binding | undefined>(globals.map(name => [name, undefined]));
  for (const name of new Set([...calls, ...readonlyNames])) {
    if (expected.has(name)) continue;
    const moduleBinding = index.module.bindings.get(name);
    const values = local.get(name);
    // Callable imports/module functions always mean that exact module object,
    // not a lookalike local declaration. Local data origins are unique bindings.
    const binding = calls.includes(name) && moduleBinding ? moduleBinding
      : values?.size === 1 ? [...values][0] : !values?.size ? moduleBinding : undefined;
    if (!binding || binding.declarations.length !== 1 || calls.includes(name) && binding.kind === "catch") throw new Error("contract unproved binding origin");
    expected.set(name, binding);
  }
  return node => {
    const location = index.locations.get(node);
    if (node.type !== "Identifier" || !location?.reference || !expected.has(node.name)) return;
    if (resolve(location.scope, node.name) !== expected.get(node.name)) throw new Error("contract binding identity");
  };
}
