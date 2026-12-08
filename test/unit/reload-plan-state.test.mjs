import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import { makeManagerRoutes, MANAGER_API_PREFIX } from '../../lib/manager-api.js';
import { ManagerReloadState } from '../../lib/manager-reload-state.js';
import { readConfigRevision } from '../../lib/config-mutation.js';

function latch() { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; }
async function fixture(t, restartMemoryPlugin, options = {}, followEnv = false) {
  const root = await mkdtemp(join(tmpdir(), 'ovm-reload-plan-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const configPath = join(root, 'ovcli.conf'); const ovconfPath = join(root, 'ov.conf');
  await writeFile(configPath, JSON.stringify({ plugin: { dsh: { recallPeerScope: 'all' } } }, null, 2) + '\n');
  await writeFile(ovconfPath, '{}');
  const env = { DSH_HOME: join(root, 'dsh'), OPENVIKING_HOME: join(root, 'home'), OPENVIKING_STATE_DIR: join(root, 'state'), OPENVIKING_CLI_CONFIG_FILE: configPath, OPENVIKING_CONFIG_FILE: ovconfPath };
  const routes = new Map(makeManagerRoutes({ ...(followEnv ? {} : { ovcliPath: configPath, ovconfPath }), env, restartMemoryPlugin, ...options }).map(route => [route.path, route.handler]));
  const request = async (suffix, method = 'GET', body) => {
    const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]);
    req.method = method; req.url = MANAGER_API_PREFIX + suffix + '?cwd=' + encodeURIComponent(root); req.headers = { host: '127.0.0.1', 'content-type': 'application/json' };
    const response = {};
    await routes.get(MANAGER_API_PREFIX + suffix)(req, { writeHead(status, headers) { response.status = status; response.headers = headers; }, end(text) { response.body = JSON.parse(text); } });
    return response;
  };
  return { root, configPath, ovconfPath, request, env };
}

test('initial file plans are unknown; manual reload acknowledges every card including commit tuning', async t => {
  const f = await fixture(t, async () => ({ restarted: true, count: 1 }));
  for (const suffix of ['/recall-scope', '/recall-tuning', '/recall-peer', '/commit-tuning']) {
    const initial = await f.request(suffix);
    assert.equal(initial.body.value.restartPending, true, suffix);
    assert.equal(initial.body.value.runtimeState, 'unknown', suffix);
  }
  const initial = (await f.request('/commit-tuning')).body.value;
  await writeFile(f.configPath, JSON.stringify({ plugin: { dsh: { recallPeerScope: 'all', commitTokenThreshold: 250000 } } }));
  assert.equal((await f.request('/commit-tuning')).body.value.restartPending, true);
  await f.request('/recall-scope/restart', 'POST');
  for (const suffix of ['/recall-scope', '/recall-tuning', '/recall-peer', '/commit-tuning']) {
    const after = await f.request(suffix);
    assert.equal(after.body.value.restartPending, false, suffix);
    assert.equal(after.body.value.runtimeState, 'confirmed-plan', suffix);
  }
  assert.notEqual((await f.request('/commit-tuning')).body.value.revision, initial.revision);
});

test('manual reload cannot acknowledge an ordinary save that happened after its plan sample', async t => {
  const started = latch(); const release = latch(); let applied;
  let f;
  f = await fixture(t, async () => { applied = JSON.parse(await readFile(f.configPath, 'utf8')).plugin.dsh.recallPeerScope; started.resolve(); await release.promise; return { restarted: true, count: 1 }; });
  const pending = f.request('/recall-scope/restart', 'POST');
  await started.promise;
  try { await f.request('/recall-scope', 'PUT', { scope: 'actor' }); }
  finally { release.resolve(); await pending; }
  const after = (await f.request('/recall-scope')).body.value;
  assert.equal(applied, 'all'); assert.equal(after.scope, 'actor');
  assert.equal(after.restartPending, true);
  assert.equal(after.runtimeState, 'pending');
});

test('an unreadable initial config plan does not produce an unhandled startup rejection', async t => {
  const f = await fixture(t);
  const module = new URL('../../lib/manager-api.js', import.meta.url).href;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `import {makeManagerRoutes} from ${JSON.stringify(module)};makeManagerRoutes({ovcliPath:${JSON.stringify(f.root)},ovconfPath:${JSON.stringify(join(f.root, 'ov.conf'))},env:{}});`], { encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
});

