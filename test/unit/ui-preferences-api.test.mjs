import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import fsp from "node:fs/promises";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { makeManagerRoutes } from "../../lib/manager-api.js";
import { parseUiPreferencesPatch, resolveUiPreferencesPath } from "../../lib/ui-preferences.js";

const PREFERENCES_PATH = "/plugins/dsh-openviking-manager/api/ui-preferences";

async function withRoutes(t, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), "dsh-ovm-ui-preferences-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const ovcliPath = join(directory, "ovcli.conf");
  const ovconfPath = options.ovconfPath ?? join(directory, "ov.conf");
  const preferencesPath = join(directory, "plugin-data", "preferences.json");
  const env = { DSH_HOME: join(directory, "dsh"), OPENVIKING_HOME: join(directory, "home"), OPENVIKING_STATE_DIR: join(directory, "state"),
    OPENVIKING_CLI_CONFIG_FILE: ovcliPath, OPENVIKING_CONFIG_FILE: ovconfPath, ...options.env };
  const routes = new Map(makeManagerRoutes({ ovcliPath, ovconfPath, preferencesPath, ...options, env }).map((route) => [route.path, route.handler]));
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (!url.searchParams.has("cwd")) url.searchParams.set("cwd", directory);
    req.url = url.pathname + url.search;
    const handler = routes.get(url.pathname);
    if (!handler) return void res.writeHead(404).end();
    handler(req, res);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))));
  return { base: `http://127.0.0.1:${server.address().port}`, ovcliPath, preferencesPath };
}

async function put(base, body, headers = {}) {
  const response = await fetch(`${base}${PREFERENCES_PATH}`, {
    method: "PUT",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  return { status: response.status, json: await response.json(), cache: response.headers.get("cache-control") };
}

test("defaults hide the composer pill and block MCP remember", async (t) => {
  const { base } = await withRoutes(t);
  const response = await fetch(`${base}${PREFERENCES_PATH}`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), { ok: true, value: {
    showInputToggle: false, mcpTools: "no-remember", subagentMode: "full", automationMode: "full", modes: ["full", "off"],
    effective: { subagentMode: "full", automationMode: "full" },
  } });
});

test("saving the pill preference writes the plugin's own file and leaves ovcli.conf alone", async (t) => {
  const { base, ovcliPath, preferencesPath } = await withRoutes(t);
  await writeFile(ovcliPath, JSON.stringify({ url: "http://127.0.0.1:1933" }), "utf8");
  const before = await readFile(ovcliPath, "utf8");

  const saved = await put(base, { showInputToggle: true });
  assert.equal(saved.status, 200);
  assert.equal(saved.cache, "no-store");
  assert.deepEqual(saved.json, { ok: true, value: {
    showInputToggle: true, mcpTools: "no-remember", subagentMode: "full", automationMode: "full", modes: ["full", "off"],
    effective: { subagentMode: "full", automationMode: "full" },
  } });
  assert.deepEqual(JSON.parse(await readFile(preferencesPath, "utf8")), { showInputToggle: true });
  assert.equal(await readFile(ovcliPath, "utf8"), before);

  const read = await (await fetch(`${base}${PREFERENCES_PATH}`)).json();
  assert.equal(read.value.showInputToggle, true);
});

test("a partial patch can allow explicit MCP remember again", async (t) => {
  const { base, preferencesPath } = await withRoutes(t);
  const saved = await put(base, { mcpTools: "all" });
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.json, { ok: true, value: {
    showInputToggle: false, mcpTools: "all", subagentMode: "full", automationMode: "full", modes: ["full", "off"],
    effective: { subagentMode: "full", automationMode: "full" },
  } });
  assert.deepEqual(JSON.parse(await readFile(preferencesPath, "utf8")), { mcpTools: "all" });

  const read = await (await fetch(`${base}${PREFERENCES_PATH}`)).json();
  assert.equal(read.value.mcpTools, "all");
  assert.equal(read.value.showInputToggle, false);
});

