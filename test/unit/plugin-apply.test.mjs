import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { apply } from "../../lib/index.js";
import { resolvedOpenVikingAdapter } from "../../lib/openviking-gate.js";
import { getSessionGateStatus } from "../../lib/session-gate-status.js";
import { setOpenVikingEnabled } from "../../lib/session-toggle.js";

// apply() reads the plugin's own preferences synchronously for the tool guard;
// keep that read away from the developer's real $DSH_HOME.
const dshHome = mkdtempSync(join(tmpdir(), "dsh-ovm-apply-"));
process.env.DSH_HOME = dshHome;

function openVikingMessage() {
  return { source: { kind: "plugin", plugin: "openviking-memory" } };
}

function createHost() {
  const cleanups = [];
  const handlers = new Map();
  const routes = [];
  const injections = [];
  let guard;
  const host = {
    webServer: {
      register(route) {
        routes.push(route);
        return () => routes.splice(routes.indexOf(route), 1);
      },
    },
    effect(setup) {
      const cleanup = setup();
      if (typeof cleanup === "function") cleanups.push(cleanup);
    },
    on(event, listener) {
      handlers.set(event, listener);
      return () => handlers.delete(event);
    },
    tools: {
      guard(listener) {
        guard = listener;
        return () => {
          guard = undefined;
        };
      },
    },
    inject(deps, callback) {
      const entry = { deps, callback, active: false, cleanup: undefined };
      injections.push(entry);
      return {
        dispose() {
          if (!entry.active) return;
          entry.active = false;
          const cleanup = entry.cleanup;
          entry.cleanup = undefined;
          if (typeof cleanup === "function") cleanup();
        },
      };
    },
  };
  return {
    host, handlers, routes, injections,
    guard: () => guard,
    activateService(name, service) {
      const entry = injections.find(candidate => candidate.deps.includes(name));
      assert.ok(entry, `no injection registered for ${name}`);
      entry.active = true;
      entry.cleanup = entry.callback({ reflect: { get: key => (key === name ? service : undefined) } });
      return entry;
    },
    dispose: () => cleanups.reverse().forEach((cleanup) => cleanup()),
  };
}

function policyService() {
  const resolvers = new Set();
  const calls = [];
  let overrides = new Map();
  const service = {
    calls,
    resolvers,
    registrations: 0,
    registerPolicyResolver(resolver) {
      resolvers.add(resolver);
      this.registrations += 1;
      calls.push(["register"]);
      return () => { resolvers.delete(resolver); calls.push(["unregister"]); };
    },
    setSessionPolicy(id, mode) {
      overrides.set(id, mode);
      calls.push(["set", id, mode]);
    },
    clearSessionPolicy(id) {
      overrides.delete(id);
      calls.push(["clear", id]);
    },
    getSessionPolicy(id, session) {
      if (overrides.has(id)) return overrides.get(id);
      const rank = { normal: 0, "read-only": 1, off: 2 };
      let mode = "normal";
      for (const resolver of resolvers) {
        const result = resolver(id, session);
        if (rank[result] > rank[mode]) mode = result;
      }
      return mode;
    },
  };
  return service;
}

test("the installed official adapter is resolvable; missing peers must fail", () => {
  assert.equal(resolvedOpenVikingAdapter.kind, "flow");
  assert.equal(typeof resolvedOpenVikingAdapter.host.read, "function");
});

test("the mounted local report loses coverage when the official observer loses ownership", async t => {
  const fixture = createHost();
  const runtime = { name: "openviking-memory", fibers: [{ state: 2 }] };
  fixture.host.registry = { get: key => key === resolvedOpenVikingAdapter.plugin ? runtime : undefined, forEach: visit => visit(runtime) };
  const flowHost = resolvedOpenVikingAdapter.host;
  const previous = flowHost.observe;
  apply(fixture.host);
  t.after(() => { fixture.dispose(); if (previous === undefined) delete flowHost.observe; else flowHost.observe = previous; });
  const route = fixture.routes.find(candidate => candidate.path.endsWith("/work-proof"));
  const server = createServer(route.handler);
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const read = async () => (await (await fetch(`http://127.0.0.1:${server.address().port}${route.path}`)).json()).value;
  const first = await read();
  assert.equal(first.capabilities.capture, true);
  assert.equal(first.totals.toolDenied.value, 0);
  assert.match(fixture.guard()({ name: "mcp__openviking__remember", agent: { id: "local-a" } }), /disabled/i);
  assert.equal(fixture.guard()({ name: "mcp__other__search", agent: { id: "local-a" } }), undefined);
  flowHost.observe = () => {};
  const next = await read();
  assert.equal(next.capabilities.capture, false);
  assert.equal(next.totals.sent.state, "unavailable");
  assert.notEqual(next.totals.modeChanged.state, "unavailable");
  assert.equal(next.totals.toolDenied.value, 1);
  assert.equal(next.recent.find(event => event.metric === "toolDenied")?.stage, "tool");
});