test('automatic reload releases the write queue before waiting for the plugin', async t => {
  const started = latch(); const release = latch();
  const f = await fixture(t, async () => { started.resolve(); await release.promise; return { restarted: true, count: 1 }; });
  const initial = (await f.request('/commit-tuning')).body.value;
  const save = f.request('/commit-tuning', 'PUT', { revision: initial.revision, values: { commitTokenThreshold: 250000, commitIdleSeconds: 0, autoCommitOnCompact: false } });
  await started.promise;
  let timer;
  try {
    const ordinary = await Promise.race([f.request('/recall-scope', 'PUT', { scope: 'actor' }), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('ordinary save blocked behind reload')), 1000); })]);
    assert.equal(ordinary.status, 200);
  } finally { clearTimeout(timer); release.resolve(); }
  const saved = await save;
  assert.equal(saved.status, 200);
  assert.equal(saved.body.value.restart.restarted, true);
  assert.equal(saved.body.value.restartPending, true, 'a later ordinary write was not part of the reload plan');
});

test('environment changes invalidate both reload acknowledgement and stale commit revisions', async t => {
  const f = await fixture(t, async () => ({ restarted: true, count: 1 }));
  await f.request('/recall-scope/restart', 'POST');
  const initial = (await f.request('/commit-tuning')).body.value;
  assert.equal(initial.restartPending, false);
  f.env.OPENVIKING_COMMIT_TOKEN_THRESHOLD = '700000';
  const changed = (await f.request('/commit-tuning')).body.value;
  assert.equal(changed.knobs.commitTokenThreshold.source, 'env');
  assert.equal(changed.restartPending, true);
  assert.notEqual(changed.revision, initial.revision);
  const stale = await f.request('/commit-tuning', 'PUT', { revision: initial.revision, values: { commitTokenThreshold: 250000, commitIdleSeconds: 0, autoCommitOnCompact: false } });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, 'config-revision-conflict');
});

test('an explicitly requested but unavailable mounted context does not use an unrelated schema copy', async t => {
  const f = await fixture(t, async () => ({ restarted: true, count: 1 }), { commitContext: () => undefined });
  const view = (await f.request('/commit-tuning')).body.value;
  assert.equal(view.kind, 'unavailable');
  assert.equal(view.runtimeState, 'unknown');
  const write = await f.request('/commit-tuning', 'PUT', { revision: view.revision, values: { commitTokenThreshold: 250000, commitIdleSeconds: 0, autoCommitOnCompact: false } });
  assert.equal(write.status, 409);
  assert.equal(write.body.code, 'commit-tuning-unavailable');
});

test('real routes preserve legacy and host plan sources without copying them into a file draft', async t => {
  const officialPackageDir = dirname(createRequire(import.meta.url).resolve('@openviking/dsh-memory-plugin/package.json'));
  const input = { autoCommitOnCompact: false };
  const f = await fixture(t, async () => ({ restarted: true, count: 1 }), { commitContext: () => ({ input, officialPackageDir }) });
  await writeFile(f.ovconfPath, JSON.stringify({ dsh: { commitTokenThreshold: 700000 } }));
  const view = (await f.request('/commit-tuning')).body.value;
  assert.equal(view.knobs.commitTokenThreshold.value, 700000);
  assert.equal(view.knobs.commitTokenThreshold.source, 'ov.conf');
  assert.equal(view.knobs.autoCommitOnCompact.value, false);
  assert.equal(view.knobs.autoCommitOnCompact.source, 'host');
  assert.equal(view.knobs.commitTokenThreshold.fileValue, null);
  const bytes = await readFile(f.configPath, 'utf8');
  input.commitIdleSeconds = 300;
  const stale = await f.request('/commit-tuning', 'PUT', { revision: view.revision, values: { commitTokenThreshold: null, commitIdleSeconds: null, autoCommitOnCompact: null } });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, 'config-revision-conflict');
  assert.equal(await readFile(f.configPath, 'utf8'), bytes);
});

test('ordinary saves remain successful and the built-in schema keeps the view readable during a reload gap', async t => {
  const officialPackageDir = dirname(createRequire(import.meta.url).resolve('@openviking/dsh-memory-plugin/package.json'));
  const started = latch(); const release = latch(); let available = true;
  const f = await fixture(t, async () => { available = false; started.resolve(); await release.promise; available = true; return { restarted: true, count: 1 }; },
    { commitContext: () => available ? { input: {}, officialPackageDir } : undefined });
  const restart = f.request('/recall-scope/restart', 'POST');
  await started.promise;
  try {
    for (const [suffix, body] of [['/recall-scope', { scope: 'actor' }], ['/recall-tuning', { recallLimit: 12 }], ['/recall-peer', { peerId: 'saved-peer' }], ['/peer-source', { peerSource: 'cwd' }]]) {
      const saved = await f.request(suffix, 'PUT', body);
      assert.equal(saved.status, 200, suffix);
      assert.equal(saved.body.ok, true, suffix);
      // The mounted fiber is gone for this moment, so the view is read from the
      // built-in schema and reports the saved value with an unknown runtime.
      assert.equal(saved.body.value.runtimeState, 'unknown', suffix);
      assert.equal(saved.body.value.restartPending, true, suffix);
    }
    const file = JSON.parse(await readFile(f.configPath, 'utf8'));
    assert.equal(file.plugin.dsh.recallPeerScope, 'actor');
    assert.equal(file.plugin.dsh.recallLimit, 12);
    assert.equal(file.plugin.dsh.peerId, 'saved-peer');
    assert.equal(file.plugin.dsh.peerSource, 'cwd');
  } finally { release.resolve(); await restart; }
});

