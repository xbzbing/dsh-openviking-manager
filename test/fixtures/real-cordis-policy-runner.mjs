import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const root = process.env.OPENVIKING_INTEGRATION_ROOT;
const repo = process.env.REPO_ROOT;
assert.ok(root && resolve(root) === root);
assert.ok(repo && resolve(repo) === repo);
assert.equal(homedir(), root, "the runner must use an isolated HOME");
assert.equal(process.cwd(), join(root, "workspace"));
for (const key of ["DSH_HOME", "OPENVIKING_HOME", "OPENVIKING_CLI_CONFIG_FILE", "OPENVIKING_CONFIG_FILE"]) {
  assert.ok(process.env[key]?.startsWith(`${root}/`), `${key} must be disposable`);
}

const scenario = process.argv[2];
const requests = [];
const server = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const url = new URL(req.url, "http://127.0.0.1");
  let body;
  try { body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined; } catch { body = undefined; }
  requests.push({ method: req.method, path: url.pathname, body });
  const json = (status, result) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(status === 200 ? { status: "success", result } : { status: "error", error: { message: "isolated fixture rejection" } }));
  };
  if (req.method === "GET" && url.pathname === "/api/v1/system/status") return json(200, { user: "fixture" });
  if (req.method === "GET" && url.pathname === "/api/v1/fs/ls") return json(200, []);
  if (req.method === "GET" && url.pathname === "/api/v1/content/read") return json(200, "# isolated profile");
  if (req.method === "POST" && url.pathname === "/api/v1/search/search") return json(200, { rendered: "isolated recall", entries: [], stats: {} });
  if (req.method === "POST" && /\/sessions\/[^/]+\/messages(?:\/batch)?$/.test(url.pathname)) return json(200, { message_id: `message-${requests.length}` });
  if (req.method === "PATCH" && /\/sessions\/[^/]+\/config$/.test(url.pathname)) return json(200, body ?? {});
  if (req.method === "POST" && /\/sessions\/[^/]+\/commit$/.test(url.pathname)) return json(200, { status: "committed" });
  return json(500, {});
});
await new Promise(done => server.listen(0, "127.0.0.1", done));
const endpoint = `http://127.0.0.1:${server.address().port}`;
const networkFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
  assert.equal(url.origin, endpoint, "all network must target the fixture server");
  return networkFetch(input, { ...init, redirect: "error" });
};

await mkdir(process.env.OPENVIKING_HOME, { recursive: true });
await writeFile(process.env.OPENVIKING_CLI_CONFIG_FILE, JSON.stringify({ url: endpoint, api_key: "fixture-key" }));
await writeFile(process.env.OPENVIKING_CONFIG_FILE, "{}");
const preferencesPath = join(process.env.DSH_HOME, "plugin-data", "dsh-openviking-manager", "preferences.json");
await mkdir(join(process.env.DSH_HOME, "plugin-data", "dsh-openviking-manager"), { recursive: true });
await writeFile(preferencesPath, JSON.stringify({ sessionModes: {}, subagentMode: "full", automationMode: "full", mcpTools: "no-remember" }));

const cordis = await import(pathToFileURL(join(repo, "node_modules/cordis-4-2-1/lib/index.js")).href);
const { Context } = cordis;
const official = await import(pathToFileURL(join(repo, "node_modules/@openviking/dsh-memory-plugin/index.mjs")).href);
const { default: flowHost } = await import(pathToFileURL(join(repo, "node_modules/@openviking/dsh-memory-plugin/host.mjs")).href);
const hostReadBeforeManager = flowHost.read;
let hostReadReplaced = false;
const manager = await import(pathToFileURL(join(repo, "lib/index.js")).href);
const { restartOfficialOpenViking } = await import(pathToFileURL(join(repo, "lib/openviking-restart.js")).href);
const { getSessionGateStatus } = await import(pathToFileURL(join(repo, "lib/session-gate-status.js")).href);
const { setOpenVikingEnabled, isSessionOpenVikingEnabled, isOpenVikingEnabledForActiveStep } = await import(pathToFileURL(join(repo, "lib/session-toggle.js")).href);

