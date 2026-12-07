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
  return { agent, filters, lifted: () => lifted };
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

test("a failed restriction is reported once and retried by the next sync", () => {
  let attempts = 0;
  const errors = [];
  const agent = {
    id: "agent-2",
    ctx: { tools: {
      getAll: () => [],
      restrict() { attempts += 1; if (attempts === 1) throw new Error("not registered"); return () => {}; },
    } },
  };
  const restriction = new McpToolRestriction({ mode: () => "no-remember", onError: (error) => errors.push(String(error)) });
  restriction.remember(agent);
  restriction.sync();
  assert.equal(attempts, 2);
  assert.equal(errors.length, 1);
  restriction.dispose();
});
