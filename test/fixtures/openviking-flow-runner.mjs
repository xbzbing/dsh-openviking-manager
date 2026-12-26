import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { registerHooks } from "node:module";

const scenario = process.argv[2];
const root = process.env.OPENVIKING_INTEGRATION_ROOT;
assert.ok(root && resolve(root) === root, "runner requires an absolute disposable root");
assert.equal(homedir(), root, "HOME must be isolated before importing official modules");
assert.equal(process.cwd(), join(root, "workspace"));
for (const key of ["DSH_HOME", "OPENVIKING_HOME", "OPENVIKING_CLI_CONFIG_FILE", "OPENVIKING_CONFIG_FILE", "OPENVIKING_HOOK_STATE_DIR", "OPENVIKING_PENDING_DIR", "OPENVIKING_STATE_DIR", "OPENVIKING_DEBUG_LOG"]) {
  assert.ok(process.env[key]?.startsWith(`${root}/`), `${key} must be disposable`);
}

const requests = [];
const unknown = [];
const forbidden = [];
const assertions = [];
let failProfile = false;
let heldCapture;
const server = createServer(async (request, response) => {
  try {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString("utf8");
    const url = new URL(request.url, "http://127.0.0.1");
    const body = raw ? JSON.parse(raw) : null;
    const record = { method: request.method, path: url.pathname, uri: url.searchParams.get("uri"), body };
    requests.push(record);
    const answer = (result, status = 200) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(status === 200 ? { status: "success", result } : { status: "error", error: { message: "isolated profile fault" } }));
    };
    if (request.method === "GET" && url.pathname === "/api/v1/system/status") return answer({ user: "integration-user" });
    if (request.method === "GET" && url.pathname === "/api/v1/fs/ls") {
      if (record.uri === "viking://user") return answer([{ name: "integration-user", isDir: true }]);
      if (/^viking:\/\/user\/integration-user\/memories\/(preferences|entities)$/.test(record.uri || "")) return answer([], failProfile ? 503 : 200);
    }
    if (request.method === "GET" && url.pathname === "/api/v1/content/read" && record.uri === "viking://user/integration-user/memories/profile.md") {
      return answer("# Isolated integration profile\n- PROFILE_SENTINEL: prefer verified session gates.", failProfile ? 503 : 200);
    }
    if (request.method === "POST" && url.pathname === "/api/v1/search/search") {
      assert.equal(body.mode, "context");
      assert.ok(body.query);
      return answer({ rendered: `RECALL_SENTINEL: ${body.query}`, entries: [], stats: { used_tokens: 10, rewrite: "off" } });
    }
    if (request.method === "POST" && /^\/api\/v1\/sessions\/[^/]+\/messages(?:\/batch)?$/.test(url.pathname)) {
      const messages = url.pathname.endsWith("/batch") ? body.messages : [body];
      assert.ok(Array.isArray(messages) && messages.length > 0);
      for (const message of messages) assert.ok(Array.isArray(message.parts) && message.parts.some(part => part.type === "text"));
      if (heldCapture) {
        const hold = heldCapture;
        heldCapture = undefined;
        hold.arrived.resolve();
        await hold.release.promise;
      }
      return answer({ message_id: `isolated-${requests.length}` });
    }
    if (request.method === "PATCH" && /^\/api\/v1\/sessions\/[^/]+\/config$/.test(url.pathname)) {
      assert.equal(body.auto_commit_policy.message_count_threshold, 0);
      assert.equal(body.auto_commit_policy.keep_recent_count, 0);
      return answer(body);
    }
    if (request.method === "POST" && /^\/api\/v1\/sessions\/[^/]+\/commit$/.test(url.pathname)) {
      assert.deepEqual(body, { keep_recent_count: 0 });
      return answer({ status: "committed" });
    }
    unknown.push(record);
    answer({}, 500);
  } catch (error) {
    unknown.push({ error: String(error) });
    response.writeHead(500, { "content-type": "application/json" });
    response.end(JSON.stringify({ status: "error", error: { message: String(error) } }));
  }
});
await new Promise(resolveListen => server.listen(0, "127.0.0.1", resolveListen));
const endpoint = `http://127.0.0.1:${server.address().port}`;
const nativeFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
  if (url.origin !== endpoint) {
    forbidden.push(url.origin);
    throw new Error("integration fixture forbids non-mock HTTP");
  }
  // The loopback server cannot redirect a request to the user's service.
  return nativeFetch(input, { ...init, redirect: "error" });
};
await mkdir(process.env.OPENVIKING_HOME, { recursive: true });
await writeFile(process.env.OPENVIKING_CLI_CONFIG_FILE, JSON.stringify({ url: endpoint, api_key: "integration-dummy-key" }));
await writeFile(process.env.OPENVIKING_CONFIG_FILE, "{}");
Object.assign(process.env, {
  OPENVIKING_URL: endpoint,
  OPENVIKING_API_KEY: "integration-dummy-key",
  OPENVIKING_CREDENTIAL_SOURCE: "env",
  OPENVIKING_DEBUG: "1",
  OPENVIKING_WORKSPACE_PEER: "0",
});