test("notifies the host after a save so the tool guard follows at once", async (t) => {
  const saved = [];
  const { base } = await withRoutes(t, { onPreferencesSaved: (preferences) => saved.push(preferences) });
  await put(base, { mcpTools: "all" });
  assert.deepEqual(saved, [{ showInputToggle: false, mcpTools: "all", subagentMode: "full", automationMode: "full" }]);
});

test("a save keeps keys the file already carries", async (t) => {
  const { base, preferencesPath } = await withRoutes(t);
  await put(base, { showInputToggle: true });
  const stored = JSON.parse(await readFile(preferencesPath, "utf8"));
  await writeFile(preferencesPath, JSON.stringify({ ...stored, futureKey: 1 }), "utf8");

  await put(base, { showInputToggle: false });
  assert.deepEqual(JSON.parse(await readFile(preferencesPath, "utf8")), { showInputToggle: false, futureKey: 1 });
});

test("invalid preference bodies are rejected without touching the file", async (t) => {
  const { base, preferencesPath } = await withRoutes(t);
  for (const body of [{ showInputToggle: "yes" }, { disableMcpRemember: "yes" }, { mcpTools: "auto" }, { mcpTools: "all", disableMcpRemember: false }, { subagentMode: "auto" }, { automationMode: true }, {}, { showInputToggle: true, other: 1 }, [true]]) {
    const { status, json } = await put(base, body);
    assert.equal(status, 400, JSON.stringify(body));
    assert.equal(json.ok, false);
  }
  await assert.rejects(readFile(preferencesPath, "utf8"), { code: "ENOENT" });
});

test("the restricted-session defaults are saved and validated like the other preferences", async (t) => {
  const { base, preferencesPath } = await withRoutes(t);
  const saved = await put(base, { subagentMode: "off", automationMode: "full" });
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.json, { ok: true, value: {
    showInputToggle: false, mcpTools: "no-remember", subagentMode: "off", automationMode: "full",
    modes: ["full", "off"], effective: { subagentMode: "off", automationMode: "full" },
  } });
  assert.deepEqual(JSON.parse(await readFile(preferencesPath, "utf8")), { subagentMode: "off", automationMode: "full" });

  const read = await (await fetch(`${base}${PREFERENCES_PATH}`)).json();
  assert.equal(read.value.subagentMode, "off");
  assert.equal(read.value.automationMode, "full");
});

test("read-only restricted defaults require the official policy service", async (t) => {
  const { base, preferencesPath } = await withRoutes(t, {
    sessionGateStatus: () => ({ available: true, kind: "flow" }),
  });
  const read = await (await fetch(`${base}${PREFERENCES_PATH}`)).json();
  assert.deepEqual(read.value.modes, ["full", "off"]);
  const rejected = await put(base, { subagentMode: "read-only" });
  assert.equal(rejected.status, 409);
  assert.equal(rejected.json.code, "session-mode-unsupported");
  await assert.rejects(readFile(preferencesPath, "utf8"), { code: "ENOENT" });
});

test("the policy service exposes and saves read-only restricted defaults", async (t) => {
  const { base, preferencesPath } = await withRoutes(t, {
    sessionGateStatus: () => ({ available: true, kind: "policy" }),
  });
  const read = await (await fetch(`${base}${PREFERENCES_PATH}`)).json();
  assert.deepEqual(read.value.modes, ["full", "read-only", "off"]);
  const saved = await put(base, { subagentMode: "read-only", automationMode: "off" });
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.json.value, {
    showInputToggle: false, mcpTools: "no-remember", subagentMode: "read-only", automationMode: "off",
    modes: ["full", "read-only", "off"], effective: { subagentMode: "read-only", automationMode: "off" },
  });
  assert.deepEqual(JSON.parse(await readFile(preferencesPath, "utf8")), {
    subagentMode: "read-only", automationMode: "off",
  });
});