test("commit tuning stays readable when the official entry mounts without a config block", async () => {
  const root = mkdtempSync(join(tmpdir(), "dsh-ovm-apply-commit-"));
  const configPath = join(root, "ovcli.conf");
  writeFileSync(configPath, JSON.stringify({ plugin: { dsh: {} } }), { mode: 0o600 });
  const previous = {
    OPENVIKING_CLI_CONFIG_FILE: process.env.OPENVIKING_CLI_CONFIG_FILE,
    OPENVIKING_CONFIG_FILE: process.env.OPENVIKING_CONFIG_FILE,
  };
  process.env.OPENVIKING_CLI_CONFIG_FILE = configPath;
  process.env.OPENVIKING_CONFIG_FILE = join(root, "ov.conf");
  // The real profile mounts the official plugin from its bundle patch, which
  // declares no `config:` block, so Cordis keeps the raw entry config as
  // undefined. That must read as an empty host layer, not as "not mounted".
  const runtime = { name: "openviking-memory", fibers: [{ state: 2, config: undefined }] };
  const fixture = createHost();
  fixture.host.registry = {
    get: key => (key === resolvedOpenVikingAdapter.plugin ? runtime : undefined),
    forEach: visit => visit(runtime),
  };
  let server;
  try {
    apply(fixture.host);
    const route = fixture.routes.find(candidate => candidate.path === "/plugins/dsh-openviking-manager/api/commit-tuning");
    assert.ok(route, "the commit tuning route is registered");
    server = createServer((req, res) => route.handler(req, res));
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const response = await fetch(`http://127.0.0.1:${server.address().port}${route.path}`);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.value.kind, "ready", "an absent config block is an empty host layer");
    assert.equal(body.value.knobs.commitTokenThreshold.value, 100000);
  } finally {
    if (server) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
    fixture.dispose();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  }
});

test("an unavailable session gate logs one bounded reason with the official version", () => {
  const logs = [];
  const fixture = createHost();
  fixture.host.logger = { warn: (...args) => logs.push(args) };
  // Registry identity resolves, but a second same-named runtime claims the
  // slot: module-mismatch is a status-only failure with a resolvable package.
  const live = { name: "manager-fixture" };
  const other = { name: "openviking-memory" };
  fixture.host.registry = {
    get: (key) => (key === resolvedOpenVikingAdapter.plugin ? live : undefined),
    forEach: (visit) => visit(other),
  };
  try {
    apply(fixture.host);
    const status = getSessionGateStatus();
    assert.deepEqual(status, { available: false, kind: "unavailable", reason: "module-mismatch" });
    assert.equal(logs.length, 1, "exactly one warning per install");
    const [message, reason, version] = logs[0];
    assert.match(message, /session toggle unavailable/);
    assert.equal(reason, "module-mismatch");
    const officialVersion = JSON.parse(readFileSync(fileURLToPath(new URL("../../node_modules/@openviking/dsh-memory-plugin/package.json", import.meta.url)), "utf8")).version;
    assert.equal(version, officialVersion, "the resolved official version, not a path or import error");
    assert.ok(!logs.flat().some((part) => String(part).includes("node_modules")), "no package paths in logs");
    getSessionGateStatus();
    assert.equal(logs.length, 1, "later status reads stay silent");
  } finally {
    fixture.dispose();
  }
});