// All imports that compute home/config defaults happen only after isolation.
// A test-only resolution hook selects the isolated, integrity-pinned artifact
// for BOTH official imports and the manager's ordinary default resolver.
// This never redirects runtime resolution in the user's profile.
if (process.env.OPENVIKING_FLOW_FIXTURE) {
  const fixture = process.env.OPENVIKING_FLOW_FIXTURE;
  assert.equal(fixture, join(root, `official-${process.env.OPENVIKING_FLOW_TEST_VERSION || "1.0.0"}`));
  registerHooks({ resolve(specifier, context, nextResolve) {
    if (specifier === "@openviking/dsh-memory-plugin") return { url: pathToFileURL(join(fixture, "index.mjs")).href, shortCircuit: true };
    return nextResolve(specifier, context);
  } });
}
const entry = import.meta.resolve("@openviking/dsh-memory-plugin");
const official = await import(entry);
const { default: host } = await import(new URL("host.mjs", entry));
const { resolveConfig } = await import(new URL("config.mjs", entry));
const { runStage } = await import(new URL("shared/flow/index.mjs", entry));
const { readHookState, resolveNativeSessionId } = await import(new URL("shared/agent-hook-runtime.mjs", entry));
const manifest = JSON.parse(await readFile(new URL("package.json", entry), "utf8"));
assert.equal(manifest.version, process.env.OPENVIKING_FLOW_TEST_VERSION || "1.0.0");
const { wrapOpenVikingFlow } = await import("../../lib/openviking-flow-gate.js");
const toggle = await import("../../lib/session-toggle.js");
const manager = await import("../../lib/index.js");
const { resolvedOpenVikingAdapter } = await import("../../lib/openviking-gate.js");
const { getSessionGateStatus } = await import("../../lib/session-gate-status.js");
assert.equal(resolvedOpenVikingAdapter.kind, "flow", "real official adapter must resolve, not skip missing peers");
assert.equal(resolvedOpenVikingAdapter.host, host);

const input = {
  endpoint, apiKey: "integration-dummy-key", mcpEnabled: false,
  skillCatalog: false, workspacePeer: false, peerSource: "none",
  recallCompress: "off", recallQueryExpansion: "off", recallDedupTurns: 0,
  recallLedger: false, autoRecall: true, autoCapture: true,
  captureMode: "semantic", commitIdleSeconds: 0, timeoutMs: 3000,
  captureTimeoutMs: 3000, debug: true, debugLogPath: process.env.OPENVIKING_DEBUG_LOG,
};
const cfg = resolveConfig(input, process.env, process.cwd());
assert.equal(cfg.baseUrl, endpoint);
assert.equal(cfg.autoCapture, true);
assert.equal(cfg.autoRecall, true);
assert.ok(cfg.profileTokenBudget > 0 && cfg.captureMaxLength > 0);
const live = toggle.isSessionOpenVikingEnabled;
const step = toggle.isOpenVikingEnabledForActiveStep;
const enabled = (id, value) => toggle.setOpenVikingEnabled(id, value);
const begin = id => toggle.beginOpenVikingStep(id);
const finish = id => toggle.endOpenVikingStep(id);
const payload = (id, extra = {}) => ({ session_id: id, cwd: process.cwd(), ...extra });
const stage = (event, id, extra = {}) => runStage(host, event, payload(id, extra), { cfg });
const state = id => readHookState("dsh", resolveNativeSessionId({ session_id: id }));
const count = path => requests.filter(request => request.path.endsWith(path)).length;
const messageRequests = () => requests.filter(request => /\/messages(?:\/batch)?$/.test(request.path));
const profiles = () => requests.filter(request => request.uri?.endsWith("/profile.md")).length;
const text = message => message?.content?.filter(part => part.type === "text").map(part => part.text).join("\n") || "";
const user = value => ({ role: "user", source: { kind: "user" }, content: [{ type: "text", text: value }] });
const captured = value => ({ event: { type: "user/message", time: 1000, data: user(value) } });
const mark = label => assertions.push(label);

async function hookFiles() {
  const directory = join(process.env.OPENVIKING_HOOK_STATE_DIR, "dsh");
  try {
    const names = (await readdir(directory)).filter(name => name.endsWith(".json")).sort();
    return Object.fromEntries(await Promise.all(names.map(async name => [name, await readFile(join(directory, name), "utf8")])));
  } catch (error) {
    if (error.code === "ENOENT") return {};
    throw error;
  }
}
function hasProfile(output) { assert.match(output.context || "", /PROFILE_SENTINEL/); }
function hasRecall(output) { assert.match(output.context || "", /RECALL_SENTINEL/); }
async function skipped(event, id, extra = {}) {
  const before = await hookFiles();
  const requestsBefore = requests.length;
  const output = await stage(event, id, extra);
  assert.deepEqual(output, {});
  assert.equal(requests.length, requestsBefore, `${event}: disabled stage must not request HTTP`);
  assert.deepEqual(await hookFiles(), before, `${event}: disabled stage must not write hook state`);
}

