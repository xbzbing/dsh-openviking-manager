import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import test, { after } from "node:test";
import { extractFlowArtifact, isolatedEnv } from "../fixtures/openviking-artifact.mjs";

const exec = promisify(execFile);
const workspace = fileURLToPath(new URL("../../", import.meta.url));
const root = await realpath(await mkdtemp(join(tmpdir(), "ovm-native-read-")));
await writeFile(join(root, "package.json"), '{"type":"module"}');
await exec(process.execPath, [join(workspace, "node_modules/typescript/bin/tsc"), "--ignoreConfig", "--target", "ES2022", "--module", "NodeNext", "--moduleResolution", "NodeNext", "--strict", "--noUncheckedIndexedAccess", "--skipLibCheck", "--types", "node", "--outDir", join(root, "compiled"), join(workspace, "src/openviking-native-read.ts")], { cwd: workspace });
const compiled = pathToFileURL(join(root, "compiled/openviking-native-read.js")).href;
const { createNativeOpenVikingReader } = await import(compiled);
after(async () => {
  assert.equal(await realpath(root), root);
  assert.equal(dirname(root), await realpath(tmpdir()));
  assert.ok(root.split("/").at(-1).startsWith("ovm-native-read-"));
  await rm(root, { recursive: true, force: true });
});

const agent = id => ({ session: { id, header: { cwd: workspace, origin: "subagent" } }, status: "idle", ctx: {} });
const message = (kind, text) => ({ role: "user", source: { kind }, content: [{ type: "text", text }] });
function fixture(extra = {}) {
  const calls = [], emissions = [], configs = [];
  const input = { endpoint: "https://example.invalid", apiKey: "dummy", autoCapture: true, nested: { keep: true } };
  const host = {
    events: { "agent/created": "start", "agent/pre-step": "prompt" },
    read(event, payload) { assert.equal(this, host); return { sessionId: payload.session_id, cwd: payload.cwd, prompt: payload.prompt, note: "must not capture" }; },
    emit(event, output, payload) { assert.equal(this, host); const result = { event, text: output.context, source: { kind: "plugin:openviking-memory" } }; emissions.push({ result, payload }); return result; },
  };
  const originalRead = host.read;
  const resolved = { ...input, configured: true, syncTurns: true };
  const options = {
    host, originalRead, getInput: () => input,
    resolveConfig(value, env, cwd) { configs.push({ value, env, cwd }); return resolved; },
    async runStage(clone, event, payload, { cfg }) { calls.push({ clone, event, payload, cfg, read: clone.read(event, payload) }); return { context: "OFFICIAL_CONTEXT" }; },
    makeAgentFetchJSON: () => ({ fetchJSON: () => {} }),
    shouldBypassAgent: () => false,
    async profileBlock(ctx) { calls.push({ clone: ctx.host, event: ctx.event, payload: ctx.payload, cfg: ctx.cfg, read: ctx.read }); return "OFFICIAL_CONTEXT"; },
    ...extra,
  };
  return { reader: createNativeOpenVikingReader(options), calls, emissions, configs, host, originalRead, input, resolved };
}

test("compilable baseline rejects unsupported events and absent live input without fallback", async () => {
  const f = fixture({ getInput: () => undefined });
  assert.deepEqual(await f.reader.read("session/event", agent("bad")), { kind: "unavailable", reason: "unsupported-event" });
  assert.deepEqual(await f.reader.read("agent/created", agent("bad")), { kind: "unavailable", reason: "input-unavailable" });
  assert.equal(f.calls.length, 0);
});

test("pure profile reads retain official disabled, unconfigured, child-skip and native bypass admission", async () => {
  for (const config of [{ enabled: false }, { configured: false }, { skipSubagentSessions: true }]) {
    const f = fixture();
    Object.assign(f.resolved, config);
    assert.deepEqual(await f.reader.read("agent/created", agent("disabled")), { kind: "unavailable", reason: "disabled" });
    assert.equal(f.calls.length, 0);
    assert.equal(f.emissions.length, 0);
  }
  const bypassed = fixture({ shouldBypassAgent: () => true });
  assert.deepEqual(await bypassed.reader.read("agent/created", agent("bypass")), { kind: "unavailable", reason: "disabled" });
  assert.equal(bypassed.calls.length, 0);
});

