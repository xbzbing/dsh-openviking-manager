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
  const calls = [], emissions = [], configs = [], profiles = [], meta = {};
  const input = { endpoint: "https://example.invalid", apiKey: "dummy", autoCapture: true, nested: { keep: true } };
  const host = {
    events: { "agent/created": "start", "agent/pre-step": "prompt" },
    read(event, payload) { assert.equal(this, host); meta.payload = payload; meta.read = { sessionId: payload.session_id, cwd: payload.cwd, prompt: payload.prompt, note: "must not capture" }; return meta.read; },
    emit(event, output, payload) { assert.equal(this, host); const result = { event, text: output.context, source: { kind: "plugin:openviking-memory" } }; emissions.push({ result, payload }); return result; },
  };
  const originalRead = host.read;
  const resolved = { ...input, configured: true, syncTurns: true };
  const options = {
    host, originalRead, getInput: () => input,
    resolveConfig(value, env, cwd) { configs.push({ value, env, cwd }); return resolved; },
    async recallDetailsForPrompt(fetchJSON, cfg, prompt, cwd, log, recallOptions) { calls.push({ event: "agent/pre-step", payload: meta.payload, cfg, read: meta.read, fetchJSON, cwd, log, recallOptions }); assert.equal(prompt, meta.payload.prompt); return { block: "OFFICIAL_CONTEXT" }; },
    makeAgentFetchJSON: () => ({ fetchJSON: () => {} }),
    shouldBypassAgent: () => false,
    async profileBlock(ctx) { profiles.push(ctx); if (ctx.event === "agent/created") calls.push({ clone: ctx.host, event: ctx.event, payload: ctx.payload, cfg: ctx.cfg, read: ctx.read }); return "OFFICIAL_PROFILE"; },
    ...extra,
  };
  return { reader: createNativeOpenVikingReader(options), calls, emissions, configs, profiles, meta, host, originalRead, input, resolved };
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
  assert.equal(f.profiles.length, 1, "recall success does not trigger another profile read");
  assert.equal(JSON.stringify(messages), before);
  f.reader.invalidateProfile(a);
  await f.reader.read("agent/pre-step", a, { messages: [message("user", "human turn after compact")] });
  await f.reader.read("agent/pre-step", a, { messages: [message("user", "next human turn after compact")] });
  assert.equal(f.profiles.length, 2, "the pure profile helper acknowledges exactly one refreshed profile");
  assert.ok(f.calls.slice(3).every(call => !Object.hasOwn(call.read, "compaction")), "do not manufacture mixed-flow acknowledgement markers");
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

test("the frozen configuration stays stable until a public input revision resolves a new snapshot", async () => {
  const f = fixture(), a = agent("snapshot");
  await f.reader.read("agent/created", a);
  await f.reader.read("agent/pre-step", a, { messages: [message("schedule", "work")] });
  assert.equal(f.configs.length, 1, "do not reread file/env mid-session or pretend to access official cached config");
  assert.notEqual(f.configs[0].value, f.input);
  f.input.endpoint = "https://new.invalid";
  assert.deepEqual(f.reader.status(a), { kind: "unavailable", reason: "config-changed" });
  assert.equal((await f.reader.read("agent/pre-step", a, { messages: [message("schedule", "other")] })).kind, "ready");
  assert.equal(f.calls.length, 3);
  assert.equal(f.configs.length, 2);
  assert.equal(f.configs[1].value.endpoint, "https://new.invalid");
});

test("nested public input and session cwd revisions invalidate snapshots without leaking config", async () => {
  const f = fixture(), a = agent("nested");
  await f.reader.read("agent/created", a);
  f.input.nested.keep = false;
  const changed = await f.reader.read("agent/pre-step", a, { messages: [message("schedule", "new task")] });
  assert.equal(changed.kind, "ready");
  assert.doesNotMatch(JSON.stringify(changed), /dummy|https:|apiKey/);
  f.input.nested.keep = true;
  a.session.header.cwd = root;
  assert.deepEqual(f.reader.status(a), { kind: "unavailable", reason: "config-changed" });
  assert.equal((await f.reader.read("agent/created", a)).kind, "ready");
  assert.equal(f.configs.length, 3);
  assert.equal(f.configs[2].cwd, root);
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
  let complete, entered;
  const pendingRead = new Promise(done => { entered = done; });
  const policy = { enabled: true }, snapshot = { enabled: policy.enabled };
  const f = fixture({ recallDetailsForPrompt: async () => { await new Promise(done => { complete = done; entered(); }); return { block: "ADMITTED_STEP_CONTEXT" }; } });
  const pending = f.reader.read("agent/pre-step", agent("snapshot-step"), { messages: [message("schedule", "admitted task")], isCurrent: () => snapshot.enabled });
  await pendingRead;
  policy.enabled = false;
  complete();
  assert.equal((await pending).kind, "ready");
  assert.equal(f.emissions.length, 1);
});

