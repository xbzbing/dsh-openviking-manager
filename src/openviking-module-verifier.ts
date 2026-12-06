import { type Ast } from "./openviking-contract-ast.js";
import { assertModuleGlobals } from "./openviking-scope-contract.js";

const BUILTINS = ["Array", "Boolean", "Buffer", "Date", "Error", "JSON", "Map", "Math", "Number", "Object", "Promise", "RegExp", "Set", "String", "Symbol", "URL", "WeakSet", "console", "process"];

/** Check module edges and eager initializers before importing official code.
 * Closures may be declared, but cannot be coerced/iterated/called eagerly unless
 * the specific primitive or array origin is proved. No source is evaluated. */
export function verifyModuleBoundary(tree: Ast, imports: string[], eagerCalls: string[]): void {
  const constants = new Map<string, Ast>();
  const strings = new Set<string>();
  const arrays = new Set<string>();
  for (const item of tree.body) {
    const node = item.declaration || item;
    if (node.type === "VariableDeclaration") for (const value of node.declarations) if (value.id?.name) constants.set(value.id.name, value.init);
    if (item.type === "ImportDeclaration") for (const spec of item.specifiers) {
      if (spec.imported?.name !== spec.local.name) continue;
      if ((item.source.value === "./config.mjs" && spec.local.name === "MCP_SERVER_NAME")
        || (item.source.value === "./decode.mjs" && spec.local.name === "OPENVIKING_PLUGIN_SOURCE")) strings.add(spec.local.name);
      if (item.source.value === "./credentials.mjs" && ["CONNECTION_ENV_VARS", "CREDENTIAL_ENV_VARS"].includes(spec.local.name)) arrays.add(spec.local.name);
    }
  }
  assertModuleGlobals(tree, BUILTINS);
  const primitive = (node: Ast, depth = 0): boolean => {
    if (depth > 16) return false;
    if (node.type === "Literal") return node.value === null || ["string", "number", "boolean"].includes(typeof node.value);
    if (node.type === "Identifier") return strings.has(node.name) || (constants.has(node.name) && primitive(constants.get(node.name)!, depth + 1));
    if (node.type === "TemplateLiteral") return node.expressions.every((value: Ast) => primitive(value, depth + 1));
    if (node.type === "CallExpression") return node.callee.type === "Identifier" && eagerCalls.includes(node.callee.name)
      && (node.callee.name === "mcp" ? node.arguments.every((value: Ast) => value.type === "Literal" && typeof value.value === "string") : node.callee.name === "readManifestVersion");
    return false;
  };
  const arrayOrigin = (node: Ast, depth = 0): boolean => {
    if (depth > 16) return false;
    if (node.type === "ArrayExpression") return true;
    return node.type === "Identifier" && (arrays.has(node.name) || (constants.has(node.name) && arrayOrigin(constants.get(node.name)!, depth + 1)));
  };
  const objectOrigin = (node: Ast, depth = 0): boolean => {
    if (depth > 16) return false;
    if (node.type === "Identifier") return constants.has(node.name) && objectOrigin(constants.get(node.name)!, depth + 1);
    return node.type === "ObjectExpression" && node.properties.every((item: Ast) => item.type === "SpreadElement" ? objectOrigin(item.argument, depth + 1)
      : item.type === "Property" && !item.computed && item.kind === "init");
  };
  const initializer = (node: Ast, depth = 0): void => {
    if (depth > 128) throw new Error("contract initializer budget");
    switch (node.type) {
      case "Literal": case "Identifier": case "FunctionExpression": case "ArrowFunctionExpression": return;
      case "ArrayExpression":
        for (const item of node.elements) if (item) initializer(item, depth + 1);
        return;
      case "ObjectExpression":
        for (const item of node.properties) {
          if (item.computed || (item.type !== "SpreadElement" && item.kind !== "init")) throw new Error("contract eager object");
          if (item.type === "SpreadElement" && !objectOrigin(item.argument)) throw new Error("contract unproved eager object spread");
          initializer(item.type === "SpreadElement" ? item.argument : item.value, depth + 1);
        }
        return;
      case "SpreadElement":
        if (!arrayOrigin(node.argument)) throw new Error("contract unproved eager spread");
        initializer(node.argument, depth + 1);
        return;
      case "TemplateLiteral":
        if (!primitive(node)) throw new Error("contract eager coercion origin");
        for (const item of node.expressions) initializer(item, depth + 1);
        return;
      case "NewExpression": {
        const name = node.callee.name;
        if (node.callee.type !== "Identifier" || !["Set", "Map", "WeakSet", "URL"].includes(name)) throw new Error("contract eager constructor");
        if (name === "URL") {
          if (node.arguments.length < 1 || node.arguments.length > 2 || node.arguments[0].type !== "Literal" || typeof node.arguments[0].value !== "string") throw new Error("contract URL coercion origin");
          if (node.arguments[1] && !(node.arguments[1].type === "Literal" && typeof node.arguments[1].value === "string")
            && !(node.arguments[1].type === "MemberExpression" && !node.arguments[1].computed && node.arguments[1].object.type === "MetaProperty" && node.arguments[1].property.name === "url")) throw new Error("contract URL base origin");
        } else if (node.arguments.length && (name !== "Set" || node.arguments.length !== 1 || !arrayOrigin(node.arguments[0]))) throw new Error("contract constructor iterator origin");
        for (const item of node.arguments) initializer(item, depth + 1);
        return;
      }
      case "MetaProperty": return;
      case "MemberExpression":
        if (!node.computed && node.object.type === "MetaProperty" && node.property.name === "url") return;
        throw new Error("contract eager member");
      case "CallExpression":
        if (node.callee.type !== "Identifier" || !eagerCalls.includes(node.callee.name)) throw new Error("contract eager call");
        if (node.callee.name === "mcp" && node.arguments.some((value: Ast) => value.type !== "Literal" || typeof value.value !== "string")) throw new Error("contract eager label input");
        for (const item of node.arguments) initializer(item, depth + 1);
        return;
      default: throw new Error("contract eager shape");
    }
  };
  for (const item of tree.body) {
    if (item.type === "ImportDeclaration") {
      if (!imports.includes(item.source.value) || !item.specifiers.length) throw new Error("contract module edge");
      continue;
    }
    const node = item.declaration || item;
    if (item.type === "ExportNamedDeclaration" && !item.declaration && !item.source) continue;
    if (item.type === "ExportDefaultDeclaration" && node.type === "Identifier" && node.name === "dsh") continue;
    if (node.type === "FunctionDeclaration") continue;
    if (node.type !== "VariableDeclaration" || node.kind !== "const") throw new Error("contract eager module statement");
    for (const value of node.declarations) {
      // Pattern defaults, computed keys and iterators are eager execution too.
      // The audited module grammar has only simple immutable declarations.
      if (value.id.type !== "Identifier") throw new Error("contract eager binding pattern");
      initializer(value.init);
    }
  }
}