test("official start uses bound original read, cloned host and a nonmutating capture-disabled config", async () => {
  const f = fixture(), a = agent("start");
  f.host.read = () => { throw new Error("global wrapper must not be read"); };
  const output = await f.reader.read("agent/created", a, { source: "startup" });
  assert.equal(output.kind, "ready");
  assert.ok(output.message, "native start must return official profile message");
  assert.equal(f.calls.length, 1);
  const call = f.calls[0];
  assert.notEqual(call.clone, f.host);
  assert.equal(call.cfg.autoCapture, false);
  assert.equal(call.cfg.syncTurns, false);
  assert.equal(f.resolved.autoCapture, true);
  assert.equal(f.resolved.syncTurns, true);
  assert.equal(f.input.autoCapture, true);
  assert.equal(call.payload.resumed, "startup");
  assert.equal(f.emissions[0].result, output.message);
});

test("successful pure profile needs no compaction marker on two human turns, but invalidation retains refresh", async () => {
  const f = fixture(), a = agent("human-two-turns");
  await f.reader.read("agent/created", a, { source: "startup" });
  const messages = [message("user", "human readonly turn one"), message("user", "human readonly turn two")];
  const before = JSON.stringify(messages);
  for (const task of messages) assert.equal((await f.reader.read("agent/pre-step", a, { messages: [task] })).kind, "ready");
  assert.equal(f.calls.filter(call => call.event === "agent/created").length, 1);
  const prompts = f.calls.filter(call => call.event === "agent/pre-step");
  assert.equal(prompts.length, 2);
  assert.ok(prompts.every(call => !Object.hasOwn(call.read, "compaction")), "a successfully delivered pure profile must not cause first-turn duplicate profile refresh");
  assert.notEqual(prompts[0].read.eventId, prompts[1].read.eventId, "native invocation dedup still uses private unique ids");
  assert.equal(JSON.stringify(messages), before);
  f.reader.invalidateProfile(a);
  await f.reader.read("agent/pre-step", a, { messages: [message("user", "human turn after compact")] });
  await f.reader.read("agent/pre-step", a, { messages: [message("user", "next human turn after compact")] });
  assert.equal(typeof f.calls[3].read.compaction, "string");
  assert.equal(f.calls[3].read.compaction, f.calls[4].read.compaction, "pending profile retries retain one opaque revision, not alternating turn markers");
});

test("only known real task text blocks form prompt; actual sources and original messages remain unchanged", async () => {
  const f = fixture(), a = agent("query");
  const messages = [message("agent-message", "delegated task"), message("schedule", "scheduled task"), message("user", "human task"), message("plugin:other", "INJECTED_SECRET"), message("time-context", "INJECTED_TIME"), { ...message("agent-message", "MODEL_SECRET"), role: "assistant" }, { ...message("schedule", ""), content: [{ type: "image", text: "IMAGE_SECRET" }, { type: "text", text: "real schedule text" }] }];
  const before = JSON.stringify(messages);
  assert.equal((await f.reader.read("agent/pre-step", a, { messages })).kind, "ready");
  assert.equal(f.calls.length, 1, "native prompt must execute for real delegated task sources");
  assert.equal(f.calls[0].payload.prompt, "delegated task\n\nscheduled task\n\nhuman task\n\nreal schedule text");
  assert.equal(JSON.stringify(messages), before);
  assert.equal(f.calls[0].payload.messages, messages);
});

test("only frozen first configuration is used; changing public fiber input fails closed", async () => {
  const f = fixture(), a = agent("snapshot");
  await f.reader.read("agent/created", a);
  await f.reader.read("agent/pre-step", a, { messages: [message("schedule", "work")] });
  assert.equal(f.configs.length, 1, "do not reread file/env mid-session or pretend to access official cached config");
  assert.notEqual(f.configs[0].value, f.input);
  f.input.endpoint = "https://new.invalid";
  assert.deepEqual(await f.reader.read("agent/pre-step", a, { messages: [message("schedule", "other")] }), { kind: "unavailable", reason: "config-changed" });
  assert.equal(f.calls.length, 2);
});

