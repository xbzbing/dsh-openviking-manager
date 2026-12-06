import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { readCommitTuning } from "../../lib/commit-tuning.js";
import { readConfigRevision } from "../../lib/config-mutation.js";

async function tempConfig(t, value) {
  const directory = await mkdtemp(join(tmpdir(), "dsh-ovm-commit-tuning-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "ovcli.conf");
  if (value !== undefined) await writeFile(path, JSON.stringify(value), "utf8");
  return path;
}

test("missing config reports official defaults without writing any config", async (t) => {
  const path = await tempConfig(t);
  const view = await readCommitTuning(path, { env: {} });
  assert.equal(view.kind, "ready");
  assert.equal(view.revision, await readConfigRevision(path));
  assert.deepEqual(view.knobs.commitTokenThreshold, {
    value: 100000, source: "default", configured: false, default: 100000,
    envVar: "OPENVIKING_COMMIT_TOKEN_THRESHOLD", envOverride: "", workspaceLayer: "", fileValue: null,
  });
  assert.equal(view.knobs.commitIdleSeconds.value, 1800);
  assert.equal(view.knobs.autoCommitOnCompact.value, true);
  assert.equal(Object.hasOwn(view, "initPatch"), false);
  assert.equal(Object.hasOwn(view, "text"), false);
  await assert.rejects(readFile(path, "utf8"), { code: "ENOENT" });
});

test("file layers resolve with official coercion while preserving read-only bytes", async (t) => {
  const path = await tempConfig(t, {
    api_key: "dummy-user-key",
    plugin: { commitTokenThreshold: 120000, commitIdleSeconds: 45, autoCommitOnCompact: false,
      dsh: { commitTokenThreshold: "250000.4", autoCommitOnCompact: "yes" } },
  });
  const before = await readFile(path, "utf8");
  const view = await readCommitTuning(path, { env: {} });
  assert.equal(view.kind, "ready");
  assert.equal(view.knobs.commitTokenThreshold.value, 250000);
  assert.equal(view.knobs.commitTokenThreshold.source, "plugin.dsh");
  assert.equal(view.knobs.commitTokenThreshold.configured, true);
  assert.equal(view.knobs.commitTokenThreshold.fileValue, null);
  assert.equal(view.knobs.commitIdleSeconds.value, 45);
  assert.equal(view.knobs.commitIdleSeconds.source, "plugin");
  assert.equal(view.knobs.autoCommitOnCompact.value, true);
  assert.equal(view.knobs.autoCommitOnCompact.source, "plugin.dsh");
  assert.equal(JSON.stringify(view).includes("dummy-user-key"), false);
  assert.equal(await readFile(path, "utf8"), before);
});

test("workspace only overrides knobs with actual official workspace mappings", async (t) => {
  const path = await tempConfig(t, { plugin: { dsh: {
    commitTokenThreshold: 200000, commitIdleSeconds: 45, autoCommitOnCompact: true,
  } } });
  const view = await readCommitTuning(path, { env: {}, workspace: {
    "capture.commit_token_threshold": { value: 300000, layer: ".openviking/config.local.json" },
    "capture.commit_idle_seconds": { value: 0, layer: "invented" },
    "capture.auto_commit_on_compact": { value: false, layer: "invented" },
  } });
  assert.equal(view.kind, "ready");
  assert.equal(view.knobs.commitTokenThreshold.value, 300000);
  assert.equal(view.knobs.commitTokenThreshold.source, "workspace");
  assert.equal(view.knobs.commitTokenThreshold.workspaceLayer, ".openviking/config.local.json");
  assert.equal(view.knobs.commitTokenThreshold.fileValue, 200000);
  assert.equal(view.knobs.commitIdleSeconds.value, 45);
  assert.equal(view.knobs.commitIdleSeconds.source, "plugin.dsh");
  assert.equal(view.knobs.autoCommitOnCompact.value, true);
});

test("valid environment wins and invalid environment is neither echoed nor configured", async (t) => {
  const path = await tempConfig(t, { plugin: { dsh: {
    commitTokenThreshold: 200000, commitIdleSeconds: 45, autoCommitOnCompact: true,
  } } });
  const view = await readCommitTuning(path, { env: {
    OPENVIKING_COMMIT_TOKEN_THRESHOLD: "9999999",
    OPENVIKING_COMMIT_IDLE_SECONDS: "dummy-secret-invalid",
    OPENVIKING_AUTO_COMMIT_ON_COMPACT: "OFF",
    OPENVIKING_API_KEY: "dummy-env-key",
  }, workspace: { "capture.commit_token_threshold": { value: 300000, layer: "project" } } });
  assert.equal(view.kind, "ready");
  assert.equal(view.knobs.commitTokenThreshold.value, 1000000);
  assert.equal(view.knobs.commitTokenThreshold.source, "env");
  assert.equal(view.knobs.commitTokenThreshold.envOverride, "1000000");
  assert.equal(view.knobs.commitTokenThreshold.workspaceLayer, "");
  assert.equal(view.knobs.commitIdleSeconds.value, 45);
  assert.equal(view.knobs.commitIdleSeconds.source, "plugin.dsh");
  assert.equal(view.knobs.commitIdleSeconds.envOverride, "");
  assert.equal(view.knobs.autoCommitOnCompact.value, false);
  assert.equal(view.knobs.autoCommitOnCompact.envOverride, "false");
  assert.equal(JSON.stringify(view).includes("dummy-secret"), false);
  assert.equal(JSON.stringify(view).includes("dummy-env-key"), false);
});

test("invalid config sections are unavailable and do not invent defaults or leak raw text", async (t) => {
  for (const config of [null, [], { plugin: null }, { plugin: [] }, { plugin: "dummy-secret" },
    { plugin: { dsh: null } }, { plugin: { dsh: [] } }, { plugin: { dsh: "dummy-secret" } }]) {
    const path = await tempConfig(t, config);
    const before = await readFile(path, "utf8");
    const view = await readCommitTuning(path, { env: {} });
    assert.equal(view.kind, "unavailable");
    assert.equal(Object.hasOwn(view, "knobs"), false);
    assert.equal(JSON.stringify(view).includes("dummy-secret"), false);
    assert.equal(await readFile(path, "utf8"), before);
  }
});

test("effective values and configured flags match the installed official resolver on edge inputs", async (t) => {
  const require = createRequire(import.meta.url);
  const packagePath = require.resolve("@openviking/dsh-memory-plugin/package.json");
  const { resolveKnobs } = await import(pathToFileURL(join(dirname(packagePath), "shared/config-schema.mjs")).href);
  const keys = ["commitTokenThreshold", "commitIdleSeconds", "autoCommitOnCompact"];
  for (const raw of [null, "", " ", "invalid-dummy-secret", 0, 1, -1, 1000001, 1234.5, true, false, [], [120000]]) {
    const harness = Object.fromEntries(keys.map((key) => [key, raw]));
    const path = await tempConfig(t, { plugin: { dsh: harness } });
    const expected = resolveKnobs({ harness: "dsh", layers: [{ name: "plugin.dsh", data: harness }], env: {} });
    const view = await readCommitTuning(path, { env: {} });
    assert.equal(view.kind, "ready");
    for (const key of keys) {
      assert.equal(view.knobs[key].value, expected.settings[key]);
      assert.equal(view.knobs[key].configured, expected.configured.has(key));
      assert.equal(view.knobs[key].source, expected.sources[key] ?? "default");
    }
    assert.equal(JSON.stringify(view).includes("invalid-dummy-secret"), false);
  }
});