test("already-aborted requests and internal failures expose only bounded state", async () => {
  const f = fixture({ recallDetailsForPrompt: async () => { throw new Error("SECRET_API_KEY_failure"); } });
  const controller = new AbortController();
  controller.abort();
  assert.deepEqual(await f.reader.read("agent/pre-step", agent("aborted"), { messages: [message("schedule", "task")], signal: controller.signal }), { kind: "unavailable", reason: "cancelled" });
  assert.deepEqual(await f.reader.read("agent/pre-step", agent("failed"), { messages: [message("schedule", "failing task")] }), { kind: "unavailable", reason: "read-failed" });
  assert.equal(f.emissions.length, 0);
  const missing = fixture({ getInput: () => { throw new Error("SECRET_FIBER_CONFIG"); } });
  assert.deepEqual(await missing.reader.read("agent/created", agent("missing")), { kind: "unavailable", reason: "input-unavailable" });
});

test("mid-flight input revision rejects old completion without emitting config or credentials", async () => {
  let complete, entered;
  const pendingRead = new Promise(done => { entered = done; });
  const f = fixture({ recallDetailsForPrompt: async () => { await new Promise(done => { complete = done; entered(); }); return { block: "OLD_ENDPOINT_RESULT" }; } });
  const pending = f.reader.read("agent/pre-step", agent("input-revision"), { messages: [message("schedule", "task")] });
  await pendingRead;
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
    const f = fixture({ profileBlock: ctx => wait(ctx.payload), recallDetailsForPrompt: async () => ({ block: "RECALL" }) });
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
    const recovered = f.reader.read(event, a, { messages });
    await Promise.resolve();
    complete();
    assert.equal((await recovered).kind, "ready");
    assert.equal(f.configs.length, 2, "the subsequent invocation resolves current cwd without reusing the rejected config");
  }
});

test("a late recall from an old cwd is discarded before a fresh current-cwd invocation recovers", async () => {
  let release, entered;
  const pendingRead = new Promise(done => { entered = done; });
  let first = true;
  const f = fixture({ recallDetailsForPrompt: async (_fetchJSON, _cfg, _prompt, cwd) => {
    if (first) { first = false; assert.equal(cwd, workspace); entered(); await new Promise(done => { release = done; }); }
    return { block: cwd === workspace ? "OLD_RECALL" : "NEW_RECALL" };
  } });
  const a = agent("late-recall-cwd");
  await f.reader.read("agent/created", a);
  const delivered = f.emissions.length;
  const old = f.reader.read("agent/pre-step", a, { messages: [message("agent-message", "task")] });
  await pendingRead;
  a.session.header.cwd = root;
  assert.deepEqual(f.reader.status(a), { kind: "unavailable", reason: "config-changed" });
  release();
  assert.deepEqual(await old, { kind: "unavailable", reason: "config-changed" });
  assert.equal(f.emissions.length, delivered, "old-cwd recall is not emitted");
  const fresh = await f.reader.read("agent/pre-step", a, { messages: [message("agent-message", "task")] });
  assert.match(fresh.message.text, /NEW_RECALL/);
  assert.doesNotMatch(fresh.message.text, /OLD_RECALL/);
  assert.equal(f.configs[1].cwd, root);
  assert.equal(f.reader.status(a).kind, "ready");
});