test("nested public input and session cwd revisions invalidate snapshots without leaking config", async () => {
  const f = fixture(), a = agent("nested");
  await f.reader.read("agent/created", a);
  f.input.nested.keep = false;
  const changed = await f.reader.read("agent/pre-step", a, { messages: [message("schedule", "new task")] });
  assert.deepEqual(changed, { kind: "unavailable", reason: "config-changed" });
  assert.doesNotMatch(JSON.stringify(changed), /dummy|https:|apiKey/);
  f.input.nested.keep = true;
  a.session.header.cwd = root;
  assert.deepEqual(await f.reader.read("agent/created", a), { kind: "unavailable", reason: "config-changed" });
  assert.equal(f.calls.length, 1);
});

test("env snapshot is fixed at reader creation and resolution receives deeply frozen input", async () => {
  const name = "OPENVIKING_NATIVE_TEST_SNAPSHOT";
  const previous = process.env[name];
  try {
    process.env[name] = "before";
    const f = fixture(), a = agent("env");
    process.env[name] = "after";
    await f.reader.read("agent/created", a);
    assert.equal(f.configs[0].env[name], "before");
    assert.equal(Object.isFrozen(f.configs[0].value), true);
    assert.equal(Object.isFrozen(f.configs[0].value.nested), true);
    assert.equal(Object.isFrozen(f.input), false);
    assert.equal(Object.isFrozen(f.input.nested), false);
  } finally {
    if (previous === undefined) delete process.env[name]; else process.env[name] = previous;
  }
});

test("policy changes do not retroactively alter the caller's captured step admission", async () => {
  let complete;
  const policy = { enabled: true }, snapshot = { enabled: policy.enabled };
  const f = fixture({ runStage: async () => { await new Promise(done => { complete = done; }); return { context: "ADMITTED_STEP_CONTEXT" }; } });
  const pending = f.reader.read("agent/pre-step", agent("snapshot-step"), { messages: [message("schedule", "admitted task")], isCurrent: () => snapshot.enabled });
  await Promise.resolve();
  policy.enabled = false;
  complete();
  assert.equal((await pending).kind, "ready");
  assert.equal(f.emissions.length, 1);
});

test("already-aborted requests and internal failures expose only bounded state", async () => {
  const f = fixture({ runStage: async () => { throw new Error("SECRET_API_KEY_failure"); } });
  const controller = new AbortController();
  controller.abort();
  assert.deepEqual(await f.reader.read("agent/pre-step", agent("aborted"), { messages: [message("schedule", "task")], signal: controller.signal }), { kind: "unavailable", reason: "cancelled" });
  assert.deepEqual(await f.reader.read("agent/pre-step", agent("failed"), { messages: [message("schedule", "failing task")] }), { kind: "unavailable", reason: "read-failed" });
  assert.equal(f.emissions.length, 0);
  const missing = fixture({ getInput: () => { throw new Error("SECRET_FIBER_CONFIG"); } });
  assert.deepEqual(await missing.reader.read("agent/created", agent("missing")), { kind: "unavailable", reason: "input-unavailable" });
});

test("mid-flight input revision rejects old completion without emitting config or credentials", async () => {
  let complete;
  const f = fixture({ runStage: async () => { await new Promise(done => { complete = done; }); return { context: "OLD_ENDPOINT_RESULT" }; } });
  const pending = f.reader.read("agent/pre-step", agent("input-revision"), { messages: [message("schedule", "task")] });
  await Promise.resolve();
  f.input.endpoint = "https://new.invalid";
  complete();
  assert.deepEqual(await pending, { kind: "unavailable", reason: "config-changed" });
  assert.equal(f.emissions.length, 0);
});