test("apply gates real Agent.id for pre-step injection and monotonic MCP guard", async () => {
  const id = "apply-disabled-agent";
  setOpenVikingEnabled(id, false);
  const fixture = createHost();
  try {
    apply(fixture.host);
    const preStep = fixture.handlers.get("agent/pre-step");
    assert.equal(typeof preStep, "function");
    const decision = await preStep(
      { agent: { id, session: { id } }, turn: 1, step: 1 },
      async () => ({ kind: "enter", messages: [{ source: { kind: "user" } }, openVikingMessage()] }),
    );
    assert.deepEqual(decision.messages, [{ source: { kind: "user" } }]);

    const guard = fixture.guard();
    assert.equal(typeof guard, "function");
    assert.match(guard({ name: "mcp__openviking__search", agent: { id } }), /disabled/i);
    assert.equal(guard({ name: "mcp__other__search", agent: { id } }), undefined);
  } finally {
    fixture.dispose();
    setOpenVikingEnabled(id, true);
  }
});

test("the default, with no preference file, blocks and hides remember", () => {
  const id = "apply-remember-default";
  setOpenVikingEnabled(id, true);
  const preferencesPath = join(dshHome, "plugin-data", "dsh-openviking-manager", "preferences.json");
  rmSync(preferencesPath, { force: true });
  const fixture = createHost();
  const filters = [];
  const agent = {
    id,
    ctx: {
      tools: {
        restrict(filter) {
          filters.push(filter);
          return () => {};
        },
      },
    },
  };
  try {
    apply(fixture.host);
    fixture.handlers.get("agent/created")({ agent });
    assert.deepEqual(filters, [{ deny: ["mcp__openviking__remember"] }]);
    assert.match(fixture.guard()({ name: "mcp__openviking__remember", agent: { id } }), /Explicit OpenViking memory writes are disabled/);
  } finally {
    fixture.dispose();
    setOpenVikingEnabled(id, true);
    rmSync(preferencesPath, { force: true });
  }
});

test("an explicit allow preference keeps the tool available", () => {
  const id = "apply-remember-allowed";
  setOpenVikingEnabled(id, true);
  const preferencesPath = join(dshHome, "plugin-data", "dsh-openviking-manager", "preferences.json");
  mkdirSync(dirname(preferencesPath), { recursive: true });
  writeFileSync(preferencesPath, JSON.stringify({ disableMcpRemember: false }), "utf8");
  const fixture = createHost();
  const filters = [];
  const agent = {
    id,
    ctx: {
      tools: {
        restrict(filter) {
          filters.push(filter);
          return () => {};
        },
      },
    },
  };
  try {
    apply(fixture.host);
    fixture.handlers.get("agent/created")({ agent });
    assert.equal(filters.length, 0);
    assert.equal(fixture.guard()({ name: "mcp__openviking__remember", agent: { id } }), undefined);
  } finally {
    fixture.dispose();
    setOpenVikingEnabled(id, true);
    rmSync(preferencesPath, { force: true });
  }
});

test("the persisted MCP remember policy reaches the tool guard", () => {
  const id = "apply-remember-policy";
  setOpenVikingEnabled(id, true);
  const preferencesPath = join(dshHome, "plugin-data", "dsh-openviking-manager", "preferences.json");
  mkdirSync(dirname(preferencesPath), { recursive: true });
  writeFileSync(preferencesPath, JSON.stringify({ disableMcpRemember: true }), "utf8");
  const fixture = createHost();
  try {
    apply(fixture.host);
    const guard = fixture.guard();
    assert.match(guard({ name: "mcp__openviking__remember", agent: { id } }), /Explicit OpenViking memory writes are disabled/);
    assert.equal(guard({ name: "mcp__openviking__find", agent: { id } }), undefined);
  } finally {
    fixture.dispose();
    setOpenVikingEnabled(id, true);
    rmSync(preferencesPath, { force: true });
  }
});