async function lifecycle() {
  const id = "raw:session/lifecycle";
  const gate = wrapOpenVikingFlow(host, live, step);
  try {
    enabled(id, false);
    await skipped("agent/created", id, { idle: true });
    assert.deepEqual(await hookFiles(), {});
    await skipped("agent/pre-step", id, { prompt: "disabled first question" });
    assert.match(await readFile(process.env.OPENVIKING_DEBUG_LOG, "utf8"), /openviking-manager-disabled/);
    mark("disabled start/prompt: no HTTP or hook state, official debug skip remains observable");
    enabled(id, true); begin(id);
    const first = await stage("agent/pre-step", id, { prompt: "restore initial context" });
    hasProfile(first); hasRecall(first);
    const revision = (await state(id)).profileCompaction;
    assert.match(revision, /^[0-9a-f-]{36}$/);
    const profileCount = profiles();
    hasRecall(await stage("agent/pre-step", id, { prompt: "a different second question" }));
    assert.equal(profiles(), profileCount);
    assert.equal((await state(id)).profileCompaction, revision);
    mark("first allowed prompt injects real profile/recall; subsequent prompt keeps stable revision and does not reread profile");
    finish(id); enabled(id, false); begin(id);
    await skipped("compaction/start", id, { event: { type: "compaction/start" } });
    enabled(id, true); finish(id); begin(id);
    hasProfile(await stage("agent/pre-step", id, { prompt: "recover after disabled compact" }));
    assert.notEqual((await state(id)).profileCompaction, revision);
    assert.equal(profiles(), profileCount + 1);
    mark("disabled compact writes no official state; reopen refreshes real profile once");
    finish(id); enabled(id, false); begin(id);
    await skipped("compaction/start", id);
    enabled(id, true); finish(id); begin(id); failProfile = true;
    const failed = await stage("agent/pre-step", id, { prompt: "profile endpoint fault" });
    hasRecall(failed);
    assert.doesNotMatch(failed.context, /PROFILE_SENTINEL/);
    const failedState = await state(id);
    assert.equal(failedState.profileStale, true);
    failProfile = false;
    hasProfile(await stage("agent/pre-step", id, { prompt: "retry profile after recovery" }));
    assert.equal((await state(id)).profileCompaction, failedState.profileCompaction);
    assert.equal((await state(id)).profileStale, false);
    mark("HTTP profile failure stays stale; next distinct prompt retries same revision successfully");
    enabled(id, false);
    await skipped("session/dispose", id);
    enabled(id, true); begin(id);
    hasProfile(await stage("agent/pre-step", id, { prompt: "prompt after observed end" }));
    mark("disabled observed end causes next prompt refresh without re-announcing agent");
  } finally { gate.dispose(); finish(id); enabled(id, true); failProfile = false; }
}

function deferredPromise() {
  let resolvePromise;
  const promise = new Promise(done => { resolvePromise = done; });
  return { promise, resolve: resolvePromise };
}
async function captures() {
  const id = "capture-admission";
  const gate = wrapOpenVikingFlow(host, live, step);
  const release = deferredPromise();
  try {
    hasProfile(await stage("agent/created", id, { idle: true }));
    begin(id);
    const arrived = deferredPromise();
    heldCapture = { arrived, release };
    const first = stage("session/event", id, captured("allowed capture before toggle"));
    await Promise.race([arrived.promise, first.then(() => { throw new Error("official capture completed without the expected mock HTTP write"); })]);
    const queued = stage("session/event", id, captured("already allowed queued capture"));
    enabled(id, false);
    // It belongs to the already-admitted enabled step even after the toggle.
    const oldStep = stage("session/event", id, captured("allowed current step after toggle"));
    finish(id); begin(id);
    await skipped("session/event", id, captured("disabled next step capture"));
    enabled(id, true);
    await skipped("agent/pre-step", id, { prompt: "not retroactively allowed disabled step" });
    await skipped("session/event", id, captured("still disabled step after reopen"));
    await skipped("compaction/start", id);
    release.resolve();
    await Promise.all([first, queued, oldStep]);
    assert.equal(messageRequests().length, 3);
    assert.equal(count("/config"), 1);
    assert.ok(messageRequests().every(request => (request.body.messages || [request.body]).every(message => message.role === "user")));
    mark("three allowed captures survive toggle and queue; disabled step is not retroactively admitted; official config policy deduplicates");
    // End uses live=true, not the still-disabled step, and commits old work.
    await stage("session/dispose", id);
    assert.equal(count("/commit"), 1);
    assert.equal((await state(id)).capturedSinceCommit, 0);
    mark("enabled end commits previously captured work despite disabled active step");
    finish(id); begin(id);
    await stage("session/event", id, captured("second batch before disabled end"));
    enabled(id, false);
    await skipped("session/dispose", id);
    assert.equal(count("/commit"), 1);
    assert.equal((await state(id)).capturedSinceCommit, 1);
    enabled(id, true);
    await stage("session/dispose", id);
    assert.equal(count("/commit"), 2);
    mark("disabled live end does not commit or erase pending capture; later enabled end commits");
    const startId = "live-start-disabled-step";
    enabled(startId, false); begin(startId); enabled(startId, true);
    hasProfile(await stage("agent/created", startId, { idle: true }));
    await skipped("agent/pre-step", startId, { prompt: "start is live but prompt still uses disabled step" });
    mark("enabled created uses live policy even with an old disabled step; prompt remains step-gated");
    finish(startId);
  } finally { release.resolve(); gate.dispose(); finish(id); enabled(id, true); }
}

