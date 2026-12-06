import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';
import { Readable } from 'node:stream';
import { makeManagerRoutes, MANAGER_API_PREFIX } from '../../lib/manager-api.js';
import { resolveConfig } from '../../node_modules/@openviking/dsh-memory-plugin/config.mjs';
import { peerSourceTemplates } from '../../node_modules/@openviking/dsh-memory-plugin/shared/workspace-peer.mjs';

const officialPackageDir = dirname(createRequire(import.meta.url).resolve('@openviking/dsh-memory-plugin/package.json'));
async function fixture(t, { input = {}, legacy = {}, config = {}, overrides = {} } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'ovm-peer-source-context-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const configPath = join(root, 'ovcli.conf'); const ovconfPath = join(root, 'ov.conf');
  await writeFile(configPath, JSON.stringify(config));
  await writeFile(ovconfPath, JSON.stringify({ dsh: legacy }));
  const env = { DSH_HOME: join(root, 'dsh'), OPENVIKING_HOME: join(root, 'home'), OPENVIKING_STATE_DIR: join(root, 'state'),
    OPENVIKING_CLI_CONFIG_FILE: configPath, OPENVIKING_CONFIG_FILE: ovconfPath, ...overrides };
  const routes = new Map(makeManagerRoutes({ env, commitContext: () => ({ input, officialPackageDir }) }).map(route => [route.path, route.handler]));
  const request = async (method = 'GET', body) => {
    const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]);
    req.method = method; req.url = MANAGER_API_PREFIX + '/peer-source?cwd=' + encodeURIComponent(root); req.headers = { host: '127.0.0.1', 'content-type': 'application/json' };
    const response = {};
    await routes.get(MANAGER_API_PREFIX + '/peer-source')(req, { writeHead(status, headers) { response.status = status; response.headers = headers; }, end(text) { response.body = JSON.parse(text); } });
    return response;
  };
  return { root, configPath, input, env, request };
}

for (const [name, setup, origin] of [
  ['host none', { input: { peerSource: 'none' } }, 'host'],
  ['legacy none', { legacy: { peerSource: 'none' } }, 'ov.conf'],
  ['environment none', { input: { peerSource: 'cwd' }, overrides: { OPENVIKING_PEER_SOURCE: 'none' } }, 'env'],
  ['file overrides host', { input: { peerSource: 'none' }, config: { plugin: { dsh: { peerSource: 'cwd' } } } }, 'plugin.dsh'],
]) test(`real peer-source route preserves ${name} and cannot schedule a false default initialization`, async t => {
  const f = await fixture(t, setup);
  const before = await readFile(f.configPath, 'utf8');
  const official = resolveConfig(f.input, f.env, f.root);
  const response = await f.request();
  assert.equal(response.status, 200);
  assert.equal(response.headers['cache-control'], 'no-store');
  assert.deepEqual(response.body.value.templates, peerSourceTemplates(official.peerSource, () => {}));
  assert.equal(response.body.value.origin, origin);
  assert.equal(response.body.value.configured, true);
  assert.equal(response.body.value.runtimeState, 'unknown');
  assert.equal(response.body.value.restartPending, true);
  assert.equal(response.body.value.origin === 'default', false, 'the UI initialization condition must remain false');
  assert.equal(await readFile(f.configPath, 'utf8'), before);
});

test('raw DSH override masks a shared rule before the actual official coercion', async t => {
  const f = await fixture(t, { config: { plugin: { peerSource: 'none', dsh: { peerSource: [] } } } });
  const expected = resolveConfig({}, f.env, f.root);
  const response = await f.request();
  assert.deepEqual(response.body.value.templates, peerSourceTemplates(expected.peerSource, () => {}));
  assert.equal(response.body.value.origin, 'default');
  assert.equal(response.body.value.configured, false);
});

test('peer source read and save failures do not return credential-bearing config text', async t => {
  const f = await fixture(t);
  await writeFile(f.configPath, '{"api_key":"dummy-private-value" BROKEN');
  const before = await readFile(f.configPath, 'utf8');
  const read = await f.request();
  assert.equal(read.status, 500);
  assert.equal(read.body.error, 'Unable to read the peer source rule');
  assert.equal(JSON.stringify(read.body).includes('dummy-private-value'), false);
  const saved = await f.request('PUT', { peerSource: 'cwd' });
  assert.equal(saved.status, 400);
  assert.equal(saved.body.error, 'Unable to save the peer source rule');
  assert.equal(JSON.stringify(saved.body).includes('dummy-private-value'), false);
  assert.equal(await readFile(f.configPath, 'utf8'), before);
});