test("the persisted remember policy hides the tool in every new session's schema", () => {
  const id = "apply-remember-restriction";
  setOpenVikingEnabled(id, true);
  const preferencesPath = join(dshHome, "plugin-data", "dsh-openviking-manager", "preferences.json");
  mkdirSync(dirname(preferencesPath), { recursive: true });
  writeFileSync(preferencesPath, JSON.stringify({ disableMcpRemember: true }), "utf8");
  const fixture = createHost();
  const filters = [];
  let lifted = 0;
  const agent = {
    id,
    ctx: {
      tools: {
        restrict(filter) {
          filters.push(filter);
          return () => {
            lifted += 1;
          };
        },
      },
    },
  };
  try {
    apply(fixture.host);
    fixture.handlers.get("agent/created")({ agent });
    assert.deepEqual(filters, [{ deny: ["mcp__openviking__remember"] }]);

    fixture.handlers.get("agent/created")({ agent });
    fixture.handlers.get("tools/change")();
    assert.equal(filters.length, 1, "a live restriction is not stacked");

    // The agent's scope owns the restriction layer; disposing the agent must
    // only forget the bookkeeping, never lift the layer a second time.
    fixture.handlers.get("agent/disposed")({ agent });
    assert.equal(lifted, 0);
  } finally {
    fixture.dispose();
    setOpenVikingEnabled(id, true);
    rmSync(preferencesPath, { force: true });
  }
});

test("the level is effective before the MCP client registers its tools", () => {
  const id = "apply-remember-before-mcp";
  setOpenVikingEnabled(id, true);
  const preferencesPath = join(dshHome, "plugin-data", "dsh-openviking-manager", "preferences.json");
  mkdirSync(dirname(preferencesPath), { recursive: true });
  writeFileSync(preferencesPath, JSON.stringify({ disableMcpRemember: true }), "utf8");
  const fixture = createHost();
  const filters = [];
  const agent = {
    id,
    ctx: {
      tools: {
        // `tools/list` has not come back yet: the deny still names `remember`.
        getAll: () => [],
        restrict(filter) {
          filters.push(filter);
          return () => {};
        },
      },
    },
  };
  try {
    apply(fixture.host);
    fixture.handlers.get("agent/created")({ agent });
    assert.deepEqual(filters, [{ deny: ["mcp__openviking__remember"] }]);

    // A later registration does not change the fixed deny set.
    fixture.handlers.get("tools/change")();
    assert.equal(filters.length, 1);
  } finally {
    fixture.dispose();
    setOpenVikingEnabled(id, true);
    rmSync(preferencesPath, { force: true });
  }
});

test("the off level covers MCP tools registered after the first snapshot", () => {
  const id = "apply-off-late-tool";
  setOpenVikingEnabled(id, true);
  const preferencesPath = join(dshHome, "plugin-data", "dsh-openviking-manager", "preferences.json");
  mkdirSync(dirname(preferencesPath), { recursive: true });
  writeFileSync(preferencesPath, JSON.stringify({ mcpTools: "off" }), "utf8");
  const fixture = createHost();
  const names = ["mcp__openviking__search"];
  const filters = [];
  let lifted = 0;
  const agent = {
    id,
    ctx: {
      tools: {
        getAll: () => names.map((name) => ({ name })),
        restrict(filter) {
          filters.push(filter);
          return () => {
            lifted += 1;
          };
        },
      },
    },
  };
  try {
    apply(fixture.host);
    fixture.handlers.get("agent/created")({ agent });
    assert.deepEqual(filters, [{ deny: ["mcp__openviking__search"] }]);

    // The MCP client announces another OpenViking tool. `off` has to replace
    // its layer, because the first snapshot could not name the new tool.
    names.push("mcp__openviking__remember");
    fixture.handlers.get("tools/change")();
    assert.equal(filters.length, 2);
    assert.deepEqual(
      [...filters[1].deny].sort(),
      ["mcp__openviking__remember", "mcp__openviking__search"],
    );
    assert.equal(lifted, 1, "the stale layer is lifted exactly once");

    fixture.handlers.get("tools/change")();
    assert.equal(filters.length, 2, "an unchanged deny set is not stacked");
    assert.equal(lifted, 1);
  } finally {
    fixture.dispose();
    setOpenVikingEnabled(id, true);
    rmSync(preferencesPath, { force: true });
  }
});