async function policyLiveEvents() {
  const harness = createCordisHarness();
  let officialScope;
  let managerScope;
  const loadOfficial = () => {
    officialScope = harness.scope();
    harness.registry.set(official, { name: official.name, fibers: new Set([officialScope.fiber]) });
    official.apply(officialScope.ctx, input);
  };
  const loadManager = () => { managerScope = harness.scope(); manager.apply(managerScope.ctx); };
  const id = "policy-live-events";
  const signal = new AbortController().signal;
  const agent = harness.createAgent(id);
  let turn = 0;
  const prompt = value => harness.waterfall("agent/pre-step", { agent, signal, turn: ++turn, step: 1 }, {
    kind: "enter", startsRequestSeries: true, messages: [user(value)],
  });
  const flush = () => harness.serial("session/flush", agent.session);
  try {
    loadManager();
    loadOfficial();
    const policyService = harness.service("openvikingMemory");
    enabled(id, false);
    const disabledStep = await prompt("disabled snapshot before live start");
    assert.equal(disabledStep.messages.length, 1);
    enabled(id, true);
    if (policyService) {
      assert.equal(policyService.getSessionPolicy(id, agent.session), "normal",
        "an old disabled step snapshot must not pre-empt live agent/created");
    }
    await harness.serial("agent/created", { agent, source: "new", signal });
    assert.match(JSON.stringify(agent.injections), /PROFILE_SENTINEL/,
      "live admission starts the session and injects the profile even with a stale disabled step");
    mark("live agent/created is admitted even with a stale disabled step snapshot");
    await harness.serial("session/event", agent.session, { type: "turn/end" });

    const fullStep = await prompt("full step before capture");
    assert.equal(fullStep.messages.length, 2);
    assert.match(text(fullStep.messages.at(-1)), /RECALL_SENTINEL/);
    const messagesBefore = messageRequests().length;
    await harness.serial("session/event", agent.session, { type: "user/message", time: 1000, data: user("captured before disable") });
    await flush();
    assert.equal(messageRequests().length, messagesBefore + 1);
    const commitsBefore = count("/commit");
    enabled(id, false);
    const offStep = await prompt("disabled snapshot before dispose");
    assert.equal(offStep.messages.length, 1);
    enabled(id, true);
    if (policyService) {
      assert.equal(policyService.getSessionPolicy(id, agent.session), "normal",
        "an old disabled step snapshot must not pre-empt live session/dispose");
    }
    await agent.dispose();
    assert.equal(count("/commit"), commitsBefore + 1,
      "live admission commits previously captured work even with a stale disabled step");
    mark("live session/dispose commits previously captured work despite a disabled step snapshot");
  } finally {
    enabled(id, true); finish(id);
    await agent.dispose();
    await harness.dispose();
  }
}