test("a stored read-only default stays distinct from an explicit off on a runtime without the service", async (t) => {
  const { base, preferencesPath } = await withRoutes(t, {
    sessionGateStatus: () => ({ available: true, kind: "flow" }),
  });
  await mkdir(dirname(preferencesPath), { recursive: true });
  const stored = { subagentMode: "read-only", automationMode: "read-only", futureRoot: { keep: 1 } };
  await writeFile(preferencesPath, JSON.stringify(stored), "utf8");
  const read = await (await fetch(`${base}${PREFERENCES_PATH}`)).json();
  assert.deepEqual(read.value, {
    showInputToggle: false, mcpTools: "no-remember", subagentMode: "read-only", automationMode: "read-only",
    modes: ["full", "off"], effective: { subagentMode: "off", automationMode: "off" },
  });
  assert.deepEqual(JSON.parse(await readFile(preferencesPath, "utf8")), stored, "the file is not rewritten");
});

test("saving one restricted field preserves the other hidden read-only default", async (t) => {
  const { base, preferencesPath } = await withRoutes(t, {
    sessionGateStatus: () => ({ available: true, kind: "flow" }),
  });
  await mkdir(dirname(preferencesPath), { recursive: true });
  await writeFile(preferencesPath, JSON.stringify({ subagentMode: "read-only", automationMode: "full" }), "utf8");
  const saved = await put(base, { automationMode: "off" });
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.json.value, {
    showInputToggle: false, mcpTools: "no-remember", subagentMode: "read-only", automationMode: "off",
    modes: ["full", "off"], effective: { subagentMode: "off", automationMode: "off" },
  });
  assert.deepEqual(JSON.parse(await readFile(preferencesPath, "utf8")), {
    subagentMode: "read-only", automationMode: "off",
  });
});

test("an explicit off replaces the hidden saved read-only value", async (t) => {
  const { base, preferencesPath } = await withRoutes(t, {
    sessionGateStatus: () => ({ available: true, kind: "flow" }),
  });
  await mkdir(dirname(preferencesPath), { recursive: true });
  const stored = { subagentMode: "read-only", automationMode: "read-only" };
  await writeFile(preferencesPath, JSON.stringify(stored), "utf8");
  const saved = await put(base, { subagentMode: "off" });
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.json.value, {
    showInputToggle: false, mcpTools: "no-remember", subagentMode: "off", automationMode: "read-only",
    modes: ["full", "off"], effective: { subagentMode: "off", automationMode: "off" },
  });
  assert.deepEqual(JSON.parse(await readFile(preferencesPath, "utf8")), {
    subagentMode: "off", automationMode: "read-only",
  });
});

test("a capability refusal returns the authoritative two-mode state without overwriting preferences", async (t) => {
  const { base, preferencesPath } = await withRoutes(t, {
    sessionGateStatus: () => ({ available: true, kind: "flow" }),
  });
  await mkdir(dirname(preferencesPath), { recursive: true });
  const stored = { subagentMode: "read-only", automationMode: "read-only" };
  await writeFile(preferencesPath, JSON.stringify(stored), "utf8");
  const refused = await put(base, { subagentMode: "read-only" });
  assert.equal(refused.status, 409);
  assert.deepEqual(refused.json, {
    ok: false, code: "session-mode-unsupported",
    error: "Read-only restricted defaults require the official OpenViking 1.0.8+ policy service",
    value: {
      showInputToggle: false, mcpTools: "no-remember", subagentMode: "read-only", automationMode: "read-only",
      modes: ["full", "off"], effective: { subagentMode: "off", automationMode: "off" },
    },
  });
  assert.equal(await readFile(preferencesPath, "utf8"), JSON.stringify(stored));
});

test("the boolean this replaced migrates to the level and is retired on the next save", async (t) => {
  const { base, preferencesPath } = await withRoutes(t);
  await mkdir(dirname(preferencesPath), { recursive: true });
  await writeFile(preferencesPath, JSON.stringify({ disableMcpRemember: false }), "utf8");
  const read = await (await fetch(`${base}${PREFERENCES_PATH}`)).json();
  assert.equal(read.value.mcpTools, "all");

  const saved = await put(base, { mcpTools: "no-remember" });
  assert.equal(saved.status, 200);
  assert.deepEqual(JSON.parse(await readFile(preferencesPath, "utf8")), { mcpTools: "no-remember" });
});

