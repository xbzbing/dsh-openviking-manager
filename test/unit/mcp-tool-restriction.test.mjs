import test from "node:test";
import assert from "node:assert/strict";
import { McpToolRestriction } from "../../lib/mcp-tool-restriction.js";

const REMEMBER = "mcp__openviking__remember";
const SEARCH = "mcp__openviking__search";
const WRITE = "mcp__openviking__write";

function fakeAgent(id = "agent-1", names = [REMEMBER, SEARCH, WRITE]) {
  const filters = [];
  let lifted = 0;
  const agent = {
    id,
    ctx: {
      tools: {
        getAll: () => names.map((name) => ({ name })),
        restrict(filter) {
          filters.push(filter);
          return () => { lifted += 1; };
        },
      },
    },
  };
  return { agent, filters, names, lifted: () => lifted };
}

test("the default level hides only remember", () => {
  const { agent, filters } = fakeAgent();
  const restriction = new McpToolRestriction({ mode: () => "no-remember" });
  restriction.remember(agent);
  restriction.remember(agent);
  restriction.sync();
  assert.deepEqual(filters, [{ deny: [REMEMBER] }]);
  restriction.dispose();
});

test("read-only hides every write tool and leaves the reads", () => {
  const { agent, filters } = fakeAgent();
  const restriction = new McpToolRestriction({ mode: () => "read-only" });
  restriction.remember(agent);
  assert.equal(filters.length, 1);
  const deny = filters[0].deny;
  assert.ok(deny.includes(REMEMBER));
  assert.ok(deny.includes(WRITE));
  assert.ok(deny.includes("mcp__openviking__edit"));
  assert.ok(deny.includes("mcp__openviking__forget"));
  assert.ok(!deny.includes(SEARCH));
  assert.ok(!deny.includes("mcp__openviking__read"));
  restriction.dispose();
});

test("off hides every OpenViking tool the registry announced", () => {
  const { agent, filters } = fakeAgent();
  const restriction = new McpToolRestriction({ mode: () => "off" });
  restriction.remember(agent);
  assert.deepEqual(filters, [{ deny: [REMEMBER, SEARCH, WRITE] }]);
  restriction.dispose();
});

test("off covers a tool that registers after the first snapshot", () => {
  const { agent, filters, lifted, names } = fakeAgent("agent-off-late", [SEARCH]);
  const restriction = new McpToolRestriction({ mode: () => "off" });
  restriction.remember(agent);
  assert.deepEqual(filters, [{ deny: [SEARCH] }]);

  // The MCP client finished `tools/list` and announced a second tool. `off`
  // has to reinstall the layer: the first snapshot could not name it.
  names.push(REMEMBER);
  restriction.sync();
  assert.equal(filters.length, 2);
  assert.deepEqual([...filters[1].deny].sort(), [REMEMBER, SEARCH].sort());
  assert.equal(lifted(), 1, "the stale layer is lifted exactly once");
  restriction.dispose();
});

test("an unchanged off snapshot does not reinstall the restriction", () => {
  const { agent, filters, lifted, names } = fakeAgent("agent-off-stable", [SEARCH, REMEMBER]);
  const restriction = new McpToolRestriction({ mode: () => "off" });
  restriction.remember(agent);
  // A non-OpenViking tool joining the registry must not count as a change.
  names.push("mcp__other__search");
  restriction.sync();
  restriction.sync();
  assert.equal(filters.length, 1);
  assert.equal(lifted(), 0);
  restriction.dispose();
});

test("off installs nothing while the registry has announced no tools", () => {
  const { agent, filters, names } = fakeAgent("agent-off-empty", []);
  const restriction = new McpToolRestriction({ mode: () => "off" });
  restriction.remember(agent);
  assert.equal(filters.length, 0, "an empty snapshot yields an empty deny");

  names.push(SEARCH);
  restriction.sync();
  assert.deepEqual(filters, [{ deny: [SEARCH] }]);
  restriction.dispose();
});