async function inheritedOff() {
  const harness = createCordisHarness();
  let officialScope;
  let managerScope;
  const loadOfficial = () => {
    officialScope = harness.scope();
    harness.registry.set(official, { name: official.name, fibers: new Set([officialScope.fiber]) });
    official.apply(officialScope.ctx, input);
  };
  const loadManager = () => { managerScope = harness.scope(); manager.apply(managerScope.ctx); };
  loadManager();
  loadOfficial();
  const signal = new AbortController().signal;
  const parent = harness.createAgent("inherit-parent");
  const fork = harness.createAgent("inherit-fork");
  fork.session.header = { cwd: process.cwd(), origin: "side", parentSession: parent.id };
  const sub = harness.createAgent("inherit-subagent");
  sub.session.header = { cwd: process.cwd(), origin: "subagent", parentSession: parent.id };
  const forkOwn = harness.createAgent("inherit-fork-own");
  forkOwn.session.header = { cwd: process.cwd(), origin: "side", parentSession: parent.id };
  const prompt = (agent, turn) => harness.waterfall("agent/pre-step", { agent, signal, turn, step: 1 }, {
    kind: "enter", startsRequestSeries: true, messages: [user("inherited parent off step")],
  });
  try {
    for (const agent of [parent, fork, sub, forkOwn]) await harness.serial("session/created", agent.session);
    await prompt(fork, 1);
    await prompt(sub, 1);
    await prompt(forkOwn, 1);
    const policyService = harness.service("openvikingMemory");
    assert.equal(policyService.getSessionPolicy(fork.id, fork.session), "normal");
    assert.equal(policyService.getSessionPolicy(sub.id, sub.session), "normal");
    assert.equal(policyService.getSessionPolicy(forkOwn.id, forkOwn.session), "normal");
    enabled(forkOwn.id, false);

    enabled(parent.id, false);
    await harness.serial("session/event", parent.session, { type: "turn/end" });

    assert.equal(policyService.getSessionPolicy(fork.id, fork.session), "off",
      "a fork's active full step is tightened when its parent goes off");
    assert.equal(policyService.getSessionPolicy(sub.id, sub.session), "off",
      "a subagent's active full step follows live parent off even without the payload flag");
    assert.match(harness.guardDenial(fork) || "", /OpenViking is disabled for this session/,
      "the manager guard follows the tightened fork policy");
    assert.match(harness.guardDenial(sub) || "", /OpenViking is disabled for this session/);
    assert.equal(policyService.getSessionPolicy(forkOwn.id, forkOwn.session), "off",
      "the fork's own earlier off must not hide the parent off it still inherits");
    assert.match(harness.guardDenial(forkOwn) || "", /OpenViking is disabled for this session/,
      "an explicit fork off that preceded the parent off must not leave the manager guard at the full step");
    mark("official policy inheritance tightens active fork and subagent steps when the parent goes off");
  } finally {
    enabled(parent.id, true);
    enabled(forkOwn.id, true);
    finish(fork.id); finish(sub.id); finish(forkOwn.id); finish(parent.id);
    await harness.dispose();
  }
}

async function deferredStarts() {
  const gate = wrapOpenVikingFlow(host, live, step);
  try {
    const id = "deferred-start";
    assert.deepEqual(await stage("agent/created", id, { idle: false }), {});
    assert.equal(requests.length, 0);
    assert.ok((await state(id)).lastSessionStartAt);
    begin(id);
    hasProfile(await stage("agent/pre-step", id, { prompt: "first prompt on busy agent" }));
    const n = profiles();
    hasRecall(await stage("agent/pre-step", id, { prompt: "second prompt on busy agent" }));
    assert.equal(profiles(), n);
    mark("official deferred start has local state but no profile HTTP; first prompt refreshes once");
    const existing = "existing-agent-no-created";
    begin(existing);
    hasProfile(await stage("agent/pre-step", existing, { prompt: "already existing agent prompt" }));
    assert.equal(profiles(), n + 1);
    mark("existing agent without observed created enters real profile refresh path");
    finish(id); finish(existing);
  } finally { gate.dispose(); }
}

