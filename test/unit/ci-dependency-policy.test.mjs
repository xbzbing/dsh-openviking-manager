import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = path => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");

test("CI and release pin the manifest's package manager before installing dependencies", () => {
  const manifest = JSON.parse(read("package.json"));
  assert.equal(manifest.packageManager, "npm@11.21.3");
  for (const path of [".github/workflows/ci.yml", ".github/workflows/release.yml"]) {
    const workflow = read(path);
    assert.match(workflow, /npm install --global npm@11\.21\.3 --ignore-scripts/);
    assert.ok(workflow.indexOf("npm install --global") < workflow.indexOf("npm ci"));
  }
});

test("CI and release block install hooks and audit the full dependency graph", () => {
  for (const path of [".github/workflows/ci.yml", ".github/workflows/release.yml"]) {
    const workflow = read(path);
    const installs = workflow.split("\n").filter(line => /\bnpm ci\b/.test(line));
    assert.ok(installs.length > 0);
    for (const line of installs) assert.match(line, /npm ci --ignore-scripts/);
    assert.match(workflow, /(?:run:\s*|^\s*)npm audit\s*$/m);
    assert.doesNotMatch(workflow, /npm audit (?:fix|--omit=dev)/);
    assert.doesNotMatch(workflow, /npm (?:ci|audit).*\|\| true/);
  }
});

test("React19's isolated lock is fully audited and audit failures block the normal test gate", () => {
  const manifest = JSON.parse(read("package.json"));
  assert.match(manifest.scripts["test:e2e"], /npm run test:react19/);
  assert.match(manifest.scripts["test:react19"], /node scripts\/react19-setup\.mjs/);
  const setup = read("scripts/react19-setup.mjs");
  assert.match(setup, /runNpm\(\["audit", "--prefix", dependencyDirectory\]\)/);
  assert.match(setup, /if \(result\.error\) throw result\.error/);
  assert.match(setup, /if \(result\.status !== 0\) process\.exit\(result\.status \?\? 1\)/);
  assert.doesNotMatch(setup, /--omit(?:=|", ")dev|--audit-level|audit fix/);
});
