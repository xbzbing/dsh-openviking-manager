import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { makeManagerRoutes } from "../../lib/manager-api.js";
import { resolveUiPreferencesPath } from "../../lib/ui-preferences.js";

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
  assert.deepEqual(await response.json(), { ok: true, value: { showInputToggle: false, mcpTools: "no-remember", subagentMode: "read-only", automationMode: "read-only" } });
});

test("saving the pill preference writes the plugin's own file and leaves ovcli.conf alone", async (t) => {
  const { base, ovcliPath, preferencesPath } = await withRoutes(t);
  await writeFile(ovcliPath, JSON.stringify({ url: "http://127.0.0.1:1933" }), "utf8");
  const before = await readFile(ovcliPath, "utf8");

  const saved = await put(base, { showInputToggle: true });
  assert.equal(saved.status, 200);
  assert.equal(saved.cache, "no-store");
  assert.deepEqual(saved.json, { ok: true, value: { showInputToggle: true, mcpTools: "no-remember", subagentMode: "read-only", automationMode: "read-only" } });
  assert.deepEqual(JSON.parse(await readFile(preferencesPath, "utf8")), { showInputToggle: true });
  assert.equal(await readFile(ovcliPath, "utf8"), before);

  const read = await (await fetch(`${base}${PREFERENCES_PATH}`)).json();
  assert.equal(read.value.showInputToggle, true);
});

test("a partial patch can allow explicit MCP remember again", async (t) => {
  const { base, preferencesPath } = await withRoutes(t);
  const saved = await put(base, { mcpTools: "all" });
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.json, { ok: true, value: { showInputToggle: false, mcpTools: "all", subagentMode: "read-only", automationMode: "read-only" } });
  assert.deepEqual(JSON.parse(await readFile(preferencesPath, "utf8")), { mcpTools: "all" });

  const read = await (await fetch(`${base}${PREFERENCES_PATH}`)).json();
  assert.equal(read.value.mcpTools, "all");
  assert.equal(read.value.showInputToggle, false);
});

test("notifies the host after a save so the tool guard follows at once", async (t) => {
  const saved = [];
  const { base } = await withRoutes(t, { onPreferencesSaved: (preferences) => saved.push(preferences) });
  await put(base, { mcpTools: "all" });
  assert.deepEqual(saved, [{ showInputToggle: false, mcpTools: "all", subagentMode: "read-only", automationMode: "read-only" }]);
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
  } });
  assert.deepEqual(JSON.parse(await readFile(preferencesPath, "utf8")), { subagentMode: "off", automationMode: "full" });

  const read = await (await fetch(`${base}${PREFERENCES_PATH}`)).json();
  assert.equal(read.value.subagentMode, "off");
  assert.equal(read.value.automationMode, "full");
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

test("an unreadable preference file falls back to the safe defaults", async (t) => {
  const { base, preferencesPath } = await withRoutes(t);
  await put(base, { showInputToggle: true });
  await writeFile(preferencesPath, "{not json", "utf8");
  const read = await (await fetch(`${base}${PREFERENCES_PATH}`)).json();
  assert.deepEqual(read, { ok: true, value: { showInputToggle: false, mcpTools: "no-remember", subagentMode: "read-only", automationMode: "read-only" } });
});

test("the default file lives under the DSH home", () => {
  assert.equal(
    resolveUiPreferencesPath({ DSH_HOME: "/tmp/dsh-home" }),
    "/tmp/dsh-home/plugin-data/dsh-openviking-manager/preferences.json",
  );
});
