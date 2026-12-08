import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { makeManagerRoutes } from "../../lib/manager-api.js";

const TUNING_PATH = "/plugins/dsh-openviking-manager/api/recall-tuning";
const RESTART_PATH = "/plugins/dsh-openviking-manager/api/recall-scope/restart";

async function withRoutes(t, ovcliPath, options = {}) {
  const root = dirname(ovcliPath);
  const ovconfPath = options.ovconfPath ?? join(root, "ov.conf");
  const env = { DSH_HOME: join(root, "dsh"), OPENVIKING_HOME: join(root, "home"), OPENVIKING_STATE_DIR: join(root, "state"),
    OPENVIKING_CLI_CONFIG_FILE: ovcliPath, OPENVIKING_CONFIG_FILE: ovconfPath, ...options.env };
  const routes = new Map(
    makeManagerRoutes({ ovcliPath, ovconfPath, ...options, env }).map((route) => [route.path, route.handler]),
  );
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (!url.searchParams.has("cwd")) url.searchParams.set("cwd", root);
    req.url = url.pathname + url.search;
    const path = url.pathname;
    const handler = routes.get(path);
    if (!handler) {
      res.writeHead(404).end();
      return;
    }
    handler(req, res);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))));
  return `http://127.0.0.1:${server.address().port}`;
}

async function request(base, path, { method = "GET", body, headers = {} } = {}) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: body === undefined ? headers : { "content-type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, headers: response.headers, json: await response.json() };
}

test("the default view reports official defaults without inventing a runtime acknowledgement", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "dsh-ovm-tuning-api-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const base = await withRoutes(t, join(directory, "ovcli.conf"));

  const { status, headers, json } = await request(base, TUNING_PATH);

  assert.equal(status, 200);
  // Every manager route stays non-cacheable: the browser must not hold a key
  // value across a save.
  assert.equal(headers.get("cache-control"), "no-store");
  // The keyless file still behaves officially (0.35 / auto) while the view
  // already offers the product defaults and the patch that pins them.
  assert.deepEqual(json.value, {
    scoreThreshold: { value: 0.35, source: "default", configured: false, envOverride: "", workspaceLayer: "", envVar: "OPENVIKING_SCORE_THRESHOLD", default: 0.5, pinned: true },
    recallLimit: { value: 10, source: "default", configured: false, envOverride: "", workspaceLayer: "", envVar: "OPENVIKING_RECALL_LIMIT", default: 10, pinned: false },
    recallQueryExpansion: { value: "auto", source: "default", configured: false, envOverride: "", workspaceLayer: "", envVar: "OPENVIKING_RECALL_QUERY_EXPANSION", default: "off", pinned: true },
    recallExcludeUris: { value: [], source: "default", configured: false, envOverride: "", workspaceLayer: "", envVar: "OPENVIKING_RECALL_EXCLUDE_URIS", default: [], pinned: false },
    recallEventsDecayProtection: { value: "30d", source: "default", configured: false, envOverride: "", workspaceLayer: "", envVar: "OPENVIKING_RECALL_EVENTS_DECAY_PROTECTION", default: "30d", pinned: false },
    timeoutMs: { value: 10000, source: "default", configured: false, envOverride: "", workspaceLayer: "", envVar: "OPENVIKING_TIMEOUT_MS", default: 15000, pinned: true },
    recallContextTimeoutMs: { value: 0, source: "default", configured: false, envOverride: "", workspaceLayer: "", envVar: "OPENVIKING_RECALL_CONTEXT_TIMEOUT_MS", default: 0, pinned: false },
    restartPending: true,
    runtimeState: "unknown",
    degraded: false,
    initPatch: { scoreThreshold: 0.5, recallQueryExpansion: "off", timeoutMs: 15000 },
  });
});

