import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";

const root = process.env.OPENVIKING_INTEGRATION_ROOT;
assert.ok(root && resolve(root) === root && homedir() === root);
const requests = [];
const server = createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  const chunks = [];
  for await (const data of req) chunks.push(data);
  requests.push({ path: url.pathname, method: req.method });
  let result;
  if (url.pathname === "/api/v1/system/status") result = { user: "reader" };
  else if (url.pathname === "/api/v1/fs/ls") result = url.searchParams.get("uri") === "viking://user" ? [{ name: "reader", isDir: true }] : [];
  else if (url.pathname === "/api/v1/content/read") result = "APPLY_PROFILE_SENTINEL";
  else if (url.pathname === "/api/v1/search/search") result = { rendered: "APPLY_RECALL_SENTINEL", entries: [], stats: {} };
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
const message = (text, kind = "user", id = text) => ({ id, role: "user", source: { kind }, content: [{ type: "text", text }] });
const injections = [];
const session = { id: "actual-child", header: { cwd: process.cwd(), origin: "subagent", parentSession: "parent" }, ownEvents: () => [] };
const agent = { id: session.id, session, status: "idle", ctx: { effect: () => {} }, inject: value => injections.push(value) };
const preStep = async (messages, turn = 1, step = 1) => {
  const payload = { agent, messages, turn, step, signal: new AbortController().signal };
  const list = handlers.get("agent/pre-step") ?? [];
  const call = i => i === list.length ? Promise.resolve({ kind: "enter", messages, startsRequestSeries: true }) : list[i](payload, () => call(i + 1));
  return call(0);
};
const writes = () => requests.filter(r => /\/sessions\/.+\/(messages(?:\/batch)?|config|commit)$/.test(r.path)).length;
try {
  await emit("session/created", session);
  await emit("agent/created", { agent, source: "startup" });
  assert.match(JSON.stringify(injections), /APPLY_PROFILE_SENTINEL/, "actual child startup retains native profile");
  const delegated = message("delegated task", "agent-message");
  const first = await preStep([delegated]);
  assert.equal(first.messages[0], delegated);
  assert.equal(first.startsRequestSeries, true);
  assert.match(JSON.stringify(first.messages), /APPLY_RECALL_SENTINEL/);
  await emit("session/event", session, { type: "assistant/message", time: 1000, data: { message: { ...message("child result"), role: "assistant", source: { kind: "model" } } } });
  await emit("session/flush", session);
  await emit("session/event", session, { type: "compaction/start" });
  const empty = await preStep([], 1, 2);
  assert.match(JSON.stringify(empty.messages), /APPLY_PROFILE_SENTINEL/, "empty step restores profile after compact");
  const oldFiber = [...runtime.fibers][0];
  runtime.fibers = new Set([{ state: 2, config: input, runtime }]);
  await emit("internal/status", { ...oldFiber, runtime, state: 4 }, 2);
  await emit("internal/status", [...runtime.fibers][0], 1);
  const afterReload = await preStep([], 1, 3);
  assert.match(JSON.stringify(afterReload.messages), /APPLY_PROFILE_SENTINEL/, "external same-input fiber reload invalidates native read snapshots");
  assert.equal(writes(), 0);
  const writeGuard = guards.map(fn => fn({ name: "mcp__openviking__write", arguments: {}, agent })).find(Boolean);
  assert.match(writeGuard, /read-only/);
  assert.equal(guards.map(fn => fn({ name: "mcp__openviking__read", arguments: { uri: "viking://~/memories/profile.md", limit: 20 }, agent })).find(Boolean), undefined);
  process.stdout.write(JSON.stringify({ reads: requests.length, writes: writes(), assertions: 9 }));
} finally {
  for (const dispose of cleanup.reverse()) await dispose();
  server.closeAllConnections();
  await new Promise(done => server.close(done));
}
