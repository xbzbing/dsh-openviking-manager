import { parse } from "acorn";

// A bounded structural grammar, not an executor or a general JS interpreter.
export type Ast = { type: string; [key: string]: any };
export function parseModule(source: string): Ast {
  if (source.length > 1_000_000) throw new Error("contract source budget");
  const tree = parse(source, { ecmaVersion: "latest", sourceType: "module" }) as Ast;
  let nodes = 0;
  walk(tree, () => { if (++nodes > 100_000) throw new Error("contract node budget"); });
  return tree;
}

export function walk(node: Ast, visit: (node: Ast) => void, depth = 0): void {
  if (depth > 128) throw new Error("contract depth budget");
  visit(node);
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) {
      for (const child of value) if (child?.type) walk(child, visit, depth + 1);
    } else if (value?.type) walk(value, visit, depth + 1);
  }
}

function normalized(value: any): any {
  if (Array.isArray(value)) return value.map(normalized);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value)
    .filter(([key]) => !["start", "end", "raw", "loc"].includes(key))
    .map(([key, child]) => [key, normalized(child)]));
}

/** Compare a small, explicitly audited production grammar fragment. No hashes. */
export function same(actual: any, expected: any): boolean {
  return JSON.stringify(normalized(actual)) === JSON.stringify(normalized(expected));
}
export function statements(source: string): Ast[] { return parseModule(source).body; }
export function expression(source: string): Ast { return statements(`(${source});`)[0]!.expression; }
export function requireShape(actual: any, expected: any): void {
  if (!same(actual, expected)) throw new Error("contract shape");
}
export function functionShape(tree: Ast, name: string, source: string): void {
  requireShape(declaration(tree, name), declaration(parseModule(source), name));
}
export function requireExports(tree: Ast, names: string[]): void {
  const exported = new Set<string>();
  for (const item of tree.body) {
    if (item.type !== "ExportNamedDeclaration" || item.source) continue;
    if (item.declaration?.id?.name) exported.add(item.declaration.id.name);
    for (const value of item.declaration?.declarations || []) if (value.id?.name) exported.add(value.id.name);
    for (const value of item.specifiers || []) {
      if (value.local.name === value.exported.name) exported.add(value.exported.name);
    }
  }
  if (!names.every(name => exported.has(name))) throw new Error("contract export");
}
export function declaration(tree: Ast, name: string): Ast {
  const matches: Ast[] = [];
  for (const item of tree.body) {
    const node = item.declaration || item;
    if (node.type === "FunctionDeclaration" && node.id?.name === name) matches.push(node);
    if (node.type === "VariableDeclaration") {
      for (const value of node.declarations) if (value.id?.name === name) matches.push(value.init);
    }
  }
  if (matches.length !== 1) throw new Error("contract declaration");
  return matches[0]!;
}
export function property(object: Ast, name: string): Ast {
  const matches = object.properties.filter((item: Ast) => !item.computed && (item.key?.name ?? item.key?.value) === name);
  if (matches.length !== 1) throw new Error("contract property");
  return matches[0]!.value;
}

/** Exact import source and binding; a similarly named local helper is not proof. */
export function bindings(tree: Ast, source: string, names: string[]): void {
  for (const name of names) {
    const imports = tree.body.filter((node: Ast) => node.type === "ImportDeclaration" && node.source.value === source)
      .flatMap((node: Ast) => node.specifiers)
      .filter((node: Ast) => node.local.name === name && (node.imported?.name ?? "default") === (name === "host" ? "default" : name));
    if (imports.length !== 1) throw new Error("contract import");
    // No nested redeclaration of a protected imported identifier.
    walk(tree, node => {
      if (node.type === "VariableDeclarator" && declares(node.id, name)) throw new Error("contract shadow");
      if (/Function/.test(node.type) || node.type === "ArrowFunctionExpression") {
        if (node.id?.name === name || node.params.some((param: Ast) => declares(param, name))) throw new Error("contract shadow");
      }
    });
  }
}
export function declares(pattern: Ast, name: string): boolean {
  if (pattern.type === "Identifier") return pattern.name === name;
  if (pattern.type === "AssignmentPattern") return declares(pattern.left, name);
  if (pattern.type === "RestElement") return declares(pattern.argument, name);
  if (pattern.type === "ObjectPattern") return pattern.properties.some((item: Ast) => declares(item.value || item.argument, name));
  if (pattern.type === "ArrayPattern") return pattern.elements.some((item: Ast | null) => item && declares(item, name));
  return false;
}
