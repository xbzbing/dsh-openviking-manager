import assert from "node:assert/strict";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { makeManagerRoutes, MANAGER_API_PREFIX } from "../../lib/manager-api.js";
import { ManagerReloadState } from "../../lib/manager-reload-state.js";
import { saveSessionMode } from "../../lib/session-mode-preferences.js";
import { SessionModeRuntimeUnconfirmedError } from "../../lib/session-admission-state.js";

async function fixture(t, options = {}) {
  const root = await mkdtemp(join(await realpath(tmpdir()), "ovm-activity-ops-"));
  const config = join(root, "ovcli.conf");
  const preferencesPath = join(root, "preferences.json");
  const seen = [];
  await writeFile(config, "{}");
  const routes = makeManagerRoutes({
    env: { OPENVIKING_HOME: root, DSH_HOME: root }, ovcliPath: config, ovconfPath: join(root, "ov.conf"), preferencesPath,
    sessionGateStatus: () => ({ available: true, kind: "policy" }),
    sessionAdmission: { get: () => ({ mode: "full" }), setMode: (id, mode) => saveSessionMode(preferencesPath, id, mode) },
    recordManagerActivity: event => seen.push(event), ...options,
  });
  const byPath = new Map(routes.map(route => [route.path, route.handler]));
  const server = createServer((req, res) => byPath.get(new URL(req.url, "http://localhost").pathname)(req, res));
  await new Promise(done => server.listen(0, "127.0.0.1", done));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(done => server.close(done));
    assert.equal(await realpath(root), root);
    assert.ok(root.startsWith(join(await realpath(tmpdir()), "ovm-activity-ops-")));
    await rm(root, { recursive: true, force: true });
  });
  const request = async (path, method, payload, headers) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${MANAGER_API_PREFIX}/${path}?cwd=${encodeURIComponent(root)}`, {
      method, headers, body: payload === undefined ? undefined : JSON.stringify(payload),
    });
    return { status: res.status, body: await res.json() };
  };
  return { config, seen, request, preferencesPath };
}

test("mode writes count once per actual change; refusals, reads and duplicate writes are not activity", async t => {
  const { request, seen } = await fixture(t);
  const choice = { sessionId: "local-session", mode: "off" };
  assert.equal((await request("session-toggle", "PUT", choice, { Origin: "https://invalid.example" })).status, 403);
  assert.equal((await request("session-toggle", "GET")).status, 400);
  assert.equal((await request("session-toggle", "PUT", { ...choice, mode: "invalid" })).status, 400);
  const results = await Promise.all([request("session-toggle", "PUT", choice), request("session-toggle", "PUT", choice)]);
  assert.deepEqual(results.map(result => result.status), [200, 200]);
  assert.deepEqual(seen, [{ metric: "modeChanged", count: 1, sessionId: choice.sessionId }]);
});

test("an unconfirmed mode application is a failed mode operation, not a generic config save", async t => {
  const { request, seen } = await fixture(t, { sessionAdmission: {
    get: () => ({ mode: "off" }), setMode: async () => { throw new SessionModeRuntimeUnconfirmedError(); },
  } });
  assert.equal((await request("session-toggle", "PUT", { sessionId: "local-session", mode: "off" })).status, 409);
  assert.deepEqual(seen, [{ metric: "modeFailed", count: 1, sessionId: "local-session" }]);
});

test("config save and official reload have independent outcomes; no-op and stale commit patches are not saves", async t => {
  const { request, seen } = await fixture(t, { restartMemoryPlugin: async () => { throw new Error("not-an-activity-field"); } });
  const view = (await request("commit-tuning", "GET")).body.value;
  const values = { commitTokenThreshold: 250000, commitIdleSeconds: 0, autoCommitOnCompact: false };
  const save = await request("commit-tuning", "PUT", { revision: view.revision, values });
  assert.equal(save.body.value.save.changed, true);
  assert.equal(save.body.value.restart.restarted, false);
  const noop = await request("commit-tuning", "PUT", { revision: save.body.value.revision, values });
  assert.equal(noop.body.value.save.changed, false);
  assert.equal((await request("commit-tuning", "PUT", { revision: view.revision, values })).status, 409);
  assert.deepEqual(seen, [{ metric: "configSaved", count: 1 }, { metric: "reloadFailed", count: 1 }]);
});

test("preferences persist success and failure, ignoring reads and malformed requests even if the recorder throws", async t => {
  const captured = [];
  const { request, preferencesPath } = await fixture(t, { recordManagerActivity: event => { captured.push(event); throw new Error("broken recorder"); } });
  assert.equal((await request("ui-preferences", "GET")).status, 200);
  assert.equal((await request("ui-preferences", "PUT", {})).status, 400);
  assert.equal((await request("ui-preferences", "PUT", { mcpTools: "off" })).status, 200);
  await writeFile(preferencesPath, "not-json");
  assert.equal((await request("ui-preferences", "PUT", { mcpTools: "all" })).status, 500);
  assert.deepEqual(captured, [{ metric: "configSaved", count: 1 }, { metric: "configFailed", count: 1 }]);
});

test("one actual restart counts once even when a second request is refused while it is running", async t => {
  const started = Promise.withResolvers();
  const complete = Promise.withResolvers();
  const { request, seen } = await fixture(t, { restartMemoryPlugin: async () => { started.resolve(); await complete.promise; return { restarted: true, count: 2 }; } });
  const first = request("recall-scope/restart", "POST");
  await started.promise;
  try {
    assert.equal((await request("recall-scope/restart", "POST")).status, 409);
  } finally { complete.resolve(); }
  assert.equal((await first).status, 200);
  assert.deepEqual(seen, [{ metric: "reloadOk", count: 1 }]);
});

test("a dispatched reload that times out never counts a second outcome when it eventually completes", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const seen = [];
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const reload = new ManagerReloadState({ timeoutMs: 10000, sample: async cwd => ({ cwd, fingerprint: "revision", confirmable: true }),
    restart: async () => { started.resolve(); await finish.promise; return { restarted: true, count: 1 }; },
    onDispatchResult: result => seen.push(result.reason),
  });
  const timed = reload.restart("/workspace");
  await started.promise;
  t.mock.timers.tick(10001);
  assert.equal((await timed).reason, "restart-timeout");
  finish.resolve();
  await new Promise(done => setImmediate(done));
  assert.deepEqual(seen, ["restart-timeout"]);
});
