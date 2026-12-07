import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { readCommitTuning } from "../../lib/commit-tuning.js";

const require = createRequire(import.meta.url);
const officialPath = join(dirname(require.resolve("@openviking/dsh-memory-plugin/package.json")), "shared/config-schema.mjs");

async function fixture(t, source) {
  const root = await mkdtemp(join(tmpdir(), "dsh-ovm-commit-schema-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, "package.json"), '{"type":"module"}', "utf8");
  await copyFile(new URL("../../lib/commit-tuning.js", import.meta.url), join(root, "commit-tuning.js"));
  await copyFile(new URL("../../lib/config-mutation.js", import.meta.url), join(root, "config-mutation.js"));
  await copyFile(new URL("../../lib/official-settings.js", import.meta.url), join(root, "official-settings.js"));
  if (source !== undefined) {
    const packageDir = join(root, "node_modules/@openviking/dsh-memory-plugin");
    await mkdir(join(packageDir, "shared"), { recursive: true });
    await writeFile(join(packageDir, "package.json"), '{"type":"module","exports":{"./package.json":"./package.json"}}', "utf8");
    await writeFile(join(packageDir, "shared/config-schema.mjs"), source, "utf8");
  }
  const module = await import(pathToFileURL(join(root, "commit-tuning.js")).href);
  return module.readCommitTuning(join(root, "ovcli.conf"), { env: {} });
}

test("actual schema default changes are read rather than invented locally", async (t) => {
  const source = await readFile(officialPath, "utf8");
  const updated = source.replace('name: "commitTokenThreshold", type: "int", default: 100000,',
    'name: "commitTokenThreshold", type: "int", default: 110000,');
  assert.notEqual(updated, source);
  const view = await fixture(t, updated);
  assert.equal(view.kind, "ready");
  assert.equal(view.knobs.commitTokenThreshold.value, 110000);
  assert.equal(view.knobs.commitTokenThreshold.default, 110000);
});

test("an internal official package directory binds reads to that exact schema rather than the dev dependency", async (t) => {
  const source = await readFile(officialPath, "utf8");
  const root = await mkdtemp(join(tmpdir(), "dsh-ovm-commit-binding-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const officialPackageDir = join(root, "official-memory-plugin");
  await mkdir(join(officialPackageDir, "shared"), { recursive: true });
  await writeFile(join(officialPackageDir, "shared/config-schema.mjs"),
    source.replace('name: "commitTokenThreshold", type: "int", default: 100000,',
      'name: "commitTokenThreshold", type: "int", default: 110000,'), "utf8");
  const view = await readCommitTuning(join(root, "ovcli.conf"), { env: {}, officialPackageDir });
  assert.equal(view.kind, "ready");
  assert.equal(view.knobs.commitTokenThreshold.value, 110000);
  const missing = await readCommitTuning(join(root, "ovcli.conf"), { env: {}, officialPackageDir: join(root, "missing") });
  assert.equal(missing.kind, "unavailable");
});

test("missing, malformed or incompatible official schemas are unavailable without invented defaults", async (t) => {
  const source = await readFile(officialPath, "utf8");
  for (const invalid of [undefined,
    "export const KNOBS = []; export function resolveKnobs() { throw new Error('dummy-secret'); }",
    source.replace('name: "commitIdleSeconds", type: "int", default: 1800, min: 0, max: 604800',
      'name: "commitIdleSeconds", type: "int", default: 1800, min: 0, max: 604801'),
    source.replace('name: "autoCommitOnCompact", type: "bool", default: true',
      'name: "autoCommitOnCompact", type: "bool", default: "dummy-secret"'),
    source.replace('name: "commitTokenThreshold", type: "int"', 'name: "commitTokenThreshold", type: "number"'),
    source.replace('env: "OPENVIKING_COMMIT_TOKEN_THRESHOLD"', 'env: "OPENVIKING_API_KEY"'),
    source.replace("return { settings, configured, sources };", "return { settings: { apiKey: 'dummy-secret' }, configured, sources };"),
  ]) {
    const view = await fixture(t, invalid);
    assert.equal(view.kind, "unavailable");
    assert.equal(Object.hasOwn(view, "knobs"), false);
    assert.equal(JSON.stringify(view).includes("dummy-secret"), false);
    assert.match(view.revision, /^[a-f0-9]{64}$/);
  }
});