test("saving the tuning keys writes them, then a restart clears the pending state", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "dsh-ovm-tuning-api-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const configPath = join(directory, "ovcli.conf");
  await writeFile(configPath, JSON.stringify({ url: "http://127.0.0.1:1", api_key: "keep-this-secret", plugin: { recallPeerScope: "actor" } }), "utf8");
  let restarts = 0;
  const base = await withRoutes(t, configPath, {
    restartMemoryPlugin: async () => { restarts += 1; return { restarted: true, count: 1 }; },
  });

  const saved = await request(base, TUNING_PATH, {
    method: "PUT",
    body: {
      scoreThreshold: 0.62,
      recallLimit: 6,
      recallQueryExpansion: "off",
      recallExcludeUris: ["viking://user/xubingzhen/skills", "viking://resources"],
      recallEventsDecayProtection: "off",
      timeoutMs: 15000,
      recallContextTimeoutMs: 2000,
    },
  });

  assert.equal(saved.status, 200);
  assert.equal(saved.json.value.scoreThreshold.value, 0.62);
  assert.equal(saved.json.value.recallLimit.value, 6);
  assert.equal(saved.json.value.recallQueryExpansion.value, "off");
  assert.deepEqual(saved.json.value.recallExcludeUris.value, ["viking://user/xubingzhen/skills", "viking://resources"]);
  // "off" disables decay protection; it is a value, not a restore.
  assert.equal(saved.json.value.recallEventsDecayProtection.value, "off");
  assert.equal(saved.json.value.recallEventsDecayProtection.configured, true);
  assert.equal(saved.json.value.timeoutMs.value, 15000);
  assert.equal(saved.json.value.recallContextTimeoutMs.value, 2000);
  assert.equal(saved.json.value.restartPending, true);

  const stored = JSON.parse(await readFile(configPath, "utf8"));
  assert.equal(stored.plugin.dsh.scoreThreshold, 0.62);
  assert.equal(stored.plugin.dsh.recallLimit, 6);
  assert.equal(stored.plugin.dsh.recallQueryExpansion, "off");
  assert.deepEqual(stored.plugin.dsh.recallExcludeUris, ["viking://user/xubingzhen/skills", "viking://resources"]);
  assert.equal(stored.plugin.dsh.recallEventsDecayProtection, "off");
  assert.equal(stored.plugin.dsh.timeoutMs, 15000);
  assert.equal(stored.plugin.dsh.recallContextTimeoutMs, 2000);
  // The isolation switch and the credentials ride along untouched.
  assert.equal(stored.plugin.recallPeerScope, "actor");
  assert.equal(stored.api_key, "keep-this-secret");

  const restarted = await request(base, RESTART_PATH, { method: "POST" });
  assert.deepEqual(restarted.json, { ok: true, value: { restarted: true, count: 1 } });
  assert.equal(restarts, 1);

  const after = await request(base, TUNING_PATH);
  assert.equal(after.json.value.restartPending, false);

  // Removing a key is still the way back to the official default, and the
  // view then offers the product defaults again for the next initialisation.
  const cleared = await request(base, TUNING_PATH, {
    method: "PUT",
    body: { scoreThreshold: null, recallLimit: null, recallQueryExpansion: null, recallExcludeUris: [], recallEventsDecayProtection: null, timeoutMs: null, recallContextTimeoutMs: null },
  });
  assert.equal(cleared.status, 200);
  assert.equal(cleared.json.value.scoreThreshold.configured, false);
  assert.equal(cleared.json.value.restartPending, true);
  assert.deepEqual(cleared.json.value.initPatch, { scoreThreshold: 0.5, recallQueryExpansion: "off", timeoutMs: 15000 });
  const emptied = JSON.parse(await readFile(configPath, "utf8"));
  assert.ok(!("scoreThreshold" in emptied.plugin));
  assert.ok(!("recallLimit" in emptied.plugin));
  assert.ok(!("recallQueryExpansion" in emptied.plugin));
  assert.ok(!("recallExcludeUris" in emptied.plugin));
  assert.ok(!("recallEventsDecayProtection" in emptied.plugin));
  assert.ok(!("timeoutMs" in emptied.plugin));
  assert.ok(!("recallContextTimeoutMs" in emptied.plugin));
  assert.ok(!("dsh" in emptied.plugin) || !("scoreThreshold" in emptied.plugin.dsh));
  assert.equal(emptied.plugin.recallPeerScope, "actor");

  // An explicit "automatic" is written rather than dropped, so the choice
  // survives a reload instead of being re-pinned to the product default.
  const automatic = await request(base, TUNING_PATH, { method: "PUT", body: { recallQueryExpansion: "auto" } });
  assert.equal(automatic.status, 200);
  assert.equal(automatic.json.value.recallQueryExpansion.value, "auto");
  assert.equal(automatic.json.value.recallQueryExpansion.configured, true);
  assert.equal(automatic.json.value.initPatch.recallQueryExpansion, undefined);
  assert.equal(JSON.parse(await readFile(configPath, "utf8")).plugin.dsh.recallQueryExpansion, "auto");
});