test("an agent without tools.restrict does not break later syncs", () => {
  const id = "apply-remember-no-restrict";
  setOpenVikingEnabled(id, true);
  const preferencesPath = join(dshHome, "plugin-data", "dsh-openviking-manager", "preferences.json");
  mkdirSync(dirname(preferencesPath), { recursive: true });
  writeFileSync(preferencesPath, JSON.stringify({ disableMcpRemember: true }), "utf8");
  const fixture = createHost();
  const filters = [];
  const tools = {};
  const agent = { id, ctx: { tools } };
  try {
    apply(fixture.host);
    assert.doesNotThrow(() => fixture.handlers.get("agent/created")({ agent }));

    // The live context later exposes the scoped tool service.
    tools.getAll = () => [{ name: "mcp__openviking__remember" }];
    tools.restrict = (filter) => {
      filters.push(filter);
      return () => {};
    };
    assert.doesNotThrow(() => fixture.handlers.get("tools/change")());
    assert.deepEqual(filters, [{ deny: ["mcp__openviking__remember"] }]);
  } finally {
    fixture.dispose();
    setOpenVikingEnabled(id, true);
    rmSync(preferencesPath, { force: true });
  }
});

test("a policy toggle affects the next pre-step rather than an active step", async () => {
  const id = "apply-step-snapshot";
  setOpenVikingEnabled(id, true);
  const fixture = createHost();
  try {
    apply(fixture.host);
    const preStep = fixture.handlers.get("agent/pre-step");
    const decision = await preStep(
      { agent: { id, session: { id } }, turn: 1, step: 1 },
      async () => {
        setOpenVikingEnabled(id, false);
        return { kind: "enter", messages: [openVikingMessage()] };
      },
    );
    assert.equal(decision.messages.length, 1);

    const next = await preStep(
      { agent: { id, session: { id } }, turn: 1, step: 2 },
      async () => ({ kind: "enter", messages: [openVikingMessage()] }),
    );
    assert.equal(next.messages.length, 0);
  } finally {
    fixture.dispose();
    setOpenVikingEnabled(id, true);
  }
});

test("the official policy service receives manager admission and becomes the gate", async () => {
  const id = "apply-policy-service";
  setOpenVikingEnabled(id, true);
  const fixture = createHost();
  const service = policyService();
  try {
    const officialFiber = { state: 2, provisions: new Set([{ name: "openvikingMemory", value: service }]) };
    const runtime = { name: "openviking-memory", fibers: new Set([officialFiber]) };
    fixture.host.registry = {
      get: key => (key === resolvedOpenVikingAdapter.plugin ? runtime : undefined),
      forEach: visit => visit(runtime),
    };
    apply(fixture.host);
    assert.ok(fixture.injections.some(entry => entry.deps.includes("openvikingMemory")));
    fixture.activateService("openvikingMemory", service);
    assert.deepEqual(getSessionGateStatus(), { available: true, kind: "policy" });
    const wrappedRead = resolvedOpenVikingAdapter.host.read;
    resolvedOpenVikingAdapter.host.read = () => ({});
    try {
      assert.deepEqual(getSessionGateStatus(), { available: false, kind: "unavailable", reason: "adapter-replaced" },
        "policy cannot claim availability when its event-sensitive flow fallback was replaced");
    } finally {
      resolvedOpenVikingAdapter.host.read = wrappedRead;
    }
    assert.deepEqual(getSessionGateStatus(), { available: true, kind: "policy" });
    assert.equal(service.resolvers.size, 1);
    assert.equal(service.calls.filter(([kind]) => kind === "set" || kind === "clear").length, 0);
    const [resolver] = [...service.resolvers];
    assert.equal(resolver(id), "normal");

    // Official 1.0.8 also propagates an off parent along parentSession to a
    // fork (origin "side"). While the policy service is active the manager's
    // own admission must agree, or the UI would show full for an off fork.
    const parentId = `${id}-parent`;
    const forkId = `${id}-fork`;
    setOpenVikingEnabled(parentId, false);
    fixture.handlers.get("session/created")({ id: forkId, header: { origin: "side", parentSession: parentId } });
    assert.equal(resolver(forkId), "off");
    setOpenVikingEnabled(parentId, true);
    assert.equal(resolver(forkId), "normal");

    const preStep = fixture.handlers.get("agent/pre-step");
    const active = await preStep(
      { agent: { id, session: { id } }, turn: 1, step: 1 },
      async () => {
        // The choice changes after this step was admitted.
        setOpenVikingEnabled(id, false);
        return { kind: "enter", messages: [openVikingMessage()] };
      },
    );
    assert.equal(active.messages.length, 1);
    assert.equal(resolver(id), "normal", "the official resolver sees the active step snapshot");

    const disabled = await preStep(
      { agent: { id, session: { id } }, turn: 2, step: 1 },
      async () => ({ kind: "enter", messages: [openVikingMessage()] }),
    );
    assert.equal(disabled.messages.length, 0);
    assert.equal(resolver(id), "off");

    setOpenVikingEnabled(id, true);
    fixture.handlers.get("session/event")({ id }, { type: "turn/end" });
    assert.equal(resolver(id), "normal");
    assert.equal(service.calls.filter(([kind]) => kind === "set" || kind === "clear").length, 0,
      "notification never writes the shared override table");
  } finally {
    fixture.dispose();
    setOpenVikingEnabled(id, true);
  }
  assert.equal(service.resolvers.size, 0, "leaving the scope unregisters the policy resolver");
  assert.equal(service.calls.some(([kind]) => kind === "unregister"), true);
});