// Small Cordis-shaped harness, not a fake flow: retain every listener and each
// owner's disposer. Both prepend waterfalls and serial/emit events match the
// contracts consumed by the real apply functions.
function createCordisHarness() {
  const listeners = new Map();
  const registry = new Map();
  const agents = [];
  const toolGuards = [];
  const ownerScopes = [];
  const services = new Map();
  const injectors = new Set();
  const sessions = new Map();
  function scope() {
    const cleanups = [];
    const own = cleanup => { if (typeof cleanup === "function") cleanups.push(cleanup); return cleanup; };
    const fiber = { state: 2, provisions: new Set() };
    const ctx = {
      registry,
      agents: { list: () => agents }, sessions,
      logger: { debug() {}, warn() {} },
      reflect: { get: name => name === "agents" ? { list: () => agents } : services.get(name) },
      webServer: { getOrigin: () => endpoint, register: () => () => {} },
      tools: {
        guard(fn) {
          toolGuards.push(fn);
          return () => {
            const index = toolGuards.indexOf(fn);
            if (index !== -1) toolGuards.splice(index, 1);
          };
        },
        restrict: () => () => {},
      },
      effect: setup => { own(setup()); },
      provide(name, value) {
        if (services.has(name)) throw new Error(`service ${name} already provided`);
        services.set(name, value);
        const provision = { name, value };
        fiber.provisions.add(provision);
        const cleanup = own(() => {
          fiber.provisions.delete(provision);
          if (services.get(name) !== value) return;
          services.delete(name);
          flushInjectors();
        });
        flushInjectors();
        return cleanup;
      },
      inject(deps, callback) {
        const entry = { deps, callback, active: false, cleanup: undefined, disposed: false };
        const stop = () => {
          if (entry.disposed) return;
          entry.disposed = true;
          injectors.delete(entry);
          if (entry.active) {
            entry.active = false;
            const cleanup = entry.cleanup;
            entry.cleanup = undefined;
            if (typeof cleanup === "function") cleanup();
          }
        };
        injectors.add(entry);
        const start = () => {
          if (entry.disposed) return;
          const ready = entry.deps.every(dep => services.has(dep));
          if (ready && !entry.active) {
            entry.active = true;
            entry.cleanup = callback(ctx);
          } else if (!ready && entry.active) {
            entry.active = false;
            const cleanup = entry.cleanup;
            entry.cleanup = undefined;
            if (typeof cleanup === "function") cleanup();
          }
        };
        entry.start = start;
        const dispose = own(stop);
        start();
        return { dispose };
      },
      on(event, listener, options = {}) {
        const rows = listeners.get(event) || [];
        const row = { listener };
        if (options.prepend) rows.unshift(row); else rows.push(row);
        listeners.set(event, rows);
        let removed = false;
        return own(() => {
          if (removed) return;
          removed = true;
          const index = rows.indexOf(row);
          if (index !== -1) rows.splice(index, 1);
        });
      },
    };
    const value = { ctx, fiber, async dispose() { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); } };
    ownerScopes.push(value);
    return value;
  }
  function flushInjectors() {
    for (const entry of [...injectors]) entry.start?.();
  }
  return {
    scope, registry,
    service: name => services.get(name),
    async serial(event, ...args) {
      for (const { listener } of [...(listeners.get(event) || [])]) {
        const value = await listener(...args);
        if (value !== undefined) return value;
      }
    },
    async waterfall(event, payload, decision) {
      const rows = [...(listeners.get(event) || [])];
      const next = index => index === rows.length ? Promise.resolve(decision) : rows[index].listener(payload, () => next(index + 1));
      return next(0);
    },
    listenerCount: event => (listeners.get(event) || []).length,
    guardDenial(agent, name = "mcp__openviking__search") {
      for (const guard of [...toolGuards]) {
        const reason = guard({ name, arguments: {}, agent });
        if (reason) return reason;
      }
      return undefined;
    },
    createAgent(id) {
      const effects = [];
      const session = { id, header: { cwd: process.cwd() } };
      const restrictions = [];
      const agent = {
        restrictions,
        id, session, status: "idle", injections: [],
        ctx: {
          effect(setup) {
            const cleanup = setup();
            if (typeof cleanup === "function") effects.push(cleanup);
            let done = false;
            return () => {
              if (done) return;
              done = true;
              const index = effects.indexOf(cleanup);
              if (index !== -1) effects.splice(index, 1);
              if (typeof cleanup === "function") cleanup();
            };
          },
          tools: {
            restrict(filter) {
              const entry = { filter, active: true };
              restrictions.push(entry);
              return () => { entry.active = false; };
            },
          },
        },
        inject: message => { agent.injections.push(message); },
        async dispose() { for (const dispose of effects.splice(0).reverse()) if (typeof dispose === "function") await dispose(); },
      };
      sessions.set(id, session);
      agents.push(agent);
      return agent;
    },
    async dispose() { for (const owner of ownerScopes.reverse()) await owner.dispose(); },
  };
}