test("an out-of-domain value is rejected and the file stays untouched", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "dsh-ovm-tuning-api-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const configPath = join(directory, "ovcli.conf");
  await writeFile(configPath, JSON.stringify({ url: "http://127.0.0.1:1", plugin: { scoreThreshold: 0.5 } }), "utf8");
  const base = await withRoutes(t, configPath);

  const { status, json } = await request(base, TUNING_PATH, { method: "PUT", body: { scoreThreshold: 1.5 } });

  assert.equal(status, 400);
  assert.equal(json.ok, false);
  assert.match(json.error, /between 0 and 1/);
  assert.equal(JSON.parse(await readFile(configPath, "utf8")).plugin.scoreThreshold, 0.5);

  const badUri = await request(base, TUNING_PATH, { method: "PUT", body: { recallExcludeUris: ["https://example.com"] } });
  assert.equal(badUri.status, 400);
  const badExpansion = await request(base, TUNING_PATH, { method: "PUT", body: { recallQueryExpansion: "sometimes" } });
  assert.equal(badExpansion.status, 400);
  assert.equal(JSON.parse(await readFile(configPath, "utf8")).plugin.recallQueryExpansion, undefined);

  const badDecay = await request(base, TUNING_PATH, { method: "PUT", body: { recallEventsDecayProtection: "forever" } });
  assert.equal(badDecay.status, 400);
  assert.match(badDecay.json.error, /"off", a duration/);
  assert.equal(JSON.parse(await readFile(configPath, "utf8")).plugin.dsh?.recallEventsDecayProtection, undefined);

  const badTimeout = await request(base, TUNING_PATH, { method: "PUT", body: { timeoutMs: 500 } });
  assert.equal(badTimeout.status, 400);
  assert.match(badTimeout.json.error, /between 1000 and 300000/);
  const badContextTimeout = await request(base, TUNING_PATH, { method: "PUT", body: { recallContextTimeoutMs: 700000 } });
  assert.equal(badContextTimeout.status, 400);
  assert.equal(JSON.parse(await readFile(configPath, "utf8")).plugin.timeoutMs, undefined);
});

test("a partial save only touches the key it names", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "dsh-ovm-tuning-api-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const configPath = join(directory, "ovcli.conf");
  await writeFile(configPath, JSON.stringify({ plugin: { scoreThreshold: 0.6, recallPeerScope: "actor" } }), "utf8");
  const base = await withRoutes(t, configPath);

  const { status } = await request(base, TUNING_PATH, { method: "PUT", body: { recallLimit: 4 } });

  assert.equal(status, 200);
  const stored = JSON.parse(await readFile(configPath, "utf8"));
  assert.equal(stored.plugin.dsh.recallLimit, 4);
  // A shared value keeps applying to DSH until the DSH section overrides it.
  assert.equal(stored.plugin.scoreThreshold, 0.6);
  assert.equal(stored.plugin.recallPeerScope, "actor");
});

test("an env-configured knob is reported as env and stays read-only in effect", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "dsh-ovm-tuning-api-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const base = await withRoutes(t, join(directory, "ovcli.conf"), {
    env: { OPENVIKING_SCORE_THRESHOLD: "0.9" },
  });

  const { json } = await request(base, TUNING_PATH);

  assert.equal(json.value.scoreThreshold.source, "env");
  assert.equal(json.value.scoreThreshold.envOverride, "0.9");
  assert.equal(json.value.recallLimit.source, "default");
  // The live environment is a plan, not evidence of the plugin's cached value.
  assert.equal(json.value.restartPending, true);
  assert.equal(json.value.runtimeState, "unknown");
});

test("cross-origin requests are refused and other methods get 405", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "dsh-ovm-tuning-api-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const base = await withRoutes(t, join(directory, "ovcli.conf"));

  const crossOrigin = await request(base, TUNING_PATH, {
    method: "PUT",
    body: { scoreThreshold: 0.6 },
    headers: { origin: "http://evil.example" },
  });
  assert.equal(crossOrigin.status, 403);

  const wrongMethod = await request(base, TUNING_PATH, { method: "DELETE" });
  assert.equal(wrongMethod.status, 405);
});