test("profile refresh acknowledgement cannot be set by message source, payload fields or task text", async () => {
  const f = fixture(), a = agent("compact");
  await f.reader.read("agent/pre-step", a, { messages: [message("agent-message", "first")], compaction: "MODEL_MARKER", nonce: "MODEL_NONCE" });
  f.reader.invalidateProfile(a);
  await f.reader.read("agent/pre-step", a, { messages: [message("schedule", "second")], compaction: "MODEL_MARKER" });
  assert.equal(f.calls.length, 2);
  assert.equal(f.profiles.length, 2);
  assert.ok(f.calls.every(call => !Object.hasOwn(call.read, "compaction")), "model marker never controls native profile acknowledgement");
  assert.equal((await f.reader.read("agent/pre-step", a, { messages: [] })).message, undefined, "a delivered pure profile is not injected again on an empty continuation");
});

test("compacted empty batches run only the native profile start, without a fake prompt or query", async () => {
  const f = fixture(), a = agent("empty");
  await f.reader.read("agent/created", a, { source: "startup" });
  f.reader.invalidateProfile(a);
  const messages = [message("plugin:other", "not a task")];
  const result = await f.reader.read("agent/pre-step", a, { messages });
  assert.ok(result.message, "compacted empty batch still needs its native profile");
  assert.equal(f.profiles.length, 2);
  assert.equal(f.calls.length, 1, "empty refresh does not call native recall");
  assert.equal(f.profiles[1].payload.prompt, undefined, "no constant or fabricated human query");
  assert.equal(f.profiles[1].payload.messages, messages);
  assert.equal(f.profiles[1].read.resumed, undefined, "pure profile refresh needs no spoofed resume metadata");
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

test("pending step cancelled or invalidated cannot emit; failed delivery retains pure profile for retry", async () => {
  let complete, entered;
  let pendingRead = new Promise(done => { entered = done; });
  const f = fixture({ recallDetailsForPrompt: async () => { f.calls.push(f.meta.read); await new Promise(done => { complete = done; entered(); }); return { block: "LATE_CONTEXT" }; } });
  const a = agent("cancel"), signal = new AbortController();
  let current = true;
  const pending = f.reader.read("agent/pre-step", a, { messages: [message("schedule", "work")], signal: signal.signal, isCurrent: () => current });
  await pendingRead;
  assert.equal(typeof complete, "function", "native read must actually become pending");
  assert.equal(f.profiles.length, 1);
  current = false;
  complete();
  assert.deepEqual(await pending, { kind: "unavailable", reason: "cancelled" });
  assert.equal(f.emissions.length, 0);
  pendingRead = new Promise(done => { entered = done; });
  const retry = f.reader.read("agent/pre-step", a, { messages: [message("schedule", "retry")] });
  await pendingRead;
  assert.equal(f.profiles.length, 2, "discarded delivery must retry the profile even for the same query");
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

test("a superseded read cannot re-mark an already delivered newer profile as pending", async () => {
  let release, entered;
  const waiting = new Promise(done => { entered = done; });
  let first = true;
  const f = fixture({ recallDetailsForPrompt: async () => {
    if (first) { first = false; entered(); await new Promise(done => { release = done; }); }
    return { block: "RECALL" };
  } });
  const a = agent("superseded-profile");
  const old = f.reader.read("agent/pre-step", a, { messages: [message("user", "old")] });
  await waiting;
  assert.equal((await f.reader.read("agent/pre-step", a, { messages: [message("user", "new")] })).kind, "ready");
  const deliveredProfiles = f.profiles.length;
  release();
  assert.equal((await old).kind, "unavailable");
  assert.equal((await f.reader.read("agent/pre-step", a, { messages: [] })).message, undefined);
  assert.equal(f.profiles.length, deliveredProfiles, "late cancellation must not invalidate a newer profile acknowledgement");
});

test("direct native recall preserves the official compressor and session-aware configuration", async () => {
  const f = fixture(), a = agent("compressor-context"), controller = new AbortController();
  Object.assign(f.resolved, { recallLedger: true, recallQueryExpansion: "auto", recallQueryFilters: [{ match: "task" }] });
  const compressor = { marker: "official compressor" };
  let compressedContext;
  f.host.compress = async (cfg, log, ctx) => { compressedContext = ctx; assert.equal(cfg, ctx.cfg); assert.equal(log, ctx.log); return compressor; };
  const task = message("agent-message", "task");
  await f.reader.read("agent/pre-step", a, { messages: [task], signal: controller.signal });
  const call = f.calls[0];
  assert.equal(call.recallOptions.sessionId, a.session.id);
  assert.equal(call.recallOptions.runCompressor, compressor);
  assert.equal(call.cfg.recallLedger, true);
  assert.equal(call.cfg.recallQueryExpansion, "auto");
  assert.deepEqual(call.cfg.recallQueryFilters, f.resolved.recallQueryFilters);
  assert.equal(compressedContext.payload.agent, a);
  assert.equal(compressedContext.payload.signal, controller.signal);
  assert.equal(compressedContext.payload.messages[0], task);
  assert.equal(call.cfg.autoCapture, false);
});

test("the last delivered same-query recall is reused without storing failed or cancelled results", async () => {
  const f = fixture(), a = agent("same-query");
  const first = await f.reader.read("agent/pre-step", a, { messages: [message("user", "repeat this task")] });
  const second = await f.reader.read("agent/pre-step", a, { messages: [message("user", "repeat this task")] });
  assert.match(first.message.text, /OFFICIAL_CONTEXT/);
  assert.match(second.message.text, /OFFICIAL_CONTEXT/);
  assert.equal(f.calls.length, 1, "preserve official prompt's same-query recall reuse with one bounded per-agent entry");
  assert.equal(f.profiles.length, 1);
});

test("same-query cache excludes cancelled results and has a fixed retained byte budget", async () => {
  const controller = new AbortController();
  let calls = 0;
  const f = fixture({ recallDetailsForPrompt: async () => {
    if (++calls === 1) controller.abort();
    return { block: "RECALL" };
  } });
  const a = agent("cancel-cache"), messages = [message("user", "task")];
  assert.equal((await f.reader.read("agent/pre-step", a, { messages, signal: controller.signal })).kind, "unavailable");
  assert.equal((await f.reader.read("agent/pre-step", a, { messages })).kind, "ready");
  assert.equal(calls, 2, "cancelled same-query results cannot enter the delivered cache");
  let largeCalls = 0;
  const large = fixture({ recallDetailsForPrompt: async () => { largeCalls++; return { block: "x".repeat(256 * 1024) }; } });
  const b = agent("large-cache");
  for (let i = 0; i < 2; i++) assert.equal((await large.reader.read("agent/pre-step", b, { messages })).kind, "ready");
  assert.equal(largeCalls, 2, "oversized context is delivered but not retained in the per-agent cache");
});

for (const held of ["profile", "archive", "compressor"]) {
  for (const cancellation of ["abort", "dispose"]) {
    test(`${cancellation} during ${held} does not dispatch a new native read stage after settlement`, async () => {
      let entered, release;
      const started = new Promise(done => { entered = done; });
      let holdOnce = true;
      const stages = [];
      const stage = async name => {
        stages.push(name);
        if (name === held && holdOnce) { holdOnce = false; entered(); await new Promise(done => { release = done; }); }
      };
      const f = fixture({
        profileBlock: async () => { await stage("profile"); return "OFFICIAL_PROFILE"; },
        archiveBlock: async () => { await stage("archive"); return "EXISTING_ARCHIVE"; },
        recallDetailsForPrompt: async () => { await stage("recall"); return { block: "RECALL" }; },
      });
      f.resolved.resumeArchiveInject = true;
      f.host.compress = async () => { await stage("compressor"); return null; };
      const a = agent(`cancel-${held}-${cancellation}`), controller = new AbortController();
      const messages = [message("agent-message", "real task")];
      const pending = f.reader.read("agent/pre-step", a, { messages, signal: controller.signal });
      await started;
      const issued = [...stages];
      if (cancellation === "abort") controller.abort(); else f.reader.dispose();
      assert.equal((await pending).reason, cancellation === "abort" ? "cancelled" : "disposed");
      release();
      await new Promise(done => setImmediate(done));
      assert.deepEqual(stages, issued, "only already-issued work may finish after cancellation");
      assert.equal(f.emissions.length, 0);
      if (cancellation === "abort") {
        const retry = await f.reader.read("agent/pre-step", a, { messages });
        assert.match(retry.message.text, /OFFICIAL_PROFILE/);
        const profileCalls = stages.filter(value => value === "profile").length;
        assert.equal(profileCalls, 2, "the discarded profile was not acknowledged");
        assert.equal((await f.reader.read("agent/pre-step", a, { messages: [] })).message, undefined);
        assert.equal(stages.filter(value => value === "profile").length, profileCalls);
      }
    });
  }
}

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
  const official = await extractFlowArtifact(artifactRoot, "1.0.1");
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