async function applied(order) {
  const harness = createCordisHarness();
  let officialScope;
  let managerScope;
  const originalRead = host.read;
  const loadOfficial = () => {
    officialScope = harness.scope();
    harness.registry.set(official, { name: official.name, fibers: new Set([officialScope.fiber]) });
    official.apply(officialScope.ctx, input);
  };
  const loadManager = () => { managerScope = harness.scope(); manager.apply(managerScope.ctx); };
  const id = `apply-${order}`;
  const signal = new AbortController().signal;
  const agent = harness.createAgent(id);
  let turn = 0;
  const prompt = value => harness.waterfall("agent/pre-step", { agent, signal, turn: ++turn, step: 1 }, {
    kind: "enter", startsRequestSeries: true,
    messages: [user(value), { role: "user", source: { kind: "plugin:another" }, content: [{ type: "text", text: "OTHER_PLUGIN_SENTINEL" }] }],
  });
  const flush = () => harness.serial("session/flush", agent.session);
  try {
    if (order === "official-first") { loadOfficial(); loadManager(); }
    else { loadManager(); loadOfficial(); }
    assert.equal(harness.listenerCount("agent/pre-step"), 2);
    const policyService = harness.service("openvikingMemory");
    if (policyService) {
      assert.deepEqual(getSessionGateStatus(), { available: true, kind: "policy" });
      assert.equal(typeof policyService.getSessionPolicy, "function");
      assert.equal(policyService.getSessionPolicy(id, agent.session), "normal");
    } else {
      assert.deepEqual(getSessionGateStatus(), { available: true, kind: "flow" });
      assert.equal(harness.service("openvikingMemory"), undefined);
    }
    // The manager registers a separate prepend agent/created observer so an
    // unannounced resumed child reaches admission before official startup;
    // the second manager registration remains the normal startup listener.
    assert.equal(harness.listenerCount("agent/created"), 3);
    assert.equal(harness.listenerCount("session/event"), 2);
    enabled(id, false);
    await harness.serial("agent/created", { agent, source: "new", signal });
    if (policyService) {
      assert.equal(policyService.getSessionPolicy(id, agent.session), "off");
      const native = agent.restrictions.find(entry => entry.filter.deny.includes("mcp__openviking__search"));
      assert.ok(native, "the official off policy installs its native tool restriction");
      assert.equal(native.active, true);
    }
    assert.equal(agent.injections.length, 0);
    assert.equal(requests.length, 0);
    assert.deepEqual(await hookFiles(), {});
    const disabled = await prompt("disabled apply prompt");
    assert.equal(disabled.messages.length, 2);
    assert.equal(disabled.startsRequestSeries, true);
    enabled(id, true);
    const restored = await prompt("first restored apply prompt");
    if (policyService) {
      assert.equal(policyService.getSessionPolicy(id, agent.session), "normal");
      const native = agent.restrictions.find(entry => entry.filter.deny.includes("mcp__openviking__search"));
      assert.equal(native.active, false, "the official native restriction is lifted when the manager re-enables the session");
      mark(`official ${manifest.version} policy state follows the manager, and its native tool restriction is installed then lifted`);
    }
    assert.equal(restored.startsRequestSeries, true);
    assert.equal(restored.messages.length, 3);
    assert.match(text(restored.messages.at(-1)), /PROFILE_SENTINEL/);
    assert.match(text(restored.messages.at(-1)), /RECALL_SENTINEL/);
    assert.equal(restored.messages.at(-1).source.kind, "plugin:openviking-memory");
    assert.match(text(restored.messages[1]), /OTHER_PLUGIN_SENTINEL/);
    const n = profiles();
    await prompt("second restored apply prompt");
    assert.equal(profiles(), n);
    mark(`${order}: both actual apply listeners execute, preserve batch flags and other plugin messages; profile recovers once`);
    await harness.serial("session/event", agent.session, { type: "user/message", time: 1000, data: user("apply capture") });
    await flush();
    assert.equal(messageRequests().length, 1);
    enabled(id, false);
    await harness.serial("session/event", agent.session, { type: "turn/end" });
    const afterTurn = await hookFiles();
    const afterTurnRequests = requests.length;
    await harness.serial("session/event", agent.session, { type: "user/message", time: 1000, data: user("disabled after real turn end") });
    await flush();
    assert.equal(requests.length, afterTurnRequests);
    assert.deepEqual(await hookFiles(), afterTurn);
    enabled(id, true);
    mark("actual manager turn/end listener clears active-step policy before later official capture");
    // Official disposal ends its open session. Manager retains its wrapper.
    const wrapped = host.read;
    await officialScope.dispose();
    harness.registry.delete(official);
    assert.equal(host.read, wrapped);
    if (policyService) {
      assert.deepEqual(getSessionGateStatus(), { available: false, kind: "unavailable", reason: "plugin-unavailable" });
    }
    assert.equal(count("/commit"), 1);
    assert.equal(harness.listenerCount("agent/pre-step"), 1);
    loadOfficial();
    assert.equal(harness.listenerCount("agent/pre-step"), 2);
    if (policyService) {
      assert.deepEqual(getSessionGateStatus(), { available: true, kind: "policy" });
    }
    const afterReload = await prompt("existing prompt after official reload");
    assert.match(text(afterReload.messages.at(-1)), /PROFILE_SENTINEL/);
    assert.equal(profiles(), n + 1);
    await prompt("next prompt after official reload");
    assert.equal(profiles(), n + 1);
    mark("official dispose/reapply leaves manager gate intact and refreshes an existing agent prompt without created");
    // A real disabled compact is emitted post-commit, not middleware-vetoed.
    enabled(id, false); await prompt("disabled step before compact");
    const before = await hookFiles();
    const beforeRequests = requests.length;
    await harness.serial("session/event", agent.session, { type: "compaction/start" });
    await flush();
    assert.equal(requests.length, beforeRequests);
    assert.deepEqual(await hookFiles(), before);
    enabled(id, true);
    const compactRecovery = await prompt("recovery after disabled apply compact");
    assert.match(text(compactRecovery.messages.at(-1)), /PROFILE_SENTINEL/);
    mark("real session/event compact mapping skips network/state then refreshes on the next admitted prompt");
    await managerScope.dispose();
    assert.equal(host.read, originalRead);
    assert.equal(harness.listenerCount("agent/pre-step"), 1);
    loadManager();
    assert.equal(harness.listenerCount("agent/pre-step"), 2);
    const afterManager = await prompt("existing prompt after manager reload");
    assert.match(text(afterManager.messages.at(-1)), /PROFILE_SENTINEL/);
    mark("manager disposal restores only its wrapper; reapply refreshes existing context and preserves official listeners");
  } finally {
    enabled(id, false); finish(id);
    await agent.dispose();
    await harness.dispose();
    enabled(id, true);
  }
}