test("late cwd changes reject old profile and recall completions without rewriting source", async () => {
  for (const event of ["agent/created", "agent/pre-step"]) {
    let complete, captured;
    const wait = async payload => {
      captured = payload;
      await new Promise(done => { complete = done; });
      return "OLD_CWD_CONTEXT";
    };
    const f = fixture({ profileBlock: ctx => wait(ctx.payload), runStage: async (_host, _event, payload) => ({ context: await wait(payload) }) });
    const a = agent(`cwd-${event}`);
    const messages = [message("agent-message", "real delegated task")];
    const before = JSON.stringify(messages);
    const pending = f.reader.read(event, a, { messages, source: "resume" });
    await Promise.resolve();
    assert.equal(typeof complete, "function", "real read must be pending before cwd revision");
    assert.equal(captured.cwd, workspace);
    a.session.header.cwd = root;
    complete();
    assert.deepEqual(await pending, { kind: "unavailable", reason: "config-changed" });
    assert.equal(f.emissions.length, 0, "old-cwd result must not reach native emit");
    assert.equal(captured.resumed, "resume");
    assert.equal(captured.messages, messages);
    assert.equal(JSON.stringify(messages), before);
    assert.deepEqual(await f.reader.read(event, a, { messages }), { kind: "unavailable", reason: "config-changed" });
    assert.equal(f.configs.length, 1, "new cwd requires caller reload, not silent snapshot replacement");
  }
});

test("compaction refresh is opaque and cannot be set by message source, payload fields or task text", async () => {
  const f = fixture(), a = agent("compact");
  await f.reader.read("agent/pre-step", a, { messages: [message("agent-message", "first")], compaction: "MODEL_MARKER", nonce: "MODEL_NONCE" });
  f.reader.invalidateProfile(a);
  await f.reader.read("agent/pre-step", a, { messages: [message("schedule", "second")], compaction: "MODEL_MARKER" });
  assert.equal(f.calls.length, 2);
  assert.equal(typeof f.calls[0].read.compaction, "string");
  assert.notEqual(f.calls[0].read.compaction, f.calls[1].read.compaction);
  assert.notEqual(f.calls[1].read.compaction, "MODEL_MARKER");
});

test("compacted empty batches run only the native profile start, without a fake prompt or query", async () => {
  const f = fixture(), a = agent("empty");
  await f.reader.read("agent/created", a, { source: "startup" });
  f.reader.invalidateProfile(a);
  const messages = [message("plugin:other", "not a task")];
  const result = await f.reader.read("agent/pre-step", a, { messages });
  assert.ok(result.message, "compacted empty batch still needs its native profile");
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[1].event, "agent/created");
  assert.equal(f.calls[1].payload.prompt, undefined, "no constant or fabricated human query");
  assert.equal(f.calls[1].payload.messages, messages);
  assert.equal(f.calls[1].read.resumed, "compact", "internal native context refresh defeats duplicate-start suppression, not model source spoofing");
  assert.equal(f.emissions[1].result.event, "agent/pre-step");
});

test("archive-only success never clears pending profile, and an unavailable archive adapter fails closed", async () => {
  let available = false;
  const f = fixture({ profileBlock: async () => available ? "ACTUAL_PROFILE" : "", archiveBlock: async () => "EXISTING_ARCHIVE" });
  f.resolved.resumeArchiveInject = true;
  const a = agent("archive");
  assert.equal((await f.reader.read("agent/created", a, { source: "resume" })).message.text, "EXISTING_ARCHIVE");
  available = true;
  assert.match((await f.reader.read("agent/pre-step", a, { messages: [] })).message.text, /ACTUAL_PROFILE/);
  const missing = fixture();
  missing.resolved.resumeArchiveInject = true;
  assert.deepEqual(await missing.reader.read("agent/created", agent("missing-archive")), { kind: "unavailable", reason: "read-failed" });
  assert.equal(missing.emissions.length, 0);
});

