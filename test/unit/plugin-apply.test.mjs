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
  };
  return { host, handlers, routes, guard: () => guard, dispose: () => cleanups.reverse().forEach((cleanup) => cleanup()) };
}

test("the installed official 1.0.0 adapter is resolvable; missing peers must fail", () => {
  assert.equal(resolvedOpenVikingAdapter.kind, "flow");
  assert.equal(typeof resolvedOpenVikingAdapter.host.read, "function");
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
