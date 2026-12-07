import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { pathToFileURL } from "node:url";

const home = process.env.TEST_HOME;
const scenario = process.env.TEST_SCENARIO;
const lateChild = scenario === "late-child-with-parent-off";
const legacyConfig = scenario === "legacy-config";
assert.equal(homedir(), home);
const requests = [];
let forbiddenRequests = 0;
const server = createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  for await (const _ of req) { /* Consume official request bodies. */ }
  requests.push({ path: url.pathname, method: req.method });
  let result;
  if (url.pathname === "/health") result = {};
  else if (url.pathname === "/api/v1/system/status") result = { user: "fixture" };
  else if (url.pathname === "/api/v1/fs/ls") result = [];
  else if (url.pathname === "/api/v1/content/read") result = "LEGACY_PROFILE_SENTINEL";
  else if (url.pathname === "/api/v1/search/search") result = { rendered: "LEGACY_RECALL_SENTINEL", entries: [], stats: {} };
  else if (url.pathname === "/api/v1/sessions" || /^\/api\/v1\/sessions\/[^/]+(?:\/(?:messages|commit))?$/.test(url.pathname)) result = { pending_tokens: 999999, message_id: "dummy", status: "committed" };
  else { res.writeHead(500).end("{}"); return; }
  res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ status: "success", result }));
});
await new Promise(done => server.listen(0, "127.0.0.1", done));
const endpoint = `http://127.0.0.1:${server.address().port}`;
const fetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
  if (url.origin !== endpoint) { forbiddenRequests++; throw new Error("legacy admission fixture forbids non-mock HTTP"); }
  return fetch(input, { ...init, redirect: "error" });
};
await mkdir(process.env.OPENVIKING_HOME, { recursive: true });
await writeFile(process.env.OPENVIKING_CLI_CONFIG_FILE, JSON.stringify({ url: endpoint, user: "fixture", account: "fixture", api_key: "dummy",
  ...(legacyConfig ? { plugin: { dsh: { scoreThreshold: 0.62, recallPeerScope: "actor", peerId: "file-peer" } } } : {}) }));
await writeFile(process.env.OPENVIKING_CONFIG_FILE, legacyConfig ? '{"dsh":{"recallLimit":17}}' : "{}");
const preferences = join(process.env.DSH_HOME, "plugin-data", "dsh-openviking-manager", "preferences.json");
await mkdir(dirname(preferences), { recursive: true });
const modes = scenario === "persisted-off" || legacyConfig ? { subject: "off" }
  : scenario === "read-only" ? { subject: "read-only" }
  : scenario === "parent-off" || lateChild ? { parent: "off" } : {};
await writeFile(preferences, scenario === "bad-preferences" ? "{broken" : JSON.stringify({ sessionModes: modes }));

// Both real apply functions bind the same SHA-verified official module through
// ordinary package resolution in the temporary manager tree.
const entry = pathToFileURL(join(process.env.LEGACY_FIXTURE, "index.mjs")).href;
const official = await import(entry);
const managerBase = pathToFileURL(join(process.env.MANAGER_FIXTURE, "lib", "index.js"));
const manager = await import(managerBase.href);
const { resolvedOpenVikingAdapter } = await import(new URL("openviking-gate.js", managerBase));
assert.equal(resolvedOpenVikingAdapter.kind, "legacy");
assert.equal(resolvedOpenVikingAdapter.plugin, official, "production adapter is bound to actual legacy.apply");
const handlers = new Map();
const officialCleanup = [], managerCleanup = [], agentCleanup = [], routes = [], guards = [];
let cleaning = officialCleanup;
let runtime;
const input = { endpoint, apiKey: "dummy", mcpEnabled: false, autoCapture: true, autoRecall: true, skipSubagentSessions: false, workspacePeer: false, peerSource: "none", skillCatalog: false, recallCompress: "off", recallQueryExpansion: "off", timeoutMs: 3000,
  ...(legacyConfig ? { peerId: "host-peer" } : {}) };
