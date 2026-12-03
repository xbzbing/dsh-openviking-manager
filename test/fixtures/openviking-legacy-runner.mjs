import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { join } from "node:path";
import { mkdir, writeFile } from "node:fs/promises";

const home = process.env.TEST_HOME;
assert.equal(process.env.HOME, home);
const cli = join(home, "ovcli.conf");
const ovconf = join(home, "ov.conf");
await writeFile(cli, JSON.stringify({ url: "http://127.0.0.1:1", account: "fixture", user: "fixture" }));
await writeFile(ovconf, "{}");
process.env.OPENVIKING_CLI_CONFIG_FILE = cli;
process.env.OPENVIKING_CONFIG_FILE = ovconf;
await mkdir(process.env.DSH_HOME, { recursive: true });

let forbiddenRequests = 0;
globalThis.fetch = async () => {
  forbiddenRequests += 1;
  throw new Error("legacy fixture forbids non-mock HTTP");
};

// Import only after HOME/config isolation; no request can reach a real service.
const { resolveOpenVikingAdapter, installOpenVikingSessionGate } = await import("../../lib/openviking-gate.js");
const entry = pathToFileURL(join(process.env.LEGACY_FIXTURE, "index.mjs")).href;
const adapter = await resolveOpenVikingAdapter(entry);
assert.equal(adapter.kind, "legacy");
const { resolveConfig } = await import(new URL("config.mjs", entry));
const { injectStartupProfile } = await import(new URL("lifecycle.mjs", entry));
const cfg = resolveConfig({ skillCatalog: false }, process.env, home);
const calls = [];
const client = {
  healthResult: async () => { calls.push("health"); return { ok: true, result: {} }; },
  ensureSessionResult: async () => { calls.push("ensure"); return { ok: true, result: {} }; },
  fetchJSON: async (path) => {
    calls.push(path);
    if (path === "/api/v1/system/status") return { ok: true, result: { user: "fixture" } };
    if (path.startsWith("/api/v1/content/read")) return { ok: true, result: "Fixture user profile" };
    return { ok: true, result: [] };
  },
};
const registry = { get: (plugin) => plugin === adapter.plugin ? { name: "openviking-memory" } : undefined };
const gate = installOpenVikingSessionGate(registry, (id) => id !== "off", undefined, adapter);
assert.deepEqual(gate.status(), { available: true, kind: "legacy" });
const runtime = new adapter.prototype.constructor(client, cfg, {});
const agent = (id) => ({ id, session: { id, header: { cwd: home }, deriveMessages: () => [] }, status: "idle", inject() {} });
try {
  assert.equal(await injectStartupProfile(agent("off"), runtime), false);
  assert.equal(await runtime.recallMessage(agent("off"), []), null);
  runtime.capture({ id: "off" }, { type: "user/message" });
  await runtime.dispose({ id: "off" });
  assert.deepEqual(calls, [], "even initialize before profileMessage must be gated");
  assert.equal(runtime.states.size, 0);
  const on = agent("on");
  assert.equal(await injectStartupProfile(on, runtime), true);
  assert.ok(calls.includes("health"));
  assert.ok(calls.includes("ensure"));
  assert.equal(runtime.states.get("on").ready, true);
} finally { gate.dispose(); }
assert.equal(forbiddenRequests, 0, "even swallowed requests must fail this fixture");
console.log("legacy startup and runtime: PASS");
