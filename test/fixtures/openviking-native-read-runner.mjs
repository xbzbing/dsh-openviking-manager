import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const root = process.env.OPENVIKING_INTEGRATION_ROOT;
assert.ok(root && resolve(root) === root && homedir() === root);
const requests = [], forbidden = [], unknown = [];
let holdProfile, profileUnavailable = false;
const server = createServer(async (req, res) => {
  const url = new URL(req.url, "http://127.0.0.1"), chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null;
  const record = { method: req.method, path: url.pathname, uri: url.searchParams.get("uri"), body };
  requests.push(record);
  const send = result => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ status: "success", result }));
  if (record.path === "/api/v1/system/status") return send({ user: "reader" });
  if (record.path === "/api/v1/fs/ls") return send(record.uri === "viking://user" ? [{ name: "reader", isDir: true }] : []);
  if (record.path === "/api/v1/content/read" && record.uri?.endsWith("/profile.md")) {
    if (holdProfile) { const hold = holdProfile; holdProfile = undefined; await new Promise(done => hold(done)); }
    return send(profileUnavailable ? null : "NATIVE_READ_PROFILE_SENTINEL");
  }
  if (record.path === "/api/v1/search/search" && record.method === "POST") return send({ rendered: "NATIVE_READ_RECALL_SENTINEL", entries: [], stats: {} });
  if (/\/sessions\/[^/]+\/context$/.test(record.path) && record.method === "GET") return send({ latest_archive_overview: "NATIVE_EXISTING_ARCHIVE_SENTINEL" });
  if (record.path === "/api/v1/sessions/old/messages") return send({ message_id: "replayed-control" });
  unknown.push(record.path);
  res.writeHead(500, { "content-type": "application/json" }).end("{}");
});
await new Promise(done => server.listen(0, "127.0.0.1", done));
const endpoint = `http://127.0.0.1:${server.address().port}`;
const nativeFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
  if (url.origin !== endpoint) { forbidden.push(url.origin); throw new Error("non-mock HTTP forbidden"); }
  return nativeFetch(input, { ...init, redirect: "error" });
};
await mkdir(process.env.OPENVIKING_HOME, { recursive: true });
await writeFile(process.env.OPENVIKING_CLI_CONFIG_FILE, JSON.stringify({ url: endpoint, api_key: "dummy" }));
await writeFile(process.env.OPENVIKING_CONFIG_FILE, "{}");
const entry = process.env.OPENVIKING_OFFICIAL_ENTRY || import.meta.resolve("@openviking/dsh-memory-plugin");
const { default: host } = await import(new URL("host.mjs", entry));
const { runStage } = await import(new URL("shared/flow/index.mjs", entry));
const { resolveConfig } = await import(new URL("config.mjs", entry));
const { profileBlock, archiveBlock } = await import(new URL("shared/flow/start.mjs", entry));
const { enqueueAgentPending, replayAgentPending, makeAgentFetchJSON, shouldBypassAgent } = await import(new URL("shared/agent-hook-runtime.mjs", entry));
const { isCaptureEnabled } = await import(new URL("shared/capture-utils.mjs", entry));
// The official producer guarantees a valid shared pending write. Verify a
// positive replay control afterwards so an invalid queue cannot fake zero.
const queued = await enqueueAgentPending("addMessage", "old", { role: "user", content: "offline pending" });
assert.equal(queued.ok, true);
const pendingFile = join(process.env.OPENVIKING_PENDING_DIR, `${queued.dedupKey}_0.json`);
const pendingBefore = await readFile(pendingFile, "utf8");
const { createNativeOpenVikingReader } = await import(process.env.OPENVIKING_NATIVE_MODULE);
const input = { endpoint, apiKey: "dummy", mcpEnabled: false, skillCatalog: false, workspacePeer: false, peerSource: "none", recallLedger: false, recallCompress: "off", recallQueryExpansion: "off", recallDedupTurns: 0, autoRecall: true, autoCapture: true, timeoutMs: 3000, debug: false };
const originalRead = host.read;
let humanStages = 0, humanProfileExtraReads = 0;
const trackedRunStage = (nativeHost, event, payload, options) => {
  if (event === "agent/pre-step" && payload.prompt?.startsWith("human readonly turn ")) humanStages += 1;
  return runStage(nativeHost, event, payload, options);
};
const reader = createNativeOpenVikingReader({ host, originalRead, runStage: trackedRunStage, resolveConfig, profileBlock, archiveBlock, makeAgentFetchJSON, shouldBypassAgent, getInput: () => input });
const archiveInput = { ...input, resumeArchiveInject: true };
const archiveReader = createNativeOpenVikingReader({ host, originalRead, runStage, resolveConfig, profileBlock, archiveBlock, makeAgentFetchJSON, shouldBypassAgent, getInput: () => archiveInput });
const a = { session: { id: "real-native-child", header: { cwd: process.cwd(), origin: "subagent" } }, status: "idle", ctx: {} };
const message = (kind, text) => ({ role: "user", source: { kind }, content: [{ type: "text", text }] });
try {
  assert.equal(resolveConfig(input, process.env, process.cwd()).endpoint, endpoint, "RED must be a valid configured runtime, never an import failure");
  assert.equal(isCaptureEnabled({ ...resolveConfig(input, process.env, process.cwd()), autoCapture: false, syncTurns: false }), false);
  for (const disabled of [{ enabled: false }, { skipSubagentSessions: true }, { bypassSession: true }, { bypassSessionPatterns: ["real-native-*"] }]) {
    const disabledInput = { ...input, ...disabled };
    const disabledReader = createNativeOpenVikingReader({ host, originalRead, runStage, resolveConfig, profileBlock, archiveBlock, makeAgentFetchJSON, shouldBypassAgent, getInput: () => disabledInput });
    const before = requests.length;
    assert.deepEqual(await disabledReader.read("agent/created", a, { source: "startup" }), { kind: "unavailable", reason: "disabled" });
    assert.equal(requests.length, before, "official disabled/bypass configuration must not issue any profile HTTP");
    disabledReader.dispose();
  }
  const deferredAgent = { ...a, session: { ...a.session, id: "real-deferred-child" }, status: "running" };
  const beforeDeferred = requests.length;
  assert.deepEqual(await reader.read("agent/created", deferredAgent, { source: "startup" }), { kind: "ready" });
  assert.equal(requests.length, beforeDeferred, "non-idle native startup defers profile HTTP until a real safe step");
  const deferredProfile = await reader.read("agent/pre-step", deferredAgent, { messages: [] });
  assert.match(JSON.stringify(deferredProfile.message), /NATIVE_READ_PROFILE_SENTINEL/, "initial empty safe batch must recover a deferred native profile without inventing a query");
  const started = await reader.read("agent/created", a, { source: "startup" });
  assert.equal(started.kind, "ready");
  assert.match(JSON.stringify(started.message), /NATIVE_READ_PROFILE_SENTINEL/, "real native start must retain official profile");
  const profileReadsBeforeHuman = requests.filter(r => r.uri?.endsWith("/profile.md")).length;
  const humanMessages = [message("user", "human readonly turn one"), message("user", "human readonly turn two")];
  const humanBefore = JSON.stringify(humanMessages);
  for (const task of humanMessages) {
    const result = await reader.read("agent/pre-step", a, { messages: [task] });
    assert.match(JSON.stringify(result.message), /NATIVE_READ_RECALL_SENTINEL/);
  }
  humanProfileExtraReads = requests.filter(r => r.uri?.endsWith("/profile.md")).length - profileReadsBeforeHuman;
  assert.equal(humanProfileExtraReads, 0, "two human readonly turns must not reread an already delivered pure profile");
  assert.equal(humanStages, 2, "native reader invokes exactly one prompt stage per human turn");
  assert.equal(JSON.stringify(humanMessages), humanBefore);
  const messages = [message("agent-message", "delegated native task"), message("plugin:other", "DO_NOT_QUERY")], before = JSON.stringify(messages);
  const recalled = await reader.read("agent/pre-step", a, { messages });
  assert.match(JSON.stringify(recalled.message), /NATIVE_READ_RECALL_SENTINEL/);
  assert.equal(JSON.stringify(messages), before);
  reader.invalidateProfile(a);
  const refreshed = await reader.read("agent/pre-step", a, { messages: [message("schedule", "scheduled task after compact")] });
  assert.match(JSON.stringify(refreshed.message), /NATIVE_READ_PROFILE_SENTINEL/);
  assert.match(JSON.stringify(refreshed.message), /NATIVE_READ_RECALL_SENTINEL/);
  const queriesBeforeEmpty = requests.filter(r => r.path === "/api/v1/search/search").length;
  reader.invalidateProfile(a);
  const empty = await reader.read("agent/pre-step", a, { messages: [message("plugin:other", "injected only")] });
  assert.match(JSON.stringify(empty.message), /NATIVE_READ_PROFILE_SENTINEL/, "compacted empty batch must restore profile even inside duplicate-start window");
  assert.equal(requests.filter(r => r.path === "/api/v1/search/search").length, queriesBeforeEmpty, "profile-only refresh must not invent a query");
  let release, entered;
  const blocked = new Promise(done => { entered = done; });
  holdProfile = done => { release = done; entered(); };
  reader.invalidateProfile(a);
  const controller = new AbortController();
  const sameMessages = [message("agent-message", "retry the identical task after cancelled read")];
  const cancelled = reader.read("agent/pre-step", a, { messages: sameMessages, signal: controller.signal });
  await blocked;
  controller.abort();
  assert.deepEqual(await cancelled, { kind: "unavailable", reason: "cancelled" });
  release();
  const retry = await reader.read("agent/pre-step", a, { messages: sameMessages });
  assert.match(JSON.stringify(retry.message), /NATIVE_READ_PROFILE_SENTINEL/, "discarded hook-state acknowledgement must not suppress same-query immediate profile retry");
  assert.match(JSON.stringify(retry.message), /NATIVE_READ_RECALL_SENTINEL/);
  reader.invalidateProfile(a);
  profileUnavailable = true;
  const recallOnly = await reader.read("agent/pre-step", a, { messages: [message("schedule", "profile is unavailable but native recall works")] });
  assert.match(JSON.stringify(recallOnly.message), /NATIVE_READ_RECALL_SENTINEL/);
  assert.doesNotMatch(JSON.stringify(recallOnly.message), /NATIVE_READ_PROFILE_SENTINEL/);
  profileUnavailable = false;
  const profileRetry = await reader.read("agent/pre-step", a, { messages: [] });
  assert.match(JSON.stringify(profileRetry.message), /NATIVE_READ_PROFILE_SENTINEL/, "recall success must not acknowledge a failed profile for subsequent empty batches");
  const archiveAgent = { ...a, session: { ...a.session, id: "real-archive-child" } };
  profileUnavailable = true;
  const archiveOnly = await archiveReader.read("agent/created", archiveAgent, { source: "resume" });
  assert.match(JSON.stringify(archiveOnly.message), /NATIVE_EXISTING_ARCHIVE_SENTINEL/);
  assert.doesNotMatch(JSON.stringify(archiveOnly.message), /NATIVE_READ_PROFILE_SENTINEL/);
  profileUnavailable = false;
  const recovered = await archiveReader.read("agent/pre-step", archiveAgent, { messages: [] });
  assert.match(JSON.stringify(recovered.message), /NATIVE_READ_PROFILE_SENTINEL/, "existing archive read must not acknowledge a failed profile");
  assert.match(JSON.stringify(recovered.message), /NATIVE_EXISTING_ARCHIVE_SENTINEL/);
  assert.equal(host.read, originalRead, "reader must not patch the global official host");
  const writes = requests.filter(r => r.method !== "GET" && /\/sessions\/|\/commit/.test(r.path));
  assert.equal(writes.length, 0, "readonly native start/prompt must not replay, capture, configure or commit");
  assert.equal(await readFile(pendingFile, "utf8"), pendingBefore, "readonly start must leave existing shared pending work byte-for-byte intact");
  assert.equal(forbidden.length, 0);
  assert.equal(unknown.length, 0);
  assert.ok(requests.filter(r => r.path === "/api/v1/search/search").every(r => !JSON.stringify(r.body).includes("DO_NOT_QUERY")));
  await replayAgentPending(async (path, init) => {
    const response = await globalThis.fetch(`${endpoint}${path}`, init);
    return { ok: response.ok, status: response.status, result: (await response.json()).result };
  });
  const controlReplayWrites = requests.filter(r => r.path === "/api/v1/sessions/old/messages").length;
  assert.equal(controlReplayWrites, 1, "the pending queue must really replay when the official replay control is explicitly invoked");
  process.stdout.write(JSON.stringify({ writes: writes.length, controlReplayWrites, forbidden: 0, unknown: unknown.length, humanStages, humanProfileExtraReads, profileReads: requests.filter(r => r.uri?.endsWith("/profile.md")).length, recallReads: requests.filter(r => r.path === "/api/v1/search/search").length }));
} finally {
  reader.dispose();
  archiveReader.dispose();
  server.closeAllConnections();
  await new Promise(done => server.close(done));
}