// Real official flow + real manager, driven through the Cordis-shaped harness.
// Proves the work-proof ledger is fed by the official observer outcomes
// (not merely by direct unit calls) and survives a manager re-apply.
async function workProof() {
  const harness = createCordisHarness();
  let officialScope;
  let managerScope;
  const loadOfficial = () => {
    officialScope = harness.scope();
    harness.registry.set(official, { name: official.name, fibers: new Set([officialScope.fiber]) });
    official.apply(officialScope.ctx, input);
  };
  const loadManager = () => { managerScope = harness.scope(); manager.apply(managerScope.ctx); };
  const id = "work-proof-session";
  const signal = new AbortController().signal;
  const agent = harness.createAgent(id);
  let turn = 0;
  const prompt = value => harness.waterfall("agent/pre-step", { agent, signal, turn: ++turn, step: 1 }, {
    kind: "enter", messages: [user(value)],
  });
  const flush = () => harness.serial("session/flush", agent.session);
  const ledgerFile = join(process.env.DSH_HOME, "plugin-data", "dsh-openviking-manager", "activity-v1", Buffer.from(process.env.OVM_STATS_SLOT).toString("hex"), "ledger.json");
  const readLocalCounts = async () => {
    const ledger = JSON.parse(await readFile(ledgerFile, "utf8"));
    assert.doesNotMatch(JSON.stringify(ledger), /RECALL_SENTINEL|integration-dummy-key|work proof (first|second) prompt/);
    const totals = {};
    for (const day of ledger.days) {
      for (const row of day.sessions) {
        assert.equal(row.sessionId, id, "only the native DSH id, never the upstream name");
        for (const [metric, value] of Object.entries(row.counts)) totals[metric] = (totals[metric] ?? 0) + value;
      }
    }
    return totals;
  };
  try {
    const { verifyWorkProofContract } = await import("../../lib/openviking-flow-contract.js");
    assert.deepEqual(verifyWorkProofContract(entry), { capture: true, recall: true, commit: true, skip: true });
    assert.equal(host.observe, undefined, "official host starts without an observer");
    loadManager();
    assert.equal(typeof host.observe, "function", "manager installs its flow observer");
    loadOfficial();
    const first = await prompt("work proof first prompt");
    assert.match(text(first.messages.at(-1)), /RECALL_SENTINEL/);
    await prompt("work proof second prompt");
    const freshQueries = count("/search/search");
    await new Promise(resolve => setTimeout(resolve, 550));
    const cached = await prompt("work proof second prompt");
    assert.match(text(cached.messages.at(-1)), /RECALL_SENTINEL/);
    assert.equal(count("/search/search"), freshQueries, "the repeated prompt reused the official cache");
    await harness.serial("session/event", agent.session, { type: "user/message", time: 1000, data: user("captured for work proof") });
    await flush();
    await stage("session/dispose", id);
    await agent.dispose();
    await managerScope.dispose();
    assert.equal(host.observe, undefined, "manager disposal restores the host observer slot");
    const totals = await readLocalCounts();
    assert.equal(totals.recallHit, 2);
    assert.equal(totals.recallCache, 1);
    assert.equal(totals.sent, 1);
    assert.equal(totals.commitEnd, 1);
    assert.equal(count("/commit"), 1);
    mark("real local capture, cached/fresh recall and confirmed boundary commit feed the instance ledger");
    loadManager();
    await prompt("work proof prompt after manager reload");
    await managerScope.dispose();
    const after = await readLocalCounts();
    assert.equal(after.recallHit, 3);
    assert.equal(after.recallCache, 1);
    assert.equal(after.sent, 1);
    assert.equal(after.commitEnd, 1);
    mark("manager reload retains only counters from its local stable slot");
  } finally {
    enabled(id, true); finish(id);
    await agent.dispose();
    await harness.dispose();
  }
}

try {
  if (scenario === "lifecycle") await lifecycle();
  else if (scenario === "capture") await captures();
  else if (scenario === "deferred") await deferredStarts();
  else if (scenario === "live-events") await policyLiveEvents();
  else if (scenario === "inherited-off") await inheritedOff();
  else if (scenario === "official-first" || scenario === "manager-first") await applied(scenario);
  else if (scenario === "work-proof") await workProof();
  else throw new Error(`unknown integration scenario: ${scenario}`);
  assert.deepEqual(forbidden, [], "unexpected outbound requests must fail, including errors swallowed by official flow");
  assert.deepEqual(unknown, [], "mock must fail on every unrecognized request");
  process.stdout.write(`${JSON.stringify({ scenario, officialVersion: manifest.version, requests: requests.length, profileReads: profiles(), unknownRequests: unknown.length, forbiddenRequests: forbidden.length, assertions })}\n`);
} finally {
  heldCapture?.release.resolve();
  globalThis.fetch = nativeFetch;
  await new Promise(resolveClose => server.close(resolveClose));
}
