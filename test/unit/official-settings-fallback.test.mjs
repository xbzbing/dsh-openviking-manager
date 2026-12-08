import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { FALLBACK_KNOBS, readOfficialSettings } from "../../lib/official-settings.js";

const official = await import("../../node_modules/@openviking/dsh-memory-plugin/shared/config-schema.mjs");
const byName = new Map(official.KNOBS.map(knob => [knob.name, knob]));
const missingPackageDir = join(tmpdir(), `ovm-fallback-missing-${process.pid}`);

/**
 * The built-in key set exists only so the configuration page renders when the
 * official schema cannot be imported. It must not drift from the schema it
 * mirrors: a changed default, env name or bound here would be shown as
 * authoritative while the page is degraded.
 */
test("every built-in key mirrors the installed official schema", () => {
  const names = FALLBACK_KNOBS.map(knob => knob.name);
  assert.equal(new Set(names).size, names.length, "built-in keys must be unique");
  for (const knob of FALLBACK_KNOBS) {
    const source = byName.get(knob.name);
    assert.ok(source, `${knob.name}: not declared by the installed official schema`);
    assert.deepEqual({
      type: knob.type,
      default: knob.default,
      env: knob.env,
      aliases: [...knob.aliases ?? []],
      workspace: knob.workspace,
      min: knob.min,
      max: knob.max,
      values: [...knob.values ?? []],
      // Only the DSH harness override is resolved on this host.
      dshHarness: knob.harness?.dsh,
    }, {
      type: source.type,
      default: source.default,
      env: source.env,
      aliases: [...source.aliases ?? []],
      workspace: source.workspace,
      min: source.min,
      max: source.max,
      values: [...source.values ?? []],
      dshHarness: source.harness?.dsh,
    }, `${knob.name}: built-in declaration drifted from the official schema`);
  }
});

test("a missing official schema degrades instead of throwing and keeps layer precedence", async () => {
  const resolved = await readOfficialSettings({
    plugin: { recallScoreThreshold: 0.6, dsh: { recallPeerScope: "actor", recallLimit: 7, captureMode: "keyword" } },
  }, { OPENVIKING_SCORE_THRESHOLD: "0.9" }, { officialPackageDir: missingPackageDir });
  assert.equal(resolved.degraded, true);
  // env wins over both file layers; the shared `plugin` alias and `plugin.dsh`
  // are still projected with their real source labels.
  assert.equal(resolved.settings.scoreThreshold, 0.9);
  assert.equal(resolved.sources.scoreThreshold, "env");
  assert.equal(resolved.settings.recallPeerScope, "actor");
  assert.equal(resolved.sources.recallPeerScope, "plugin.dsh");
  assert.equal(resolved.settings.recallLimit, 7);
  assert.equal(resolved.settings.captureMode, "keyword");
  // Defaults stay the official ones, including the DSH harness override.
  assert.equal(resolved.defaults.recallLimit, 10);
  assert.equal(resolved.defaults.timeoutMs, 10000);
  assert.equal(resolved.defaults.scoreThreshold, 0.35);
});

test("a degraded read ignores invalid values without inventing a higher-precedence source", async () => {
  const resolved = await readOfficialSettings({
    plugin: { dsh: { recallLimit: "not-a-number", scoreThreshold: 2 } },
  }, {}, { officialPackageDir: missingPackageDir });
  assert.equal(resolved.degraded, true);
  assert.equal(resolved.settings.recallLimit, 10);
  assert.equal(resolved.sources.recallLimit, "default");
  assert.equal(resolved.settings.scoreThreshold, 0.35);
  assert.equal(resolved.sources.scoreThreshold, "default");
  assert.equal(resolved.peerId, "");
  assert.equal(resolved.peerSource, "default");
});