test('a persisted commit save reports its known revision when automatic reload loses the mounted context', async t => {
  const officialPackageDir = dirname(createRequire(import.meta.url).resolve('@openviking/dsh-memory-plugin/package.json'));
  let available = true;
  const f = await fixture(t, async () => { available = false; return { restarted: false, count: 1, reason: 'restart-failed', error: 'private-key-error' }; },
    { commitContext: () => available ? { input: {}, officialPackageDir } : undefined });
  const initial = (await f.request('/commit-tuning')).body.value;
  const saved = await f.request('/commit-tuning', 'PUT', { revision: initial.revision, values: { commitTokenThreshold: 250000, commitIdleSeconds: 0, autoCommitOnCompact: false } });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.value.kind, 'unavailable');
  assert.equal(saved.body.value.save.changed, true);
  assert.match(saved.body.value.save.revision, /^[a-f0-9]{64}$/);
  assert.equal(saved.body.value.save.revision, await readConfigRevision(f.configPath));
  assert.equal(saved.body.value.revision, saved.body.value.save.revision);
  assert.equal(saved.body.value.restart.restarted, false);
  assert.equal(saved.body.value.restart.count, 1);
  assert.equal(saved.body.value.restartPending, true);
  assert.equal(saved.body.value.runtimeState, 'unknown');
  assert.equal(JSON.stringify(saved.body).includes('private-key-error'), false);
  assert.equal(JSON.parse(await readFile(f.configPath, 'utf8')).plugin.dsh.commitTokenThreshold, 250000);
});

test('a post-save context read error cannot turn a confirmed file save into HTTP 500', async t => {
  const officialPackageDir = dirname(createRequire(import.meta.url).resolve('@openviking/dsh-memory-plugin/package.json'));
  let available = true;
  const f = await fixture(t, async () => { available = false; return { restarted: true, count: 1 }; },
    { commitContext: () => { if (!available) throw new Error('private-context-error'); return { input: {}, officialPackageDir }; } });
  const initial = (await f.request('/commit-tuning')).body.value;
  const saved = await f.request('/commit-tuning', 'PUT', { revision: initial.revision, values: { commitTokenThreshold: 250000, commitIdleSeconds: 0, autoCommitOnCompact: false } });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.value.kind, 'unavailable');
  assert.equal(saved.body.value.save.changed, true);
  assert.equal(saved.body.value.save.revision, await readConfigRevision(f.configPath));
  assert.equal(saved.body.value.restart.restarted, true);
  assert.equal(JSON.stringify(saved.body).includes('private-context-error'), false);
});

test('automatic reload timeout preserves a successful commit save while the dispatched operation remains fenced', async t => {
  const officialPackageDir = dirname(createRequire(import.meta.url).resolve('@openviking/dsh-memory-plugin/package.json'));
  const release = latch(); let available = true;
  const f = await fixture(t, async () => { available = false; await release.promise; available = true; return { restarted: true, count: 1 }; },
    { restartTimeoutMs: 25, commitContext: () => available ? { input: {}, officialPackageDir } : undefined });
  const initial = (await f.request('/commit-tuning')).body.value;
  let keepAlive;
  try {
    const saved = await Promise.race([f.request('/commit-tuning', 'PUT', { revision: initial.revision, values: { commitTokenThreshold: 250000, commitIdleSeconds: 0, autoCommitOnCompact: false } }),
      new Promise((_, reject) => { keepAlive = setTimeout(() => reject(new Error('commit timeout response did not return')), 2000); })]);
    assert.equal(saved.status, 200);
    assert.equal(saved.body.value.kind, 'unavailable');
    assert.equal(saved.body.value.save.changed, true);
    assert.equal(saved.body.value.revision, await readConfigRevision(f.configPath));
    assert.equal(saved.body.value.restart.reason, 'restart-timeout');
    assert.equal(saved.body.value.runtimeState, 'unknown');
    assert.equal((await f.request('/recall-scope/restart', 'POST')).status, 409);
  } finally { release.resolve(); clearTimeout(keepAlive); }
});

