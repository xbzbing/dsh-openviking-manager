import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readCommitTuning } from '../../lib/commit-tuning.js';
import { saveCommitTuning } from '../../lib/commit-tuning-persistence.js';
import { readConfigRevision } from '../../lib/config-mutation.js';
import { resolveSettings } from '../../node_modules/@openviking/dsh-memory-plugin/shared/plugin-config.mjs';
import { effectiveRecallScope } from '../../lib/recall-scope.js';
import { effectiveRecallTuning, recallTuningInitPatch } from '../../lib/recall-tuning.js';
import { effectivePeerId } from '../../lib/recall-peer.js';

async function fixture(t, value) {
  const directory = await mkdtemp(join(tmpdir(), 'ovm-config-oracle-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'ovcli.conf');
  await writeFile(path, JSON.stringify(value));
  return path;
}

test('actual official settings merge overrides raw values before coercion', async t => {
  for (const raw of ['invalid', null, '', 250000.4, [250000], true]) {
    const config = { plugin: { commitTokenThreshold: raw, dsh: { commitIdleSeconds: 600 } } };
    const path = await fixture(t, config);
    const legacy = { commitTokenThreshold: 700000 };
    const expected = resolveSettings('dsh', { env: {}, cliFile: config, legacy });
    const actual = await readCommitTuning(path, { env: {}, legacy });
    assert.equal(actual.kind, 'ready');
    assert.equal(actual.knobs.commitTokenThreshold.value, expected.settings.commitTokenThreshold);
  }
  const config = { plugin: { commitTokenThreshold: 250000, dsh: { commitTokenThreshold: null } } };
  const path = await fixture(t, config);
  const actual = await readCommitTuning(path, { env: {} });
  assert.equal(actual.kind, 'unavailable', 'invalid-present DSH overrides must not masquerade as an absent editable field');
});

test('canonical file drafts preserve valid coerced raw values during unrelated edits and no-ops', async t => {
  const config = { plugin: { dsh: { commitTokenThreshold: '250000.4', commitIdleSeconds: 600, autoCommitOnCompact: 'yes', unrelated: 'preserve' } } };
  const path = await fixture(t, config);
  const view = await readCommitTuning(path, { env: {} });
  assert.equal(view.kind, 'ready');
  assert.equal(view.knobs.commitTokenThreshold.fileValue, 250000);
  assert.equal(view.knobs.autoCommitOnCompact.fileValue, true);
  const before = await readFile(path, 'utf8');
  const unchanged = await saveCommitTuning(path, { commitTokenThreshold: 250000, commitIdleSeconds: 600, autoCommitOnCompact: true }, view.revision);
  assert.equal(unchanged.changed, false);
  assert.equal(await readFile(path, 'utf8'), before);
  await saveCommitTuning(path, { commitTokenThreshold: 250000, commitIdleSeconds: 0, autoCommitOnCompact: true }, await readConfigRevision(path));
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')).plugin.dsh, { ...config.plugin.dsh, commitIdleSeconds: 0 });
});

test('legacy and host input remain distinct sources below the official file merge', async t => {
  const path = await fixture(t, {});
  const legacy = await readCommitTuning(path, { env: {}, legacy: { commitTokenThreshold: 600000 } });
  assert.equal(legacy.kind, 'ready');
  assert.equal(legacy.knobs.commitTokenThreshold.value, 600000);
  assert.equal(legacy.knobs.commitTokenThreshold.source, 'ov.conf');
  const host = await readCommitTuning(path, { env: {}, legacy: { commitTokenThreshold: 600000 }, hostInput: { commitTokenThreshold: 700000 } });
  assert.equal(host.kind, 'ready');
  assert.equal(host.knobs.commitTokenThreshold.value, 700000);
  assert.equal(host.knobs.commitTokenThreshold.source, 'host');
});

test('existing recall views use the same official raw merge and do not initialize over legacy or host input', () => {
  const config = { plugin: { recallPeerScope: 'actor', scoreThreshold: 0.8, recallLimit: 20,
    dsh: { recallPeerScope: 'invalid', scoreThreshold: 'invalid', recallLimit: null } } };
  const expected = resolveSettings('dsh', { env: {}, cliFile: config });
  assert.equal(effectiveRecallScope(config).scope, expected.settings.recallPeerScope);
  const actual = effectiveRecallTuning(config);
  assert.equal(actual.scoreThreshold.value, expected.settings.scoreThreshold);
  assert.equal(actual.recallLimit.value, expected.settings.recallLimit);
  const context = { legacy: { scoreThreshold: 0.7, timeoutMs: 20000 }, hostInput: { recallQueryExpansion: 'off' } };
  const inherited = effectiveRecallTuning({}, {}, {}, context);
  assert.equal(inherited.scoreThreshold.source, 'ov.conf');
  assert.equal(inherited.recallQueryExpansion.source, 'host');
  assert.deepEqual(recallTuningInitPatch(inherited), {});
});

test('peer pin raw merging and actual host precedence match the official loader', () => {
  const config = { plugin: { peerId: 'shared', dsh: { peerId: null } } };
  assert.equal(effectivePeerId(config).peerId, '');
  const actual = effectivePeerId(config, { OPENVIKING_PEER_ID: 'env' }, { hostInput: { peerId: 'host' } });
  assert.equal(actual.peerId, 'host');
  assert.equal(actual.source, 'host');
});