test("a same-shaped service that is not provided by the official fiber is ignored", async () => {
  const id = "apply-policy-foreign-service";
  setOpenVikingEnabled(id, true);
  const fixture = createHost();
  const service = policyService();
  try {
    fixture.host.registry = {
      get: key => (key === resolvedOpenVikingAdapter.plugin
        ? { name: "openviking-memory", fibers: new Set([{ state: 2, provisions: new Set() }]) }
        : undefined),
      forEach: () => {},
    };
    apply(fixture.host);
    fixture.activateService("openvikingMemory", service);
    assert.notEqual(getSessionGateStatus().kind, "policy");
    assert.equal(service.resolvers.size, 0, "a foreign provider must not install its resolver");
  } finally {
    fixture.dispose();
    setOpenVikingEnabled(id, true);
  }
});

test("a stored read-only session is off without the policy service and read-only with it", async () => {
  const id = "apply-policy-read-only";
  setOpenVikingEnabled(id, true);
  const preferencesPath = join(dshHome, "plugin-data", "dsh-openviking-manager", "preferences.json");
  mkdirSync(dirname(preferencesPath), { recursive: true });
  writeFileSync(preferencesPath, JSON.stringify({ sessionModes: { [id]: "read-only" } }), "utf8");
  const fixture = createHost();
  const service = policyService();
  let server;
  try {
    const officialFiber = { state: 2, provisions: new Set([{ name: "openvikingMemory", value: service }]) };
    const runtime = { name: "openviking-memory", fibers: new Set([officialFiber]) };
    fixture.host.registry = {
      get: key => (key === resolvedOpenVikingAdapter.plugin ? runtime : undefined),
      forEach: visit => visit(runtime),
    };
    apply(fixture.host);
    const guard = fixture.guard();
    // 1.0.0-1.0.7 / before the service is active: fail closed, never full.
    assert.match(guard({ name: "mcp__openviking__search", agent: { id, session: { id } } }), /disabled for this session/i);
    assert.equal(getSessionGateStatus().kind, "flow");

    fixture.activateService("openvikingMemory", service);
    assert.equal(getSessionGateStatus().kind, "policy");
    const [resolver] = [...service.resolvers];
    assert.equal(resolver(id), "read-only");
    assert.equal(guard({ name: "mcp__openviking__search", agent: { id, session: { id } } }), undefined);
    assert.match(guard({ name: "mcp__openviking__rm", agent: { id, session: { id } } }), /read-only for this session/i);

    const preStep = fixture.handlers.get("agent/pre-step");
    const decision = await preStep(
      { agent: { id, session: { id } }, turn: 1, step: 1 },
      async () => ({ kind: "enter", messages: [openVikingMessage()] }),
    );
    assert.equal(decision.messages.length, 1, "read-only keeps official recall injection");
    assert.equal(resolver(id), "read-only");

    // Switch to full through the real route: the active step stays read-only
    // until turn/end, then the official resolver becomes normal.
    const route = fixture.routes.find(candidate => candidate.path === "/plugins/dsh-openviking-manager/api/session-toggle");
    server = createServer((req, res) => route.handler(req, res));
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const response = await fetch(`http://127.0.0.1:${server.address().port}${route.path}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: id, mode: "full" }),
    });
    const saved = await response.json();
    assert.equal(saved.ok, true);
    assert.equal(saved.value.mode, "full");
    assert.equal(resolver(id), "normal");
    fixture.handlers.get("session/event")({ id }, { type: "turn/end" });
    assert.equal(resolver(id), "normal");
  } finally {
    if (server) await new Promise(resolve => server.close(resolve));
    fixture.dispose();
    setOpenVikingEnabled(id, true);
    rmSync(preferencesPath, { force: true });
  }
});

test("a scheduled off step reaches official policy before the host captures tools", () => {
  const id = "apply-claimed-step";
  setOpenVikingEnabled(id, true);
  const preferencesPath = join(dshHome, "plugin-data", "dsh-openviking-manager", "preferences.json");
  mkdirSync(dirname(preferencesPath), { recursive: true });
  writeFileSync(preferencesPath, JSON.stringify({ automationMode: "off", mcpTools: "no-remember" }), "utf8");
  const fixture = createHost();
  const service = policyService();
  try {
    const officialFiber = { state: 2, provisions: new Set([{ name: "openvikingMemory", value: service }]) };
    const runtime = { name: "openviking-memory", fibers: new Set([officialFiber]) };
    fixture.host.registry = {
      get: key => (key === resolvedOpenVikingAdapter.plugin ? runtime : undefined),
      forEach: visit => visit(runtime),
    };
    apply(fixture.host);
    fixture.activateService("openvikingMemory", service);
    fixture.handlers.get("session/created")({ id });
    fixture.handlers.get("session/event")({ id }, {
      type: "agent/inbox/spliced",
      data: { target: "next-turn", inserted: [{ id: "task", source: { kind: "schedule" } }] },
    });
    const claimed = fixture.handlers.get("agent/inbox/claimed");
    assert.equal(typeof claimed, "function");
    claimed({ agent: { id, session: { id } }, message: { id: "task", source: { kind: "schedule" } }, turn: 1 });
    const [resolver] = [...service.resolvers];
    assert.equal(resolver(id), "off", "the official restriction is updated before ToolStep.capture");
    assert.ok(service.registrations >= 2, "the policy change was broadcast");
  } finally {
    fixture.dispose();
    setOpenVikingEnabled(id, true);
    rmSync(preferencesPath, { force: true });
  }
});

test("a corrupt preferences file keeps apply admission closed and refuses writes", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "dsh-ovm-apply-corrupt-"));
  const previousDshHome = process.env.DSH_HOME;
  const preferencesPath = join(root, "plugin-data", "dsh-openviking-manager", "preferences.json");
  const fixture = createHost();
  let server;
  t.after(async () => {
    if (server) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
    fixture.dispose();
    if (previousDshHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousDshHome;
    rmSync(root, { recursive: true, force: true });
  });
  process.env.DSH_HOME = root;
  mkdirSync(dirname(preferencesPath), { recursive: true });
  const broken = '{"sessionModes":{"main":"off"';
  writeFileSync(preferencesPath, broken, "utf8");
  const sessionId = "apply-corrupt-preferences";
  const runtime = { name: "openviking-memory", fibers: [{ state: 2, config: {} }] };
  fixture.host.registry = {
    get: key => (key === resolvedOpenVikingAdapter.plugin ? runtime : undefined),
    forEach: visit => visit(runtime),
  };
  apply(fixture.host);
  assert.deepEqual(getSessionGateStatus(), { available: true, kind: "flow" });
  const route = fixture.routes.find(candidate => candidate.path === "/plugins/dsh-openviking-manager/api/session-toggle");
  assert.ok(route, "the session toggle route is registered");
  server = createServer((req, res) => route.handler(req, res));
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}${route.path}`;
  const initial = await fetch(`${base}?sessionId=${sessionId}`);
  assert.equal(initial.status, 200);
  const value = (await initial.json()).value;
  assert.equal(value.mode, "off");
  assert.equal(value.available, true);
  assert.equal(value.reason, "preferences-unavailable");
  assert.equal(value.canRead, false);
  assert.equal(value.canWrite, false);
  const put = await fetch(base, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sessionId, mode: "full" }),
  });
  assert.equal(put.status, 400, "a damaged preference file refuses the write");
  assert.equal(readFileSync(preferencesPath, "utf8"), broken, "the damaged file is never replaced by an empty root");
});