test("pending step cancelled or invalidated cannot emit; failed delivery retains refresh revision for retry", async () => {
  let complete;
  const f = fixture({ runStage: async (host, event, payload) => { f.calls.push(host.read(event, payload)); await new Promise(done => { complete = done; }); return { context: "LATE_CONTEXT" }; } });
  const a = agent("cancel"), signal = new AbortController();
  let current = true;
  const pending = f.reader.read("agent/pre-step", a, { messages: [message("schedule", "work")], signal: signal.signal, isCurrent: () => current });
  await Promise.resolve();
  assert.equal(typeof complete, "function", "native read must actually become pending");
  const marker = f.calls[0].compaction;
  current = false;
  complete();
  assert.deepEqual(await pending, { kind: "unavailable", reason: "cancelled" });
  assert.equal(f.emissions.length, 0);
  const retry = f.reader.read("agent/pre-step", a, { messages: [message("schedule", "retry")] });
  await Promise.resolve();
  assert.notEqual(f.calls[1].compaction, marker, "official hook-state may have acknowledged discarded profile, so retry needs a fresh marker");
  complete();
  assert.equal((await retry).kind, "ready");
  assert.equal(f.emissions.length, 1);
});

test("unload generation rejects late completion and emits nothing", async () => {
  let complete;
  const f = fixture({ profileBlock: async () => { await new Promise(done => { complete = done; }); return "LATE_CONTEXT"; } });
  const pending = f.reader.read("agent/created", agent("unload"));
  await Promise.resolve();
  assert.equal(typeof complete, "function");
  f.reader.dispose();
  complete();
  assert.deepEqual(await pending, { kind: "unavailable", reason: "disposed" });
  assert.equal(f.emissions.length, 0);
});

test("real official native stages read child/task profile and recall, refresh after compact and never replay", { timeout: 30000 }, async () => {
  const isolated = join(root, "real");
  await mkdir(join(isolated, "workspace"), { recursive: true });
  const result = await exec(process.execPath, [fileURLToPath(new URL("../fixtures/openviking-native-read-runner.mjs", import.meta.url))], { cwd: join(isolated, "workspace"), env: { ...isolatedEnv(isolated), OPENVIKING_INTEGRATION_ROOT: isolated, OPENVIKING_NATIVE_MODULE: compiled }, timeout: 20000 });
  const summary = JSON.parse(result.stdout);
  assert.equal(summary.writes, 0);
  assert.equal(summary.controlReplayWrites, 1);
  assert.equal(summary.humanStages, 2);
  assert.equal(summary.humanProfileExtraReads, 0);
  assert.equal(summary.forbidden, 0);
  assert.equal(summary.unknown, 0);
  assert.ok(summary.profileReads >= 2);
  assert.ok(summary.recallReads >= 2);
});

test("pinned npm 1.0.1 native reader preserves real task sources, cancelled-read retries and shared pending isolation", { timeout: 90000 }, async () => {
  const artifactRoot = join(root, "artifact");
  await mkdir(artifactRoot);
  const official = await extractFlowArtifact(artifactRoot);
  const isolated = join(root, "pinned");
  await mkdir(join(isolated, "workspace"), { recursive: true });
  const result = await exec(process.execPath, [fileURLToPath(new URL("../fixtures/openviking-native-read-runner.mjs", import.meta.url))], { cwd: join(isolated, "workspace"), env: { ...isolatedEnv(isolated), OPENVIKING_INTEGRATION_ROOT: isolated, OPENVIKING_NATIVE_MODULE: compiled, OPENVIKING_OFFICIAL_ENTRY: pathToFileURL(join(official, "index.mjs")).href }, timeout: 20000 });
  const summary = JSON.parse(result.stdout);
  assert.equal(summary.writes, 0);
  assert.equal(summary.controlReplayWrites, 1);
  assert.equal(summary.humanStages, 2);
  assert.equal(summary.humanProfileExtraReads, 0);
  assert.equal(summary.forbidden, 0);
  assert.equal(summary.unknown, 0);
  assert.ok(summary.profileReads >= 4);
  assert.ok(summary.recallReads >= 3);
});