const routes = new Map();
const agents = [];
const sessions = new Map();
const rootGuards = [];
const tools = {
  getAll: () => [],
  guard(fn) {
    rootGuards.push(fn);
    return () => { const index = rootGuards.indexOf(fn); if (index >= 0) rootGuards.splice(index, 1); };
  },
  restrict: () => () => {},
};
const webServer = {
  register(route) { routes.set(route.path, route.handler); return () => routes.delete(route.path); },
  getOrigin: () => endpoint,
};
const app = new Context();
const fixtureServices = { name: "fixture-services", apply(ctx) {
  ctx.provide("agents", { list: () => agents });
  ctx.provide("sessions", sessions);
  ctx.provide("tools", tools);
  ctx.provide("webServer", webServer);
} };
const providers = app.plugin(fixtureServices);
await providers;
const officialFiber = app.plugin(official, { endpoint, apiKey: "fixture-key", mcpEnabled: false, autoCapture: true, autoRecall: true, workspacePeer: false, peerSource: "none", skillCatalog: false, recallCompress: "off", recallQueryExpansion: "off", recallLedger: false, timeoutMs: 3000 });
await officialFiber;
const managerFiber = app.plugin(manager);
await managerFiber;

function makeAgent(id, header = {}) {
  const session = { id, header: { cwd: process.cwd(), ...header }, ownEvents: () => [] };
  sessions.set(id, session);
  const agentRestrictions = [];
  const agentGuards = [];
  const agentTools = {
    getAll: () => [],
    restrict(filter) {
      agentRestrictions.push(filter);
      return () => { const index = agentRestrictions.indexOf(filter); if (index >= 0) agentRestrictions.splice(index, 1); };
    },
    guard(fn) {
      agentGuards.push(fn);
      return () => { const index = agentGuards.indexOf(fn); if (index >= 0) agentGuards.splice(index, 1); };
    },
  };
  const effects = [];
  const agent = {
    id, session, status: "idle", injections: [], restrictions: agentRestrictions, guards: agentGuards, disposeEffects: effects,
    ctx: { tools: agentTools, effect(setup) {
      let disposed = false;
      let cleanup;
      const dispose = () => {
        if (disposed) return;
        disposed = true;
        const index = effects.indexOf(dispose);
        if (index >= 0) effects.splice(index, 1);
        return typeof cleanup === "function" ? cleanup() : undefined;
      };
      cleanup = setup();
      if (!disposed) effects.push(dispose);
      return dispose;
    } },
    inject(value) { this.injections.push(value); },
  };
  agents.push(agent);
  return agent;
}
async function disposeAgent(agent) {
  const pending = [];
  for (const dispose of [...agent.disposeEffects].reverse()) pending.push(dispose());
  await Promise.all(pending);
  await serial("agent/disposed", { agent });
}
async function serial(event, ...args) { return app.serial(event, ...args); }
async function enterStep(agent, turn = 1, promptText = `fixture prompt ${agent.id}`) {
  const decision = await app.waterfall("agent/pre-step", {
    agent,
    signal: new AbortController().signal,
    turn,
    step: 1,
  }, () => ({
    kind: "enter",
    startsRequestSeries: true,
    messages: [{ id: `prompt-${agent.id}-${turn}`, source: { kind: "user" }, role: "user", content: [{ type: "text", text: promptText }] }],
  }));
  assert.equal(decision.kind, "enter");
  assert.equal(isOpenVikingEnabledForActiveStep(agent.id), true, `the real pre-step waterfall must snapshot ${agent.id} as full`);
  return decision;
}
function officialService() {
  const fibers = [...app.registry.get(official).fibers];
  const provision = fibers.flatMap(fiber => [...(fiber.provisions ?? [])]).find(item => item.name === "openvikingMemory");
  assert.ok(provision, "the active official fiber must provide openvikingMemory");
  return provision.value;
}
async function callRoute(path, method, body) {
  const handler = routes.get(path);
  assert.ok(handler, `route ${path} is registered`);
  const chunks = [];
  const response = {
    statusCode: 200,
    setHeader() {},
    writeHead(status) { this.statusCode = status; },
    end(value) { chunks.push(value ?? ""); this.finished = true; },
  };
  const request = {
    method,
    url: path,
    headers: { host: "127.0.0.1" },
    on(event, fn) {
      if (event === "data" && body !== undefined) fn(Buffer.from(JSON.stringify(body)));
      if (event === "end") fn();
    },
    once(event, fn) { this.on(event, fn); },
    async *[Symbol.asyncIterator]() {
      if (body !== undefined) yield Buffer.from(JSON.stringify(body));
    },
  };
  await handler(request, response);
  await new Promise((resolve, reject) => {
    if (response.finished) return resolve();
    response.end = value => { chunks.push(value ?? ""); response.finished = true; resolve(); };
    const timer = setTimeout(() => reject(new Error(`route ${path} did not finish`)), 5000);
    timer.unref?.();
  });
  return { status: response.statusCode, body: JSON.parse(chunks.join("")) };
}
function countWrites() { return requests.filter(item => /\/sessions\/[^/]+\/(messages|messages\/batch|commit|config)$/.test(item.path)).length; }
function countCommits() { return requests.filter(item => /\/sessions\/[^/]+\/commit$/.test(item.path)).length; }