test("a failed off snapshot keeps the live layer instead of exposing everything", () => {
  let broken = false;
  const filters = [];
  let lifted = 0;
  const agent = {
    id: "agent-off-broken-snapshot",
    ctx: { tools: {
      getAll() {
        if (broken) throw new Error("registry unavailable");
        return [{ name: SEARCH }];
      },
      restrict(filter) {
        filters.push(filter);
        return () => { lifted += 1; };
      },
    } },
  };
  const restriction = new McpToolRestriction({ mode: () => "off" });
  restriction.remember(agent);
  assert.deepEqual(filters, [{ deny: [SEARCH] }]);

  broken = true;
  restriction.sync();
  assert.equal(lifted, 0, "the old layer is not lifted on an unreadable snapshot");
  assert.equal(filters.length, 1);
  restriction.dispose();
  assert.equal(lifted, 1);
});

test("switching levels lifts the old restriction before applying the new one", () => {
  let mode = "off";
  const { agent, filters, lifted } = fakeAgent();
  const restriction = new McpToolRestriction({ mode: () => mode });
  restriction.remember(agent);
  assert.equal(lifted(), 0);
  mode = "no-remember";
  restriction.sync();
  assert.equal(lifted(), 1);
  assert.deepEqual(filters[1], { deny: [REMEMBER] });
  restriction.dispose();
});

test("switching back to all lifts every restriction", () => {
  let mode = "no-remember";
  const { agent, filters, lifted } = fakeAgent();
  const restriction = new McpToolRestriction({ mode: () => mode });
  restriction.remember(agent);
  mode = "all";
  restriction.sync();
  assert.equal(lifted(), 1);
  assert.equal(filters.length, 1);
  restriction.dispose();
});

test("a failing scope is reported once and retried by the next sync", () => {
  let scoped = false;
  const errors = [];
  let applied = 0;
  const tools = {
    getAll: () => [{ name: REMEMBER }],
    restrict() {
      applied += 1;
      return () => {};
    },
  };
  const agent = {
    id: "agent-unscoped",
    get ctx() {
      // Cordis service access throws while the context is not scoped to the
      // agent; that is the real failure this path tolerates.
      if (!scoped) throw new Error("tools is not available on this context");
      return { tools };
    },
  };
  const restriction = new McpToolRestriction({ mode: () => "no-remember", onError: (error) => errors.push(String(error)) });
  restriction.remember(agent);
  restriction.sync();
  assert.equal(applied, 0);
  assert.equal(errors.length, 1);
  scoped = true;
  restriction.sync();
  assert.equal(applied, 1);
  assert.equal(errors.length, 1, "one report per agent until it succeeds");
  restriction.dispose();
});

test("an off layer keeps tools hidden when getAll excludes its own deny", () => {
  let mode = "off";
  let deny = new Set();
  const names = [REMEMBER, SEARCH, WRITE];
  const filters = [];
  const agent = {
    id: "agent-off-self-filtering",
    ctx: { tools: {
      getAll: () => names.filter((name) => !deny.has(name)).map((name) => ({ name })),
      restrict(filter) {
        const previous = deny;
        deny = new Set([...deny, ...filter.deny]);
        filters.push(filter);
        return () => { deny = previous; };
      },
    } },
  };
  const restriction = new McpToolRestriction({ mode: () => mode });
  restriction.remember(agent);
  assert.deepEqual(filters[0], { deny: [REMEMBER, SEARCH, WRITE] });

  // Leaving and re-entering off must not expose tools hidden by the earlier
  // layer just because getAll can no longer see them.
  mode = "read-only";
  restriction.sync();
  mode = "off";
  restriction.sync();
  for (const name of names) assert.ok(filters.at(-1).deny.includes(name), name);
  for (const name of names) assert.ok(deny.has(name), name);
  restriction.dispose();
});

test("off includes names hidden by the restriction it replaces", () => {
  let mode = "read-only";
  let deny = new Set();
  const names = [REMEMBER, SEARCH, WRITE];
  const filters = [];
  const agent = {
    id: "agent-off-after-read-only",
    ctx: { tools: {
      getAll: () => names.filter((name) => !deny.has(name)).map((name) => ({ name })),
      restrict(filter) {
        const previous = deny;
        deny = new Set([...deny, ...filter.deny]);
        filters.push(filter);
        return () => { deny = previous; };
      },
    } },
  };
  const restriction = new McpToolRestriction({ mode: () => mode });
  restriction.remember(agent);
  assert.equal(filters[0].deny.includes(SEARCH), false);
  mode = "off";
  restriction.sync();
  for (const name of names) assert.ok(filters.at(-1).deny.includes(name), name);
  for (const name of names) assert.ok(deny.has(name), name);
  restriction.dispose();
});
