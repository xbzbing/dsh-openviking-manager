import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:http";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeManagerRoutes } from "../../lib/manager-api.js";

const path = "/plugins/dsh-openviking-manager/api/commit-tuning";
async function fixture(t, restart = async () => ({ restarted: true, count: 1 })) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "ovm-commit-api-")));
  const configPath = join(root, "ovcli.conf");
  await writeFile(configPath, JSON.stringify({ api_key: "dummy-test-secret", plugin: { commitTokenThreshold: 100000, dsh: { recallLimit: 7 } } }));
  const env = { DSH_HOME: join(root, "dsh"), OPENVIKING_HOME: join(root, "home"), OPENVIKING_STATE_DIR: join(root, "state"),
    OPENVIKING_CLI_CONFIG_FILE: configPath, OPENVIKING_CONFIG_FILE: join(root, "ov.conf") };
  const routes = new Map(makeManagerRoutes({ ovcliPath: configPath, ovconfPath: join(root, "ov.conf"), env, restartMemoryPlugin: restart }).map(route => [route.path, route.handler]));
  const server = createServer((req, res) => {
    const handler = routes.get(new URL(req.url, "http://localhost").pathname);
    if (handler) return handler(req, res);
    res.writeHead(404, { "content-type": "application/json" }).end("{}");
  });
  await new Promise(done => server.listen(0, "127.0.0.1", done));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(done => server.close(done));
    assert.equal(await realpath(root), root);
    assert.ok(root.startsWith(join(await realpath(tmpdir()), "ovm-commit-api-")));
    await rm(root, { recursive: true, force: true });
  });
  const endpoint = `http://127.0.0.1:${server.address().port}`;
  const request = async (method = "GET", body, headers = {}) => {
    const response = await fetch(endpoint + path + `?cwd=${encodeURIComponent(root)}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, headers: response.headers, body: await response.json() };
  };
  return { request, configPath };
}

test("commit tuning GET is read-only and exposes effective values without credentials", async t => {
  let restarts = 0;
  const f = await fixture(t, async () => { restarts++; return { restarted: true, count: 1 }; });
  const before = await readFile(f.configPath, "utf8");
  const response = await f.request();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.body.value.kind, "ready");
  assert.equal(response.body.value.knobs.commitTokenThreshold.source, "plugin");
  assert.equal(response.body.value.knobs.commitTokenThreshold.value, 100000);
  assert.equal(response.body.value.knobs.commitTokenThreshold.fileValue, null);
  assert.equal(response.body.value.initPatch, undefined);
  assert.ok(!JSON.stringify(response.body).includes("dummy-test-secret"));
  assert.equal(await readFile(f.configPath, "utf8"), before);
  assert.equal(restarts, 0);
});

test("an explicit batch saves only DSH commit keys and reloads once, while no-op does neither", async t => {
  let restarts = 0;
  const f = await fixture(t, async () => { restarts++; return { restarted: true, count: 1 }; });
  const view = await f.request();
  const values = { commitTokenThreshold: 250000, commitIdleSeconds: 0, autoCommitOnCompact: false };
  const saved = await f.request("PUT", { revision: view.body.value.revision, values });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.value.save.changed, true);
  assert.equal(saved.body.value.restart.restarted, true);
  assert.equal(restarts, 1);
  const config = JSON.parse(await readFile(f.configPath, "utf8"));
  assert.equal(config.plugin.commitTokenThreshold, 100000);
  assert.deepEqual(config.plugin.dsh, { recallLimit: 7, ...values });
  const noOp = await f.request("PUT", { revision: saved.body.value.revision, values });
  assert.equal(noOp.body.value.save.changed, false);
  assert.equal(restarts, 1);
});

test("a stale or invalid batch changes nothing and never restarts", async t => {
  let restarts = 0;
  const f = await fixture(t, async () => { restarts++; return { restarted: true, count: 1 }; });
  const view = await f.request();
  const values = { commitTokenThreshold: 250000, commitIdleSeconds: 0, autoCommitOnCompact: false };
  await writeFile(f.configPath, JSON.stringify({ plugin: { anotherCard: true } }));
  const before = await readFile(f.configPath, "utf8");
  const stale = await f.request("PUT", { revision: view.body.value.revision, values });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, "config-revision-conflict");
  const invalid = await f.request("PUT", { revision: view.body.value.revision, values: { ...values, commitIdleSeconds: -1 } });
  assert.equal(invalid.status, 400);
  assert.equal(await readFile(f.configPath, "utf8"), before);
  assert.equal(restarts, 0);
});

test("saved settings remain saved when reload fails, and cross-origin writes are refused", async t => {
  const f = await fixture(t, async () => ({ restarted: false, count: 0, reason: "restart-failed", error: "private-secret-error" }));
  const view = await f.request();
  const values = { commitTokenThreshold: 250000, commitIdleSeconds: 0, autoCommitOnCompact: false };
  const denied = await f.request("PUT", { revision: view.body.value.revision, values }, { origin: "https://evil.example" });
  assert.equal(denied.status, 403);
  const saved = await f.request("PUT", { revision: view.body.value.revision, values });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.value.save.changed, true);
  assert.equal(saved.body.value.restart.restarted, false);
  assert.equal(saved.body.value.restartPending, true);
  assert.ok(!JSON.stringify(saved.body).includes("private-secret-error"));
});
