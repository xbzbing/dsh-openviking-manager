import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

// Official flow listener first, manager second, exactly like the real host. A
// resumed child is only announced through agent/created: no session/created
// precedes it, so the admission header must be observed from that payload
// before the official startup listener runs.
const root = process.env.OPENVIKING_INTEGRATION_ROOT;
assert.ok(root && resolve(root) === root && homedir() === root);
const requests = [];
const server = createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  for await (const _ of req) { /* consume bodies */ }
  requests.push({ path: url.pathname, method: req.method });
  let result;
  if (url.pathname === "/api/v1/system/status") result = { user: "reader" };
  else if (url.pathname === "/api/v1/fs/ls") result = url.searchParams.get("uri") === "viking://user" ? [{ name: "reader", isDir: true }] : [];
  else if (url.pathname === "/api/v1/content/read") result = "PARENT_OFF_PROFILE_SENTINEL";
  else if (url.pathname === "/api/v1/search/search") result = { rendered: "PARENT_OFF_RECALL_SENTINEL", entries: [], stats: {} };
  else if (/\/sessions\/.+\/(messages(?:\/batch)?|config|commit)$/.test(url.pathname)) result = { message_id: "dummy", status: "committed" };
  else { res.writeHead(500, { "content-type": "application/json" }).end("{}"); return; }
  res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ status: "success", result }));
});
await new Promise(done => server.listen(0, "127.0.0.1", done));
const endpoint = `http://127.0.0.1:${server.address().port}`;
const originalFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
  assert.equal(url.origin, endpoint, "real services and non-mock network are forbidden");
  return originalFetch(input, { ...init, redirect: "error" });
};
await mkdir(process.env.OPENVIKING_HOME, { recursive: true });
await writeFile(process.env.OPENVIKING_CLI_CONFIG_FILE, JSON.stringify({ url: endpoint, api_key: "dummy" }));
await writeFile(process.env.OPENVIKING_CONFIG_FILE, "{}");
// The parent's explicit off choice is already on disk, while the subagent
// default stays full: only the parent's mode can keep the resumed child off.
const preferencesPath = join(process.env.DSH_HOME, "plugin-data", "dsh-openviking-manager", "preferences.json");
await mkdir(dirname(preferencesPath), { recursive: true });
await writeFile(preferencesPath, JSON.stringify({
  sessionModes: { parent: "off" },
  subagentMode: "full",
  automationMode: "read-only",
}));
const official = await import("@openviking/dsh-memory-plugin");
const manager = await import("../../lib/index.js");
const input = { endpoint, apiKey: "dummy", mcpEnabled: false, autoCapture: true, autoRecall: true, workspacePeer: false, peerSource: "none", skillCatalog: false, recallCompress: "off", recallQueryExpansion: "off", recallLedger: false, timeoutMs: 3000 };
const handlers = new Map();
const cleanup = [];
const guards = [];
const runtime = { name: "openviking-memory", fibers: new Set([{ state: 2, config: input }]) };
const ctx = {
  registry: { get: key => key === official ? runtime : undefined, forEach: visit => visit(runtime, official) },
  webServer: { register: () => () => {}, getOrigin: () => endpoint },
  tools: { guard: fn => { guards.push(fn); return () => {}; } },
  on: (event, fn, options) => {
    const list = handlers.get(event) ?? [];
    if (options?.prepend) list.unshift(fn); else list.push(fn);
    handlers.set(event, list);
    return () => { const at = list.indexOf(fn); if (at >= 0) list.splice(at, 1); };
  },
  effect: setup => { const dispose = setup(); if (typeof dispose === "function") cleanup.push(dispose); },
};
official.apply(ctx, input);
manager.apply(ctx);
const emit = async (event, ...args) => { for (const fn of handlers.get(event) ?? []) await fn(...args); };
const writes = () => requests.filter(r => /\/sessions\/.+\/(messages(?:\/batch)?|config|commit)$/.test(r.path)).length;
const injections = [];
const parent = { id: "parent", header: { cwd: process.cwd(), origin: "main" }, ownEvents: () => [] };
const session = { id: "resumed-child", header: { cwd: process.cwd(), origin: "subagent", parentSession: "parent" }, ownEvents: () => [] };
const agent = { id: session.id, session, status: "idle", ctx: { effect: () => {} }, inject: value => injections.push(value) };
try {
  await emit("session/created", parent);
  // No session/created for the child: the official listener registered ahead
  // of the manager's later listener is the only startup path it gets.
  await emit("agent/created", { agent, source: "resume" });
  assert.deepEqual(injections, [], "an off parent's resumed child must not read a profile");
  assert.equal(writes(), 0, "an off parent's resumed child must not configure, capture or commit");
  const writeGuard = guards.map(fn => fn({ name: "mcp__openviking__write", arguments: {}, agent })).find(Boolean);
  assert.match(writeGuard, /disabled for this session|Read-only level/, "MCP writes must carry an explicit denial reason");
  process.stdout.write(JSON.stringify({ reads: requests.length, writes: writes(), injections: injections.length, writeGuard: Boolean(writeGuard) }));
} finally {
  for (const dispose of cleanup.reverse()) await dispose();
  server.closeAllConnections();
  await new Promise(done => server.close(done));
}
