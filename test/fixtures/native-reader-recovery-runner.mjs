import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
const root = process.env.HOME;
const scenario = process.argv[2];
const endpoint = 'http://127.0.0.1:40000';
const preferences = join(process.env.DSH_HOME, 'plugin-data/dsh-openviking-manager/preferences.json');
await mkdir(process.env.OPENVIKING_HOME, { recursive: true });
await mkdir(join(process.env.DSH_HOME, 'plugin-data/dsh-openviking-manager'), { recursive: true });
await writeFile(process.env.OPENVIKING_CLI_CONFIG_FILE, JSON.stringify({ url: endpoint, api_key: 'dummy' }));
await writeFile(process.env.OPENVIKING_CONFIG_FILE, '{}');
await writeFile(preferences, scenario === 'preferences' ? '{broken' : '{}');
const requests = [];
globalThis.fetch = async (input, init) => {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
  assert.equal(url.origin, endpoint, 'all network intercepted, real services forbidden');
  requests.push({ path: url.pathname, method: init?.method || 'GET' });
  let result;
  if (url.pathname === '/api/v1/system/status') result = { user: 'reader' };
  else if (url.pathname === '/api/v1/fs/ls') result = url.searchParams.get('uri') === 'viking://user' ? [{ name: 'reader', isDir: true }] : [];
  else if (url.pathname === '/api/v1/content/read') result = 'REVIEW_PROFILE_SENTINEL';
  else if (url.pathname === '/api/v1/search/search') result = { rendered: 'REVIEW_RECALL_SENTINEL', entries: [], stats: {} };
  else if (/\/sessions\/.+\/(messages(?:\/batch)?|config|commit)$/.test(url.pathname)) result = { message_id: 'dummy', status: 'committed' };
  else throw new Error('unexpected mock path ' + url.pathname);
  return new Response(JSON.stringify({ status: 'success', result }), { headers: { 'content-type': 'application/json' } });
};
const official = await import('@openviking/dsh-memory-plugin');
const manager = await import('../../lib/index.js');
const input = { endpoint, apiKey: 'dummy', mcpEnabled: false, autoCapture: true, autoRecall: true, workspacePeer: false, peerSource: 'none', skillCatalog: false, recallCompress: 'off', recallQueryExpansion: 'off', recallLedger: false, timeoutMs: 3000 };
const handlers = new Map(), cleanup = [], routes = [];
const runtime = { name: 'openviking-memory', fibers: new Set([{ state: 2, config: input }]) };
const ctx = {
  registry: { get: key => key === official ? runtime : undefined, forEach: visit => visit(runtime, official) },
  webServer: { register: route => { routes.push(route); return () => {}; }, getOrigin: () => endpoint },
  tools: { guard: () => () => {} },
  on: (event, fn, options) => { const list = handlers.get(event) ?? []; options?.prepend ? list.unshift(fn) : list.push(fn); handlers.set(event, list); return () => {}; },
  effect: setup => { const dispose = setup(); if (typeof dispose === 'function') cleanup.push(dispose); },
};
official.apply(ctx, input);
manager.apply(ctx);
const emit = async (event, ...args) => { for (const fn of handlers.get(event) ?? []) await fn(...args); };
const messages = text => [{ id: text, role: 'user', source: { kind: 'agent-message' }, content: [{ type: 'text', text }] }];
const injections = [];
const session = { id: 'subject', header: { cwd: root, ...(scenario === 'preferences' ? {} : { origin: 'subagent', parentSession: 'parent' }) }, ownEvents: () => [] };
const agent = { id: session.id, session, status: 'idle', ctx: { effect: () => {} }, inject: value => injections.push(value) };
const preStep = async (batch, step) => {
  const payload = { agent, messages: batch, turn: 1, step, signal: new AbortController().signal };
  const list = handlers.get('agent/pre-step') ?? [];
  const call = i => i === list.length ? Promise.resolve({ kind: 'enter', messages: batch }) : list[i](payload, () => call(i + 1));
  return call(0);
};
const route = routes.find(route => route.path.endsWith('/session-toggle'));
const toggle = async (mode, id = session.id) => {
  const req = Readable.from(mode ? [Buffer.from(JSON.stringify({ sessionId: id, mode }))] : []);
  Object.assign(req, { method: mode ? 'PUT' : 'GET', url: route.path + '?sessionId=' + id, headers: { host: '127.0.0.1', 'content-type': 'application/json' } });
  let text = '', status;
  const res = { setHeader() {}, writeHead: code => { status = code; }, end: value => { text += value; } };
  await route.handler(req, res);
  return { status, ...JSON.parse(text) };
};
await emit('session/created', session);
await emit('agent/created', { agent, source: 'startup' });
const profileReads = () => requests.filter(r => r.path === '/api/v1/content/read').length;
if (scenario === 'compact') {
  await emit('session/event', session, { type: 'compaction/start' });
  const prompt = await preStep(messages('task after compact'), 1);
  const afterPrompt = profileReads();
  const empty = await preStep([], 2);
  console.log(JSON.stringify({ scenario, promptProfile: JSON.stringify(prompt).includes('REVIEW_PROFILE_SENTINEL'), emptyProfile: JSON.stringify(empty).includes('REVIEW_PROFILE_SENTINEL'), afterPrompt, afterEmpty: profileReads() }));
} else if (scenario === 'cwd') {
  session.header.cwd = join(root, 'different-worktree');
  await mkdir(session.header.cwd, { recursive: true });
  const before = await toggle();
  const first = await preStep(messages('task at new cwd'), 1);
  const second = await preStep(messages('retry at new cwd'), 2);
  console.log(JSON.stringify({ scenario, before, api: await toggle(), reads: requests.length, firstHasRecall: JSON.stringify(first).includes('REVIEW_RECALL_SENTINEL'), retryHasRecall: JSON.stringify(second).includes('REVIEW_RECALL_SENTINEL') }));
} else if (scenario === 'ambiguous') {
  const off = await toggle('off');
  runtime.fibers.add({ state: 2, config: input });
  const full = await toggle('full');
  console.log(JSON.stringify({ scenario, off, full }));
} else if (scenario === 'preferences') {
  session.header.origin = undefined;
  const before = await toggle();
  await writeFile(preferences, '{"sessionModes":{"other":"off"}}');
  const saved = await toggle('full');
  console.log(JSON.stringify({ scenario, before, saved, after: await toggle(), other: await toggle(undefined, 'other') }));
}
for (const dispose of cleanup.reverse()) await dispose();
