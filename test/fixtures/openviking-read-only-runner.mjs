import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const root = process.env.OPENVIKING_INTEGRATION_ROOT;
assert.ok(root && resolve(root) === root && homedir() === root);
const requests = [];
const unknown = [];
const forbidden = [];
const server = createServer(async (req, res) => {
  const url = new URL(req.url, "http://127.0.0.1");
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null;
  const record = { method: req.method, path: url.pathname, uri: url.searchParams.get("uri"), body };
  requests.push(record);
  const send = result => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ status: "success", result }));
  };
  if (record.path === "/api/v1/system/status") return send({ user: "reader" });
  if (record.path === "/api/v1/fs/ls") return send(record.uri === "viking://user" ? [{ name: "reader", isDir: true }] : []);
  if (record.path === "/api/v1/content/read" && record.uri?.endsWith("/profile.md")) return send("READ_PROFILE_SENTINEL");
  if (record.path === "/api/v1/search/search" && record.method === "POST") return send({ rendered: "READ_RECALL_SENTINEL", entries: [], stats: {} });
  if (/\/sessions\/.+\/(messages(?:\/batch)?|config|commit)$/.test(record.path)) return send({ status: "committed", message_id: "dummy" });
  unknown.push(record.path);
  res.writeHead(500, { "content-type": "application/json" }).end("{}");
});
await new Promise(done => server.listen(0, "127.0.0.1", done));
const endpoint = `http://127.0.0.1:${server.address().port}`;
const nativeFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
  if (url.origin !== endpoint) { forbidden.push(url.origin); throw new Error("non-mock HTTP forbidden"); }
  return nativeFetch(input, { ...init, redirect: "error" });
};
await mkdir(process.env.OPENVIKING_HOME, { recursive: true });
await writeFile(process.env.OPENVIKING_CLI_CONFIG_FILE, JSON.stringify({ url: endpoint, api_key: "dummy" }));
await writeFile(process.env.OPENVIKING_CONFIG_FILE, "{}");
const entry = import.meta.resolve("@openviking/dsh-memory-plugin");
const { default: host } = await import(new URL("host.mjs", entry));
const { runStage } = await import(new URL("shared/flow/index.mjs", entry));
const { resolveConfig } = await import(new URL("config.mjs", entry));
const { wrapOpenVikingFlow } = await import("../../lib/openviking-flow-gate.js");
const { SessionAdmissionRegistry } = await import("../../lib/session-admission-state.js");
const policy = new SessionAdmissionRegistry();
const gate = wrapOpenVikingFlow(host, () => true, () => true, {
  modeForEvent: (id, event, payload) => policy.forEvent(id, event, payload.subagent === true).mode,
});
const cfg = resolveConfig({
  endpoint, apiKey: "dummy", mcpEnabled: false, skillCatalog: false,
  workspacePeer: false, peerSource: "none", recallLedger: false,
  recallCompress: "off", recallQueryExpansion: "off", recallDedupTurns: 0,
  autoRecall: true, autoCapture: true, captureMode: "semantic", timeoutMs: 3000,
  captureTimeoutMs: 3000, debug: false,
}, process.env, process.cwd());
const user = text => ({ role: "user", source: { kind: "user" }, content: [{ type: "text", text }] });
const stage = (event, id, subagent, extra = {}) => runStage(host, event, { session_id: id, cwd: process.cwd(), subagent, ...extra }, { cfg });
const writes = () => requests.filter(r => /\/sessions\/.+\/(messages(?:\/batch)?|config|commit)$/.test(r.path)).length;
try {
  const before = requests.length;
  assert.deepEqual(await stage("agent/created", "child", true), {});
  assert.equal(requests.length, before, "read-only startup must not replay writes");
  policy.observeSession({ id: "child", header: { origin: "subagent", parentSession: "parent" } });
  policy.beginStep("child", [{ id: "h", source: { kind: "user" } }]);
  const prompt = await stage("agent/pre-step", "child", true, { prompt: "child needs project memory" });
  assert.match(prompt.context, /READ_PROFILE_SENTINEL/);
  assert.match(prompt.context, /READ_RECALL_SENTINEL/);
  const writeCount = writes();
  for (const type of ["user/message", "assistant/message", "tool/result"]) {
    await stage("session/event", "child", true, { event: { type, time: 1000, data: type === "user/message" ? user("child data") : { message: user("child result") } } });
  }
  await stage("compaction/start", "child", true);
  const refreshed = await stage("agent/pre-step", "child", true, { prompt: "child after compact" });
  assert.match(refreshed.context, /READ_PROFILE_SENTINEL/);
  await stage("session/dispose", "child", true);
  assert.equal(writes(), writeCount, "child captured, configured or committed new data");

  policy.beginStep("parent", [{ id: "parent-input", source: { kind: "user" } }]);
  await stage("session/event", "parent", false, { event: { type: "user/message", time: 1000, data: user("parent data") } });
  assert.ok(writes() > writeCount, "same cwd parent must retain capture permission");
  policy.observeSplice("parent", "next-turn", [{ id: "task", source: { kind: "schedule" } }]);
  policy.beginStep("parent", [{ id: "task", source: { kind: "schedule" } }]);
  const automationWrites = writes();
  const taskRecall = await stage("agent/pre-step", "parent", false, { prompt: "task needs project memory" });
  assert.match(taskRecall.context, /READ_RECALL_SENTINEL/);
  await stage("session/event", "parent", false, { event: { type: "user/message", time: 2000, data: user("task data") } });
  await stage("session/dispose", "parent", false);
  assert.equal(writes(), automationWrites, "automation turn must not capture or end-commit");
  assert.equal(unknown.length, 0);
  assert.equal(forbidden.length, 0);
  process.stdout.write(JSON.stringify({ requests: requests.length, writes: writes(), unknown: 0, forbidden: 0, assertions: 14 }));
} finally {
  gate.dispose();
  server.closeAllConnections();
  await new Promise(done => server.close(done));
}