test('sampling timeout releases the fence even when no sampler ever settles', async () => {
  let samples = 0; let dispatched = 0;
  const reload = new ManagerReloadState({ sample: cwd => ++samples === 1 ? new Promise(() => {}) : Promise.resolve({ cwd, fingerprint: cwd, confirmable: true }),
    restart: async () => { dispatched++; return { restarted: true, count: 1 }; }, timeoutMs: 25 });
  let keepAlive;
  try {
    const result = await Promise.race([reload.restart('first'), new Promise((_, reject) => { keepAlive = setTimeout(() => reject(new Error('sampling timeout did not return')), 1000); })]);
    assert.equal(result.reason, 'restart-timeout');
    assert.equal(dispatched, 0);
    assert.equal(reload.isRestarting(), false);
    assert.equal((await reload.restart('second')).restarted, true);
    assert.equal(dispatched, 1);
  } finally { clearTimeout(keepAlive); }
});

test('a late timed-out sampler cannot dispatch or release a newer operation fence', async () => {
  const sample = latch(); const dispatched = latch(); const finish = latch();
  let samples = 0; let calls = 0;
  const options = { sample: cwd => ++samples === 1 ? sample.promise : Promise.resolve({ cwd, fingerprint: cwd, confirmable: true }),
    restart: async () => { calls++; dispatched.resolve(); await finish.promise; return { restarted: true, count: 1 }; }, timeoutMs: 25 };
  const reload = new ManagerReloadState(options);
  let keepAlive;
  const deadline = new Promise((_, reject) => { keepAlive = setTimeout(() => reject(new Error('reload checkpoint did not return')), 2000); });
  try {
    assert.equal((await Promise.race([reload.restart('old'), deadline])).reason, 'restart-timeout');
    options.timeoutMs = 1000;
    const newer = reload.restart('new');
    await Promise.race([dispatched.promise, deadline]);
    sample.resolve({ cwd: 'old', fingerprint: 'old', confirmable: true });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls, 1);
    assert.equal(reload.isRestarting(), true);
    finish.resolve();
    assert.equal((await newer).restarted, true);
    assert.equal(reload.isRestarting(), false);
  } finally { sample.resolve({ cwd: 'old', fingerprint: 'old', confirmable: true }); finish.resolve(); clearTimeout(keepAlive); }
});

test('a changed config selector is read-only until the manager rebinds, never a false loaded acknowledgement', async t => {
  const f = await fixture(t, async () => ({ restarted: true, count: 1 }), {}, true);
  const original = await readFile(f.configPath, 'utf8');
  const replacement = join(f.root, 'other.conf');
  await writeFile(replacement, '{"plugin":{"dsh":{"commitTokenThreshold":900000}}}');
  f.env.OPENVIKING_CLI_CONFIG_FILE = replacement;
  const view = (await f.request('/commit-tuning')).body.value;
  assert.equal(view.kind, 'unavailable');
  await f.request('/recall-scope/restart', 'POST');
  assert.equal((await f.request('/commit-tuning')).body.value.restartPending, true);
  const refused = await f.request('/recall-scope', 'PUT', { scope: 'actor' });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.code, 'config-source-changed');
  assert.equal(await readFile(f.configPath, 'utf8'), original);
});

test('cooperating changes that restore identical bytes still invalidate a pre-dispatch acknowledgement', async t => {
  const started = latch(); const release = latch();
  const f = await fixture(t, async () => { started.resolve(); await release.promise; return { restarted: true, count: 1 }; });
  const before = await readFile(f.configPath, 'utf8');
  const restart = f.request('/recall-scope/restart', 'POST');
  await started.promise;
  try {
    await f.request('/recall-scope', 'PUT', { scope: 'actor' });
    await f.request('/recall-scope', 'PUT', { scope: 'all' });
    assert.equal(await readFile(f.configPath, 'utf8'), before);
  } finally { release.resolve(); await restart; }
  assert.equal((await f.request('/recall-scope')).body.value.restartPending, true);
});

test('reload acknowledgement history is bounded and eviction conservatively returns to unknown', async () => {
  const reload = new ManagerReloadState({ sample: async cwd => ({ cwd, fingerprint: cwd, confirmable: true }), restart: async () => ({ restarted: true, count: 1 }), timeoutMs: 1000 });
  for (let i = 0; i < 65; i++) await reload.restart(String(i));
  assert.equal(reload.state({ cwd: '0', fingerprint: '0', confirmable: true }).runtimeState, 'unknown');
  assert.equal(reload.state({ cwd: '64', fingerprint: '64', confirmable: true }).runtimeState, 'confirmed-plan');
});