test("cross-origin writes are refused", async (t) => {
  const { base } = await withRoutes(t);
  const { status } = await put(base, { showInputToggle: true }, { origin: "http://evil.example" });
  assert.equal(status, 403);
});

test("a damaged preference file is reported instead of read as defaults", async (t) => {
  const { base, preferencesPath } = await withRoutes(t);
  await mkdir(dirname(preferencesPath), { recursive: true });
  const damaged = '{"showInputToggle":true,"sessionModes":{"main":"off"}';
  await writeFile(preferencesPath, damaged, "utf8");

  const read = await fetch(`${base}${PREFERENCES_PATH}`);
  assert.equal(read.status, 500);
  assert.equal(read.headers.get("cache-control"), "no-store");
  const readJson = await read.json();
  assert.equal(readJson.ok, false);
  assert.match(readJson.error, /unreadable/i);

  const saved = await put(base, { showInputToggle: false });
  assert.equal(saved.status, 500);
  assert.equal(saved.json.ok, false);
  assert.match(saved.json.error, /unreadable/i);

  // The damaged bytes, including the stored off choice, are untouched.
  assert.equal(await readFile(preferencesPath, "utf8"), damaged);
  assert.deepEqual(await readdir(dirname(preferencesPath)), ["preferences.json"]);
});

test("non-object preference roots are unreadable too", async (t) => {
  const { base, preferencesPath } = await withRoutes(t);
  await mkdir(dirname(preferencesPath), { recursive: true });
  for (const text of ["[]", "null", '"secret-value"']) {
    await writeFile(preferencesPath, text, "utf8");
    const read = await fetch(`${base}${PREFERENCES_PATH}`);
    assert.equal(read.status, 500, text);
    const json = await read.json();
    assert.equal(json.ok, false);
    assert.match(json.error, /preferences/i);
    assert.ok(!json.error.includes("secret-value"));
    const saved = await put(base, { showInputToggle: true });
    assert.equal(saved.status, 500, text);
    assert.equal(await readFile(preferencesPath, "utf8"), text);
  }
});

test("a save keeps stored session modes and unknown root keys", async (t) => {
  const { base, preferencesPath } = await withRoutes(t);
  await mkdir(dirname(preferencesPath), { recursive: true });
  const stored = {
    showInputToggle: true,
    sessionModes: { "session-a": "off", "session-b": "read-only" },
    futureRoot: { keep: 1 },
    disableMcpRemember: false,
  };
  await writeFile(preferencesPath, JSON.stringify(stored), "utf8");

  const saved = await put(base, { showInputToggle: false });
  assert.equal(saved.status, 200);
  assert.deepEqual(JSON.parse(await readFile(preferencesPath, "utf8")), {
    showInputToggle: false,
    // A full-file save preserves the stored read-only session level.
    sessionModes: { "session-a": "off", "session-b": "read-only" },
    futureRoot: stored.futureRoot,
    // Not touched by this patch: only writing mcpTools retires the boolean.
    disableMcpRemember: false,
  });
});

test("the retired boolean is an unknown preference on write but still migrates on read", async (t) => {
  const { base, preferencesPath } = await withRoutes(t);
  for (const body of [{ disableMcpRemember: true }, { disableMcpRemember: false }, { mcpTools: "all", disableMcpRemember: false }]) {
    const { status, json } = await put(base, body);
    assert.equal(status, 400, JSON.stringify(body));
    assert.match(json.error, /unknown preference: disableMcpRemember/);
  }
  await assert.rejects(readFile(preferencesPath, "utf8"), { code: "ENOENT" });
  assert.throws(() => parseUiPreferencesPatch({ disableMcpRemember: true }), /unknown preference: disableMcpRemember/);

  await mkdir(dirname(preferencesPath), { recursive: true });
  await writeFile(preferencesPath, JSON.stringify({ disableMcpRemember: true }), "utf8");
  const read = await (await fetch(`${base}${PREFERENCES_PATH}`)).json();
  assert.equal(read.value.mcpTools, "no-remember");
});

