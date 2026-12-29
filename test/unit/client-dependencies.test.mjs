import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import test from "node:test";
import ts from "typescript";

const root = fileURLToPath(new URL("../../", import.meta.url));
const clientDirectory = fileURLToPath(new URL("../../src/client/", import.meta.url));

function isHarnessClient(specifier) {
  return specifier.startsWith("@deepseek-ai/dsh-client-");
}

function visit(node, callback) {
  callback(node);
  ts.forEachChild(node, (child) => visit(child, callback));
}

function sourceFiles(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return /\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

test("client source imports Harness Client packages only for types", () => {
  const files = sourceFiles(clientDirectory);
  assert.ok(files.length > 0);
  assert.ok(files.some((path) => path.endsWith(join("locales", "en.ts"))), "nested client sources must be scanned");
  for (const path of files) {
    const file = path.slice(clientDirectory.length);
    const text = readFileSync(path, "utf8");
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    visit(source, (node) => {
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && isHarnessClient(node.moduleSpecifier.text)) {
        assert.equal(node.importClause?.isTypeOnly, true, `${file} must import ${node.moduleSpecifier.text} with import type`);
      }
      if (ts.isExportDeclaration(node) && node.moduleSpecifier !== undefined
        && ts.isStringLiteral(node.moduleSpecifier) && isHarnessClient(node.moduleSpecifier.text)) {
        assert.fail(`${file} must not re-export ${node.moduleSpecifier.text}`);
      }
      if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword
        || (ts.isIdentifier(node.expression) && node.expression.text === "require"))) {
        const argument = node.arguments[0];
        if (argument !== undefined && ts.isStringLiteralLike(argument) && isHarnessClient(argument.text)) {
          assert.fail(`${file} must not load ${argument.text} at runtime`);
        }
      }
    });
  }
  const manifest = JSON.parse(readFileSync(`${root}package.json`, "utf8"));
  const external = manifest.dsh?.client?.external ?? [];
  assert.deepEqual(external.filter(isHarnessClient), [], "dsh.client.external must not name a Harness Client package");
});

test("the shipped client bundle requests only React and ReactDOM module seeds", () => {
  const bundle = readFileSync(`${root}lib/client.js`, "utf8");
  let loaded;
  runInNewContext(bundle, { window: { __ModuleLoader__: { load: (value) => { loaded = value; } } } });
  const requested = new Set();
  loaded.factory((name) => {
    requested.add(name);
    return {};
  });
  assert.deepEqual([...requested].sort(), ["react", "react-dom", "react/jsx-runtime"]);
});