try {
  if (scenario === "restart-no-commit") {
    const parent = makeAgent("restart-parent");
    const fork = makeAgent("restart-fork", { origin: "side", parentSession: parent.id });
    await serial("session/created", parent.session);
    await serial("session/created", fork.session);
    await serial("agent/created", { agent: parent, source: "new" });
    await serial("agent/created", { agent: fork, source: "new" });
    await enterStep(parent);
    await enterStep(fork);
    await serial("session/event", fork.session, { type: "user/message", data: { role: "user", content: [{ type: "text", text: "capture before parent off" }] } });
    await serial("session/flush", fork.session);
    assert.ok(requests.some(item => /\/messages(?:\/batch)?$/.test(item.path)), "capture must reach the isolated service before restart");
    await callRoute("/plugins/dsh-openviking-manager/api/session-toggle", "PUT", { sessionId: parent.id, mode: "off" });
    const before = countCommits();
    assert.equal(getSessionGateStatus().kind, "policy");
    const policyBeforeRestart = [...app.registry.get(official).fibers][0].provisions;
    const serviceBeforeRestart = [...policyBeforeRestart].find(item => item.name === "openvikingMemory")?.value;
    assert.equal(serviceBeforeRestart?.getSessionPolicy(fork.id, fork.session), "off");
    const restart = await restartOfficialOpenViking(app);
    assert.equal(restart.restarted, true);
    assert.equal(countCommits(), before, "Fiber.restart must not create a new commit");
  } else if (scenario === "read-replaced") {
    const status = getSessionGateStatus();
    assert.equal(status.available, true);
    assert.equal(status.kind, "policy");
    const live = makeAgent("replaced-live");
    await serial("session/created", live.session);
    await enterStep(live);
    setOpenVikingEnabled(live.id, false);
    assert.equal(isSessionOpenVikingEnabled(live.id), false);
    assert.equal(isOpenVikingEnabledForActiveStep(live.id), true);
    assert.equal(typeof flowHost.read, "function");
    assert.notEqual(flowHost.read, hostReadBeforeManager, "manager must have installed the flow gate");
    const managerStatus = getSessionGateStatus();
    assert.equal(managerStatus.available, true);
    flowHost.read = () => ({ });
    hostReadReplaced = true;
    const unavailable = getSessionGateStatus();
    assert.equal(unavailable.available, false);
    assert.equal(unavailable.kind, "unavailable");
    assert.equal(unavailable.reason, "adapter-replaced");
    const response = await callRoute("/plugins/dsh-openviking-manager/api/session-toggle", "PUT", { sessionId: live.id, mode: "off" });
    assert.equal(response.status, 409, JSON.stringify(response.body));
    const saved = JSON.parse(await readFile(preferencesPath, "utf8"));
    assert.equal(saved.sessionModes?.[live.id], undefined);
  } else if (scenario === "parent-broadcast") {
    const parent = makeAgent("broadcast-parent");
    const fork = makeAgent("broadcast-fork", { origin: "side", parentSession: parent.id });
    const sub = makeAgent("broadcast-sub", { origin: "subagent", parentSession: parent.id });
    await serial("session/created", parent.session);
    await serial("session/created", fork.session);
    await serial("session/created", sub.session);
    await serial("agent/created", { agent: parent, source: "new" });
    await serial("agent/created", { agent: fork, source: "new" });
    await serial("agent/created", { agent: sub, source: "new" });
    await enterStep(parent);
    await enterStep(fork);
    await enterStep(sub);
    assert.equal(getSessionGateStatus().kind, "policy");
    const policy = officialService();
    let changes = 0;
    const stopObserving = policy.onPolicyChange(() => { changes += 1; });
    try {
      const result = await callRoute("/plugins/dsh-openviking-manager/api/session-toggle", "PUT", { sessionId: parent.id, mode: "off" });
      assert.equal(result.status, 200, JSON.stringify(result.body));
      assert.ok(changes > 0, "official policy change must notify live agents");
      assert.equal(policy.getSessionPolicy(fork.id, fork.session), "off");
      assert.equal(policy.getSessionPolicy(sub.id, sub.session), "off");
      assert.ok(fork.restrictions.some(filter => filter.deny.some(name => name.startsWith("mcp__openviking__"))), "fork tool restrictions must be installed");
      const skillGuard = fork.guards.map(fn => fn({ name: "skill", arguments: { name: "openviking-memory" }, agent: fork })).find(Boolean);
      assert.match(skillGuard?.reason ?? "", /OpenViking skill/);
      const mcpGuard = fork.guards.map(fn => fn({ name: "mcp__openviking__search", arguments: {}, agent: fork })).find(Boolean);
      assert.match(mcpGuard?.reason ?? "", /all OpenViking tools are disabled/);
    } finally { stopObserving(); }
  } else if (scenario === "policy-lifecycle") {
    const parent = makeAgent("lifecycle-parent");
    const fork = makeAgent("lifecycle-fork", { origin: "side", parentSession: parent.id });
    await serial("session/created", parent.session);
    await serial("session/created", fork.session);
    await serial("agent/created", { agent: parent, source: "new" });
    await serial("agent/created", { agent: fork, source: "new" });
    await enterStep(parent);
    await enterStep(fork);
    const service = officialService();
    const result = await callRoute("/plugins/dsh-openviking-manager/api/session-toggle", "PUT", { sessionId: parent.id, mode: "off" });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(service.getSessionPolicy(fork.id, fork.session), "off");

    app.registry.delete(manager);
    await managerFiber;
    assert.equal(app.registry.get(manager), undefined);
    assert.equal(officialService(), service, "official policy survives manager retirement");
    assert.equal(service.getSessionPolicy(fork.id, fork.session), "normal", "manager retirement must unregister its resolver");

    const remountedManager = app.plugin(manager);
    await remountedManager;
    for (let attempt = 0; attempt < 100 && officialService().getSessionPolicy(fork.id, fork.session) !== "off"; attempt += 1) {
      await new Promise(done => setImmediate(done));
    }
    assert.equal(service, officialService(), "remount must bind the still-live official service");
    assert.equal(service.getSessionPolicy(fork.id, fork.session), "off", "remount must re-register the persisted parent policy");

    const retainedOfficial = [...app.registry.get(official).fibers];
    app.registry.delete(manager);
    app.registry.delete(official);
    await Promise.all(retainedOfficial.map(fiber => fiber.await()));
    assert.equal(app.registry.get(manager), undefined);
    assert.equal(app.registry.get(official), undefined);
    assert.equal(app.reflect.get("openvikingMemory", false), undefined, "disposing official must retract the old service");
  } else if (scenario === "read-only") {
    const messageWrites = () => requests.filter(item => /\/sessions\/[^/]+\/messages(?:\/batch)?$/.test(item.path)).length;
    const searches = () => requests.filter(item => item.path === "/api/v1/search/search").length;
    const denyReason = value => typeof value === "string" ? value : value?.reason;
    const reader = makeAgent("read-only-reader");
    await serial("session/created", reader.session);
    await serial("agent/created", { agent: reader, source: "new" });
    await enterStep(reader, 1);
    const messagesBefore = messageWrites();
    await serial("session/event", reader.session, {
      type: "user/message", data: { role: "user", content: [{ type: "text", text: "capture while full" }] },
    });
    await serial("session/flush", reader.session);
    assert.ok(messageWrites() > messagesBefore, "a full step captures through the official flow");

    const readOnly = await callRoute("/plugins/dsh-openviking-manager/api/session-toggle", "PUT", { sessionId: reader.id, mode: "read-only" });
    assert.equal(readOnly.status, 200, JSON.stringify(readOnly.body));
    assert.equal(readOnly.body.value.mode, "read-only");
    assert.deepEqual(readOnly.body.value.modes, ["full", "read-only", "off"]);
    const policy = officialService();
    assert.equal(policy.getSessionPolicy(reader.id, reader.session), "normal",
      "the current full step keeps its snapshot while live switches to read-only");
    assert.equal(rootGuards.map(fn => fn({ name: "mcp__openviking__write", arguments: {}, agent: reader })).find(Boolean), undefined,
      "the active full step still allows writes");
    const messagesAfterSwitch = messageWrites();
    await serial("session/event", reader.session, {
      type: "user/message", data: { role: "user", content: [{ type: "text", text: "finish the active full step" }] },
    });
    await serial("session/flush", reader.session);
    assert.ok(messageWrites() > messagesAfterSwitch, "snapshot capture continues to the end of its step");

    await serial("session/event", reader.session, { type: "turn/end" });
    assert.equal(policy.getSessionPolicy(reader.id, reader.session), "read-only");
    assert.ok(reader.restrictions.some(filter => filter.deny?.includes("mcp__openviking__write")),
      "official read-only installs its native write-tool restriction");
    const managerDeny = rootGuards.map(fn => fn({ name: "mcp__openviking__write", arguments: {}, agent: reader })).find(Boolean);
    assert.match(denyReason(managerDeny) ?? "", /read-only/i, "the manager fallback guard agrees");
    assert.equal(rootGuards.map(fn => fn({ name: "mcp__openviking__search", arguments: {}, agent: reader })).find(Boolean), undefined,
      "manager read-only keeps search");
    const officialDeny = reader.guards.map(fn => fn({ name: "mcp__openviking__write", arguments: {}, agent: reader })).find(Boolean);
    assert.match(denyReason(officialDeny) ?? "", /read-only/i, "the official guard denies writes");

    const searchesBefore = searches();
    const decision = await enterStep(reader, 2, "read-only recall prompt");
    assert.ok(searches() > searchesBefore, "read-only keeps automatic recall reads");
    assert.ok(decision.messages.length > 1, "recall context still reaches the model");
    const writesBeforeReadOnlyCapture = countWrites();
    const messagesBeforeReadOnlyCapture = messageWrites();
    await serial("session/event", reader.session, {
      type: "user/message", data: { role: "user", content: [{ type: "text", text: "must not be captured" }] },
    });
    await serial("session/flush", reader.session);
    assert.equal(messageWrites(), messagesBeforeReadOnlyCapture, "read-only blocks capture messages");
    assert.equal(countWrites(), writesBeforeReadOnlyCapture, "read-only blocks capture and commit writes");
    await serial("session/event", reader.session, { type: "compaction/start" });
    assert.equal(countWrites(), writesBeforeReadOnlyCapture, "read-only compaction stays read-only");
    await disposeAgent(reader);
    await serial("session/flush", reader.session);
    assert.equal(countWrites(), writesBeforeReadOnlyCapture, "read-only session end must not write or commit");
  } else if (scenario === "read-only-to-full") {
    const messageWrites = () => requests.filter(item => /\/sessions\/[^/]+\/messages(?:\/batch)?$/.test(item.path)).length;
    const searches = () => requests.filter(item => item.path === "/api/v1/search/search").length;
    const reader = makeAgent("read-only-to-full");
    await serial("session/created", reader.session);
    await serial("agent/created", { agent: reader, source: "new" });
    await enterStep(reader, 1);
    const policy = officialService();
    const writesBeforeFull = messageWrites();
    await serial("session/event", reader.session, {
      type: "user/message", data: { role: "user", content: [{ type: "text", text: "capture while full" }] },
    });
    await serial("session/flush", reader.session);
    assert.ok(messageWrites() > writesBeforeFull, "the full first step captures before the mode switch");

    const readOnly = await callRoute("/plugins/dsh-openviking-manager/api/session-toggle", "PUT", { sessionId: reader.id, mode: "read-only" });
    assert.equal(readOnly.status, 200, JSON.stringify(readOnly.body));
    assert.equal(policy.getSessionPolicy(reader.id, reader.session), "normal",
      "the active full step keeps its snapshot while the live choice becomes read-only");
    await serial("session/event", reader.session, { type: "turn/end" });
    assert.equal(policy.getSessionPolicy(reader.id, reader.session), "read-only");

    const searchesBefore = searches();
    await enterStep(reader, 2, "read-only step before switching back");
    assert.ok(searches() > searchesBefore, "the read-only step still performs automatic recall reads");

    const full = await callRoute("/plugins/dsh-openviking-manager/api/session-toggle", "PUT", { sessionId: reader.id, mode: "full" });
    assert.equal(full.status, 200, JSON.stringify(full.body));
    assert.equal(full.body.value.mode, "full", "the live choice is immediately full");
    assert.equal(policy.getSessionPolicy(reader.id, reader.session), "normal",
      "official policy is normal while its active step is still read-only");
    assert.equal(isOpenVikingEnabledForActiveStep(reader.id), true);
    const deniedWrite = rootGuards.map(fn => fn({ name: "mcp__openviking__write", arguments: {}, agent: reader })).find(Boolean);
    assert.match(typeof deniedWrite === "string" ? deniedWrite : deniedWrite?.reason ?? "", /read-only/i,
      "the manager guard enforces the active read-only step even though live is full");
    assert.equal(rootGuards.map(fn => fn({ name: "mcp__openviking__search", arguments: {}, agent: reader })).find(Boolean), undefined,
      "search remains readable during the read-only step");

    const writesAtSwitch = messageWrites();
    await serial("session/event", reader.session, {
      type: "user/message", data: { role: "user", content: [{ type: "text", text: "must not capture in the active step" }] },
    });
    await serial("session/flush", reader.session);
    assert.equal(messageWrites(), writesAtSwitch, "capture must stay blocked until turn end clears the read-only step");
    await serial("session/event", reader.session, { type: "compaction/start" });
    assert.equal(messageWrites(), writesAtSwitch, "compaction stays blocked in the active read-only step");

    await serial("session/event", reader.session, { type: "turn/end" });
    await enterStep(reader, 3, "full step after the read-only snapshot ends");
    const writesAfterEnd = messageWrites();
    await serial("session/event", reader.session, {
      type: "user/message", data: { role: "user", content: [{ type: "text", text: "capture resumes after the snapshot ends" }] },
    });
    await serial("session/flush", reader.session);
    assert.ok(messageWrites() > writesAfterEnd, "capture resumes only after the read-only step ends");
    const commitsBeforeDispose = countCommits();
    await disposeAgent(reader);
    await serial("session/flush", reader.session);
    assert.ok(countCommits() > commitsBeforeDispose, "session end commits again after the read-only step ends");
  } else if (scenario === "read-only-policy-conflict") {
    const modeWrites = () => requests.filter(item => /\/sessions\/[^/]+\/(messages(?:\/batch)?|commit|config)$/.test(item.path)).length;
    const searches = () => requests.filter(item => item.path === "/api/v1/search/search").length;
    const reader = makeAgent("read-only-conflict");
    await serial("session/created", reader.session);
    await serial("agent/created", { agent: reader, source: "new" });
    await enterStep(reader, 1);
    const policy = officialService();
    assert.equal(policy.getSessionPolicy(reader.id, reader.session), "normal", "no override before the switch");
    const updated = await callRoute("/plugins/dsh-openviking-manager/api/session-toggle", "PUT", { sessionId: reader.id, mode: "read-only" });
    assert.equal(updated.status, 200, JSON.stringify(updated.body));
    assert.equal(updated.body.value.mode, "read-only");
    assert.equal(policy.getSessionPolicy(reader.id, reader.session), "normal",
      "the active full step keeps its own snapshot after the live switch");
    assert.equal(isSessionOpenVikingEnabled(reader.id), true);
    await serial("session/event", reader.session, { type: "turn/end" });
    assert.equal(policy.getSessionPolicy(reader.id, reader.session), "read-only", "live and the next step agree after the switch");
    assert.equal(policy.setSessionPolicy(reader.id, "normal"), "normal", "another policy consumer widens the shared runtime override");
    assert.equal(policy.getSessionPolicy(reader.id, reader.session), "normal", "official effective policy is now wider than manager admission");
    await enterStep(reader, 2, "read-only conflict recall");
    assert.equal(isOpenVikingEnabledForActiveStep(reader.id), true, "flow admission is read-only, not off");
    const denied = rootGuards.map(fn => fn({ name: "mcp__openviking__write", arguments: {}, agent: reader,
      definition: { annotations: { readOnlyHint: false } } })).find(Boolean);
    assert.match(typeof denied === "string" ? denied : denied?.reason ?? "", /read-only/i,
      "the manager fallback guard denies write tools while the shared official policy is wider");
    const invoked = rootGuards.map(fn => fn({ name: "mcp__openviking__invoke_mcp_tool", arguments: {}, agent: reader,
      definition: { annotations: { readOnlyHint: true } } })).find(Boolean);
    assert.match(typeof invoked === "string" ? invoked : invoked?.reason ?? "", /read-only/i,
      "the generic proxy is denied regardless of its annotation");
    const before = modeWrites();
    await serial("session/event", reader.session, {
      type: "user/message", data: { role: "user", content: [{ type: "text", text: "capture must stay blocked under conflict" }] },
    });
    await serial("session/flush", reader.session);
    assert.equal(modeWrites(), before, "capture must not write when both policy paths are bypassed by a wider override");
    await serial("session/event", reader.session, { type: "compaction/start" });
    assert.equal(modeWrites(), before, "compaction must not write under a wider override");
    // The agent's effect cleanup is the real official session-end path (the
    // official flow owns it; there is no public session/dispose event call).
    // No shared override can reopen that write while the manager is read-only.
    await disposeAgent(reader);
    await serial("session/flush", reader.session);
    assert.equal(modeWrites(), before, "dispose must not commit or configure under read-only conflict");

    // A fresh read-only session whose shared override is wider before startup:
    // the manager gate, not the official policy, must skip native startup.
    const fresh = makeAgent("read-only-conflict-start");
    const modeBeforeFresh = await callRoute("/plugins/dsh-openviking-manager/api/session-toggle", "PUT", { sessionId: fresh.id, mode: "read-only" });
    assert.equal(modeBeforeFresh.status, 200, JSON.stringify(modeBeforeFresh.body));
    assert.equal(policy.getSessionPolicy(fresh.id, fresh.session), "read-only");
    assert.equal(policy.setSessionPolicy(fresh.id, "normal"), "normal");
    assert.equal(policy.getSessionPolicy(fresh.id, fresh.session), "normal");
    await serial("session/created", fresh.session);
    const requestsBeforeStart = requests.length;
    await serial("agent/created", { agent: fresh, source: "new" });
    assert.equal(requests.length, requestsBeforeStart, "read-only startup must be skipped before native replay or profile reads");
    const searchesBeforeConflictPrompt = searches();
    await enterStep(fresh, 1, "read-only conflict startup follow-up");
    assert.ok(searches() > searchesBeforeConflictPrompt, "the skipped startup refreshes through the next read-only prompt recall");
    const beforeFreshDispose = modeWrites();
    await disposeAgent(fresh);
    await serial("session/flush", fresh.session);
    assert.equal(modeWrites(), beforeFreshDispose, "the conflict session end must not write either");
  } else {
    throw new Error(`unknown scenario ${scenario}`);
  }
  process.stdout.write(JSON.stringify({ scenario, requests: requests.length, writes: countWrites(), commits: countCommits(), status: getSessionGateStatus(), ...(scenario === "read-only-policy-conflict" ? { sharedOverride: officialService().getPolicySnapshot().overrides["read-only-conflict"] } : {}) }));
} finally {
  const runtimes = [manager, official].map(plugin => app.registry.get(plugin));
  const fibers = runtimes.flatMap(runtime => [...(runtime?.fibers ?? [])]);
  try {
    app.registry.delete(manager);
    app.registry.delete(official);
    app.registry.delete(fixtureServices);
    await Promise.all(fibers.map(fiber => fiber.await()));
    await Promise.all([providers, managerFiber, officialFiber]);
  } finally {
    if (hostReadReplaced) {
      assert.notEqual(flowHost.read, hostReadBeforeManager, "the fixture check must observe the replaced read");
      flowHost.read = hostReadBeforeManager;
    }
    server.closeAllConnections();
    await new Promise(done => server.close(done));
  }
  assert.equal(flowHost.read, hostReadBeforeManager, "the official flow host.read adapter must be restored");
}