test("the preferences file and its directory are private", { skip: process.platform === "win32" }, async (t) => {
  const { base, preferencesPath } = await withRoutes(t);
  const saved = await put(base, { showInputToggle: true });
  assert.equal(saved.status, 200);
  assert.equal((await stat(preferencesPath)).mode & 0o777, 0o600);
  assert.equal((await stat(dirname(preferencesPath))).mode & 0o777, 0o700);

  // A loosened file is replaced, not rewritten in place.
  await chmod(preferencesPath, 0o644);
  const before = await stat(preferencesPath);
  await put(base, { showInputToggle: false });
  const after = await stat(preferencesPath);
  assert.equal(after.mode & 0o777, 0o600);
  assert.notEqual(after.ino, before.ino);
});

test("the default file lives under the DSH home", () => {
  assert.equal(
    resolveUiPreferencesPath({ DSH_HOME: "/tmp/dsh-home" }),
    "/tmp/dsh-home/plugin-data/dsh-openviking-manager/preferences.json",
  );
});


/** Hold filesystem opens for one preferences file. This lets a route test
 * change provider capability while its read or write is actually pending,
 * rather than relying on timing or polling. */
async function holdNextOpen(t, path, started, release) {
  const original = fsp.open;
  let held = false;
  fsp.open = async function (...args) {
    if (!held && String(args[0]) === path) {
      held = true;
      started.resolve();
      await release.promise;
    }
    return original.apply(this, args);
  };
  syncBuiltinESMExports();
  t.after(() => { fsp.open = original; syncBuiltinESMExports(); });
}

function latch() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

test("the ui-preferences GET samples capability after the file read completes", async (t) => {
  let capable = true;
  const { base, preferencesPath } = await withRoutes(t, {
    sessionGateStatus: () => capable ? { available: true, kind: "policy" } : { available: true, kind: "flow" },
  });
  await mkdir(dirname(preferencesPath), { recursive: true });
  await writeFile(preferencesPath, JSON.stringify({ subagentMode: "read-only" }), "utf8");
  const started = latch(), release = latch();
  await holdNextOpen(t, preferencesPath, started, release);
  const pending = fetch(`${base}${PREFERENCES_PATH}`);
  await started.promise;
  capable = false;
  release.resolve();
  const response = await pending;
  assert.equal(response.status, 200);
  const json = await response.json();
  assert.deepEqual(json.value.modes, ["full", "off"]);
  assert.deepEqual(json.value.effective, { subagentMode: "off", automationMode: "full" });
  assert.equal(json.value.subagentMode, "read-only", "the persisted mode is still exposed separately");
});

test("a successful ui-preferences PUT samples capability after its save and callback", async (t) => {
  let capable = true;
  let callback = false;
  const { base, preferencesPath } = await withRoutes(t, {
    sessionGateStatus: () => capable ? { available: true, kind: "policy" } : { available: true, kind: "flow" },
    onPreferencesSaved: () => { callback = true; capable = false; },
  });
  await mkdir(dirname(preferencesPath), { recursive: true });
  await writeFile(preferencesPath, JSON.stringify({ subagentMode: "full" }), "utf8");
  const started = latch(), release = latch();
  await holdNextOpen(t, preferencesPath, started, release);
  const pending = put(base, { subagentMode: "read-only" });
  await started.promise;
  // The preflight capability check ran while the file write was not yet open.
  assert.equal(callback, false);
  assert.equal(capable, true);
  release.resolve();
  const response = await pending;
  assert.equal(response.status, 200);
  assert.equal(callback, true, "the post-save capability hook must have run");
  assert.deepEqual(response.json.value.modes, ["full", "off"]);
  assert.deepEqual(response.json.value.effective, { subagentMode: "off", automationMode: "full" });
  assert.equal(response.json.value.subagentMode, "read-only", "the save response does not hide the durable choice");
});