const fiber = { name: "openviking-memory", fibers: new Set([{ state: 2, config: input }]) };
let liveFiber = fiber;
let registeredPlugin = official;
const ctx = {
  logger: { warn() {}, debug() {} },
  registry: { get: key => key === registeredPlugin ? liveFiber : undefined, forEach: visit => { if (liveFiber) visit(liveFiber, registeredPlugin); } },
  provide: (name, value) => { if (name === "openvikingMemory") runtime = value; },
  effect: setup => { const dispose = setup(); if (typeof dispose === "function") cleaning.push(dispose); },
  webServer: { register: route => { routes.push(route); return () => {}; }, getOrigin: () => endpoint },
  tools: { guard: fn => { guards.push(fn); return () => {}; } },
  sessions: {},
  on: (event, fn, options) => {
    const list = handlers.get(event) ?? [];
    if (options?.prepend) list.unshift(fn); else list.push(fn);
    handlers.set(event, list);
    return () => { const at = list.indexOf(fn); if (at >= 0) list.splice(at, 1); };
  },
};
official.apply(ctx, input);
cleaning = managerCleanup;
manager.apply(ctx);
const emit = async (event, ...args) => { for (const fn of handlers.get(event) ?? []) await fn(...args); };
const session = { id: "subject", header: { cwd: home, ...(scenario === "parent-off" || lateChild ? { origin: "subagent", parentSession: "parent" } : {}) }, ownEvents: () => [], deriveMessages: () => [] };
const injections = [];
const agent = { id: session.id, session, status: "idle", inject: value => injections.push(value), ctx: { effect: setup => { const dispose = setup(); if (typeof dispose === "function") agentCleanup.push(dispose); } } };
const message = text => ({ id: text, role: "user", source: { kind: "user" }, content: [{ type: "text", text }] });
const preStep = async (inside = async () => {}, turn = 1) => {
  const messages = [message("legacy regression query")];
  const payload = { agent, messages, turn, step: 1, signal: new AbortController().signal };
  const list = handlers.get("agent/pre-step") ?? [];
  const next = i => i === list.length ? inside().then(() => ({ kind: "enter", messages, startsRequestSeries: true })) : list[i](payload, () => next(i + 1));
  return next(0);
};
const route = routes.find(route => route.path.endsWith("/session-toggle"));
const toggle = async mode => {
  const body = mode ? JSON.stringify({ sessionId: session.id, mode }) : "";
  const req = Readable.from(body ? [Buffer.from(body)] : []);
  Object.assign(req, { method: mode ? "PUT" : "GET", url: `${route.path}?sessionId=${session.id}`, headers: { host: "127.0.0.1", "content-type": "application/json" } });
  let text = "", status;
  const res = { setHeader() {}, writeHead: code => { status = code; }, end: value => { text += value; } };
  await route.handler(req, res);
  return { status, ...JSON.parse(text) };
};
const capture = async () => {
  await emit("session/event", session, { type: "user/message", data: { message: message("capturable message") } });
  // Inspect the real runtime queue even when the public flush wrapper is gated.
  await runtime.states.get(session.id)?.writes;
};
const writes = () => requests.filter(r => r.method === "POST").length;
const getConfig = async suffix => {
  const target = routes.find(candidate => candidate.path.endsWith(suffix));
  assert.ok(target, suffix);
  const req = Readable.from([]);
  Object.assign(req, { method: "GET", url: `${target.path}?cwd=${encodeURIComponent(home)}`, headers: { host: "127.0.0.1" } });
  let text = "", status;
  const res = { setHeader() {}, writeHead: code => { status = code; }, end: value => { text += value; } };
  await target.handler(req, res);
  return { status, ...JSON.parse(text) };
};
try {
  // Restored sessions do not necessarily emit session/created again. No live
  // agent registry is supplied, so agent/created must hydrate before legacy
  // startup, even with official.apply mounted ahead of manager.apply.
  if (!lateChild) await emit("session/created", session);
  const initial = await toggle();
  assert.equal(initial.status, 200);
  if (scenario === "persisted-off" || scenario === "parent-off" || legacyConfig) {
    assert.equal(initial.value.mode, "off");
    assert.equal(initial.value.available, true);
    assert.equal(initial.value.canRead, false);
    assert.equal(initial.value.canWrite, false);
  } else if (scenario === "read-only" || scenario === "bad-preferences") {
    assert.equal(initial.value.mode, "read-only");
    assert.equal(initial.value.available, false);
    assert.equal(initial.value.reason, "read-only-unavailable");
    assert.equal((await toggle("read-only")).status, 409);
  }
  if (legacyConfig) {
    const scope = await getConfig("/recall-scope");
    assert.equal(scope.status, 200, "legacy config remains independent of unavailable native read-only binding");
    assert.equal(scope.value.scope, "actor");
    assert.equal(scope.value.source, "plugin.dsh");
    const tuning = await getConfig("/recall-tuning");
    assert.equal(tuning.status, 200);
    assert.equal(tuning.value.scoreThreshold.value, 0.62);
    assert.equal(tuning.value.scoreThreshold.source, "plugin.dsh");
    assert.equal(tuning.value.timeoutMs.value, input.timeoutMs);
    assert.equal(tuning.value.timeoutMs.source, "host");
    assert.equal(tuning.value.recallLimit.value, 17);
    assert.equal(tuning.value.recallLimit.source, "ov.conf");
    const peer = await getConfig("/recall-peer");
    assert.equal(peer.status, 200);
    assert.equal(peer.value.peerId, "host-peer");
    assert.equal(peer.value.source, "host");
    assert.equal((await getConfig("/peer-source")).status, 200);
    const commit = await getConfig("/commit-tuning");
    assert.equal(commit.status, 200);
    assert.equal(commit.value.kind, "unavailable", "absent legacy commitIdleSeconds only disables the new commit card");
    const { officialConfigBinding } = await import(new URL("openviking-config-bindings.js", managerBase));
    const { nativeReadBindings } = await import(new URL("openviking-read-bindings.js", managerBase));
    assert.equal(officialConfigBinding.plugin, official);
    assert.equal(officialConfigBinding.officialPackageDir, process.env.LEGACY_FIXTURE);
    assert.equal(nativeReadBindings, undefined, "legacy configuration binding never grants native read-only capability");
    const active = [...fiber.fibers][0];
    for (const unavailable of ["absent", "ambiguous", "foreign"]) {
      if (unavailable === "absent") liveFiber = undefined;
      else if (unavailable === "ambiguous") { liveFiber = fiber; fiber.fibers.add({ state: 2, config: input }); }
      else {
        registeredPlugin = await import("@openviking/dsh-memory-plugin");
        assert.notEqual(registeredPlugin, official);
        liveFiber = { name: "openviking-memory", fibers: new Set([{ state: 2, config: { peerId: "FOREIGN_CONFIGURATION" } }]) };
      }
      const denied = await getConfig("/commit-tuning");
      assert.equal(denied.status, 200);
      assert.equal(denied.value.kind, "unavailable", unavailable);
      assert.doesNotMatch(JSON.stringify(denied), /FOREIGN_CONFIGURATION/);
      fiber.fibers = new Set([active]);
    }
    liveFiber = fiber;
    registeredPlugin = official;
  }
  await emit("agent/created", { agent, source: lateChild ? "resume" : "startup" });
  if (lateChild) {
    const value = (await toggle()).value;
    assert.equal(value.mode, "off");
    assert.equal(value.available, true);
    assert.equal(value.canRead, false);
    assert.equal(value.canWrite, false);
  }
  if (!["full", "step-stability"].includes(scenario)) {
    assert.equal(requests.length, 0, `${scenario}: startup must not initialize/ensure/replay`);
    // Resume marks a local history pointer before initialize. That unready
    // state is harmless; no read/replay/capture/commit may follow from it.
    const localStates = lateChild ? 1 : 0;
    assert.equal(runtime.states.size, localStates, "blocked startup cannot initialize legacy runtime state");
    if (lateChild) assert.equal(runtime.states.get(session.id).ready, false);
    const decision = await preStep();
    assert.equal(decision.startsRequestSeries, true);
    assert.equal(decision.messages.length, 1);
    await capture();
    await emit("session/event", session, { type: "compaction/start" });
    await emit("session/flush", session);
    assert.equal(runtime.states.size, localStates, "blocked capture/commit/flush cannot create state");
    // A persisted off choice can coexist with a previously active state. The
    // actual legacy teardown must not commit it just because it already exists.
    runtime.stateFor(session).ready = true;
    await runtime.dispose(session);
    assert.equal(requests.length, 0, "blocked disposal cannot enqueue a final commit");
    assert.equal(injections.length, 0);
    if (initial.value.mode === "off") assert.ok(guards.some(fn => fn({ name: "mcp__openviking__read", arguments: {}, agent })));
  } else {
    assert.match(JSON.stringify(injections), /LEGACY_PROFILE_SENTINEL/, "full legacy startup still injects the actual profile");
    assert.ok(requests.some(r => r.path === "/api/v1/sessions" && r.method === "POST"));
    if (scenario === "full") {
      await preStep();
      await capture();
      await emit("session/event", session, { type: "compaction/start" });
      await emit("session/flush", session);
      assert.ok(requests.some(r => r.path.endsWith("/messages")));
      await runtime.dispose(session);
      assert.ok(requests.some(r => r.path.endsWith("/commit")), "full disposal still commits");
    } else {
      const before = writes();
      await preStep(async () => { assert.equal((await toggle("off")).status, 200); await capture(); });
      assert.ok(writes() > before, "full admitted step remains writable after switching off");
      await emit("session/event", session, { type: "turn/end" });
      await runtime.states.get(session.id)?.writes;
      const after = writes();
      await preStep(async () => { assert.equal((await toggle("full")).status, 200); await capture(); }, 2);
      assert.equal(writes(), after, "off admitted step must not capture when switched full mid-step");
      await emit("session/event", session, { type: "turn/end" });
      await preStep(async () => { await capture(); }, 3);
      assert.ok(writes() > after, "the next step sees full");
      assert.equal((await toggle("off")).status, 200);
      const beforeDispose = writes();
      await runtime.dispose(session);
      assert.equal(writes(), beforeDispose, "dispose uses live off, not the old full step snapshot");
    }
  }
  assert.equal(forbiddenRequests, 0);
  process.stdout.write(JSON.stringify({ scenario, requests: requests.length, forbiddenRequests }));
} finally {
  // Stop/teardown the official plugin while the manager still owns its gate.
  for (const dispose of [...agentCleanup, ...officialCleanup].reverse()) await dispose();
  for (const dispose of managerCleanup.reverse()) await dispose();
  server.closeAllConnections();
  await new Promise(done => server.close(done));
}
