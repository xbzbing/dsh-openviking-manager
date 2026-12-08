import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { makeManagerRoutes } from "../../lib/manager-api.js";
import { readMemoryProject } from "../../lib/memory-project.js";

const officialEntry = import.meta.resolve("@openviking/dsh-memory-plugin");
const { KNOBS } = await import(new URL("./shared/config-schema.mjs", officialEntry));
const { resolveWorkspaceSettings } = await import(new URL("./shared/plugin-config.mjs", officialEntry));
const { entryPath } = await import(new URL("./shared/workspace-registry.mjs", officialEntry));
const { resolveWorkspaceIdentity } = await import(new URL("./shared/workspace-identity.mjs", officialEntry));
const { resolveConfig } = await import(new URL("./config.mjs", officialEntry));
const installedOfficialDir = fileURLToPath(new URL("./", officialEntry));
const api = "/plugins/dsh-openviking-manager/api";
const shared = { commitTokenThreshold: 100000, commitIdleSeconds: 1800, autoCommitOnCompact: true, sharedUnknown: { keep: true } };
const dsh = { recallLimit: 7, scoreThreshold: 0.5, recallQueryExpansion: "off", timeoutMs: 15000, dshUnknown: ["keep"] };

function git(cwd, ...args) {
  execFileSync("git", args, { cwd, stdio: "pipe" });
}

async function fixture(t, { linked = false, overrides = {}, hostInput, missingBinding = false } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "ovm-commit-workspace-")));
  let server;
  t.after(async () => {
    if (server) {
      server.closeAllConnections();
      await new Promise(done => server.close(done));
    }
    assert.equal(await realpath(root), root);
    assert.ok(root.startsWith(join(await realpath(tmpdir()), "ovm-commit-workspace-")));
    await rm(root, { recursive: true, force: true });
  });
  const checkout = join(root, "checkout");
  await mkdir(checkout);
  git(checkout, "init", "-q");
  git(checkout, "remote", "add", "origin", "git@github.com:example/commit-workspace.git");
  let cwd = checkout;
  if (linked) {
    // An empty commit only in the temporary fixture enables a real git worktree.
    git(checkout, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "fixture");
    cwd = join(root, "linked");
    git(checkout, "worktree", "add", "--detach", "-q", cwd);
  }
  const env = { OPENVIKING_HOME: join(root, "home"), OPENVIKING_STATE_DIR: join(root, "state"), ...overrides };
  const configPath = join(root, "ovcli.conf");
  await writeFile(configPath, JSON.stringify({ api_key: "dummy-workspace-secret", plugin: { ...shared, dsh } }));
  let restarts = 0;
  const routes = new Map(makeManagerRoutes({
    ovcliPath: configPath, ovconfPath: join(root, "ov.conf"), preferencesPath: join(root, "preferences.json"), env,
    restartMemoryPlugin: async () => { restarts++; return { restarted: true, count: 1 }; },
    ...(hostInput !== undefined || missingBinding ? {
      commitContext: () => missingBinding ? undefined : { input: hostInput, officialPackageDir: installedOfficialDir, cwd },
      workspacePaths: () => cwd === checkout ? [cwd] : [cwd, checkout],
    } : {}),
  }).map(route => [route.path, route.handler]));
  server = createServer((req, res) => {
    const handler = routes.get(new URL(req.url, "http://localhost").pathname);
    if (handler) return handler(req, res);
    res.writeHead(404).end("{}");
  });
  await new Promise(done => server.listen(0, "127.0.0.1", done));
  const endpoint = `http://127.0.0.1:${server.address().port}`;
  const request = async (route = "commit-tuning", { method = "GET", body, at = cwd } = {}) => {
    const response = await fetch(`${endpoint}${api}/${route}?cwd=${encodeURIComponent(at)}`, {
      method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, headers: response.headers, body: await response.json() };
  };
  const workspaceFile = async (value, file = "config.json", at = cwd) => {
    await mkdir(join(at, ".openviking"), { recursive: true });
    const path = join(at, ".openviking", file);
    await writeFile(path, JSON.stringify({ version: 1, ...value }));
    return path;
  };
  return { root, cwd, checkout, env, configPath, request, workspaceFile, restarts: () => restarts };
}

test("real manager GET reports a linked worktree commit threshold and its official workspace layer", async t => {
  const f = await fixture(t, { linked: true });
  await f.workspaceFile({ capture: { commit_token_threshold: 200000 } }, "config.json", f.checkout);
  const workspacePath = await f.workspaceFile({ capture: { commit_token_threshold: 300000 }, labels: { unknown: "keep" } });
  const configBefore = await readFile(f.configPath, "utf8");
  const workspaceBefore = await readFile(workspacePath, "utf8");
  const response = await f.request();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.body.value.kind, "ready");
  const threshold = response.body.value.knobs.commitTokenThreshold;
  assert.equal(threshold.value, 300000);
  assert.equal(threshold.source, "workspace");
  assert.equal(threshold.workspaceLayer, "config.json (workspace)");
  assert.equal(threshold.fileValue, null);
  assert.equal(await readFile(f.configPath, "utf8"), configBefore);
  assert.equal(await readFile(workspacePath, "utf8"), workspaceBefore);
  assert.equal(f.restarts(), 0);
  assert.equal(JSON.stringify(response.body).includes("dummy-workspace-secret"), false);
  const checkoutResponse = await f.request("commit-tuning", { at: f.checkout });
  assert.equal(checkoutResponse.body.value.knobs.commitTokenThreshold.value, 200000);
});

test("official local and registry layers outrank team config, and env remains the highest source", async t => {
  const f = await fixture(t, { linked: true });
  await f.workspaceFile({ capture: { commit_token_threshold: 200000 } });
  const localPath = await f.workspaceFile({ capture: { commit_token_threshold: 400000 } }, "config.local.json");
  const local = await f.request();
  assert.equal(local.status, 200);
  assert.equal(local.body.value.knobs.commitTokenThreshold.value, 400000);
  assert.equal(local.body.value.knobs.commitTokenThreshold.source, "workspace");
  assert.equal(local.body.value.knobs.commitTokenThreshold.workspaceLayer, "config.local.json (workspace)");

  // Ask the official identity/registry modules for the slot; do not reproduce
  // their git/worktree mapping or touch the real user's registry.
  const registryPath = entryPath(f.cwd, f.env, resolveWorkspaceIdentity({ cwd: f.cwd, env: f.env }));
  await mkdir(join(f.env.OPENVIKING_HOME, "workspaces"), { recursive: true });
  await writeFile(registryPath, JSON.stringify({ version: 1, settings: { capture: { commit_token_threshold: 500000 }, labels: { unknown: "keep" } } }));
  const registryBefore = await readFile(registryPath, "utf8");
  const localBefore = await readFile(localPath, "utf8");
  const registry = await f.request();
  assert.equal(registry.body.value.knobs.commitTokenThreshold.value, 500000);
  assert.equal(registry.body.value.knobs.commitTokenThreshold.source, "workspace");
  assert.equal(registry.body.value.knobs.commitTokenThreshold.workspaceLayer, "registry");

  f.env.OPENVIKING_COMMIT_TOKEN_THRESHOLD = "600000";
  const env = await f.request();
  assert.equal(env.body.value.knobs.commitTokenThreshold.value, 600000);
  assert.equal(env.body.value.knobs.commitTokenThreshold.source, "env");
  assert.equal(env.body.value.knobs.commitTokenThreshold.envOverride, "600000");
  assert.equal(env.body.value.knobs.commitTokenThreshold.workspaceLayer, "");
  assert.equal(await readFile(registryPath, "utf8"), registryBefore);
  assert.equal(await readFile(localPath, "utf8"), localBefore);
  assert.equal(f.restarts(), 0);
});

test("saving and restoring inheritance retain workspace files and unknown shared/DSH keys", async t => {
  const f = await fixture(t);
  const workspacePath = await f.workspaceFile({ capture: { commit_token_threshold: 400000 }, customUnknown: { keep: true } });
  const localPath = await f.workspaceFile({ labels: { unknown: "keep" } }, "config.local.json");
  const workspaceBefore = await readFile(workspacePath, "utf8");
  const localBefore = await readFile(localPath, "utf8");
  const view = await f.request();
  const values = { commitTokenThreshold: 700000, commitIdleSeconds: 0, autoCommitOnCompact: false };
  const saved = await f.request("commit-tuning", { method: "PUT", body: { revision: view.body.value.revision, values } });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.value.save.changed, true);
  assert.equal(saved.body.value.knobs.commitTokenThreshold.value, 400000);
  assert.equal(saved.body.value.knobs.commitTokenThreshold.fileValue, 700000);
  assert.equal(saved.body.value.knobs.commitTokenThreshold.workspaceLayer, "config.json (workspace)");
  let config = JSON.parse(await readFile(f.configPath, "utf8"));
  assert.deepEqual(config.plugin, { ...shared, dsh: { ...dsh, ...values } });

  const restored = await f.request("commit-tuning", {
    method: "PUT", body: { revision: saved.body.value.revision, values: { commitTokenThreshold: null, commitIdleSeconds: null, autoCommitOnCompact: null } },
  });
  assert.equal(restored.status, 200);
  assert.equal(restored.body.value.save.changed, true);
  const knobs = restored.body.value.knobs;
  assert.equal(knobs.commitTokenThreshold.value, 400000);
  assert.equal(knobs.commitTokenThreshold.source, "workspace");
  assert.equal(knobs.commitTokenThreshold.fileValue, null);
  assert.equal(knobs.commitIdleSeconds.value, shared.commitIdleSeconds);
  assert.equal(knobs.commitIdleSeconds.source, "plugin");
  assert.equal(knobs.autoCommitOnCompact.value, shared.autoCommitOnCompact);
  assert.equal(knobs.autoCommitOnCompact.source, "plugin");
  config = JSON.parse(await readFile(f.configPath, "utf8"));
  assert.deepEqual(config.plugin, { ...shared, dsh });
  assert.equal(await readFile(workspacePath, "utf8"), workspaceBefore);
  assert.equal(await readFile(localPath, "utf8"), localBefore);
  assert.equal(f.restarts(), 2);

  Object.assign(f.env, { OPENVIKING_COMMIT_TOKEN_THRESHOLD: "600000", OPENVIKING_COMMIT_IDLE_SECONDS: "7200", OPENVIKING_AUTO_COMMIT_ON_COMPACT: "false" });
  const env = await f.request();
  for (const [key, value] of Object.entries({ commitTokenThreshold: 600000, commitIdleSeconds: 7200, autoCommitOnCompact: false })) {
    assert.equal(env.body.value.knobs[key].value, value);
    assert.equal(env.body.value.knobs[key].source, "env");
    assert.equal(env.body.value.knobs[key].fileValue, null);
  }
});

test("the project report preserves every exposed official workspace mapping and isolation risks", async t => {
  const f = await fixture(t);
  await f.workspaceFile({
    peer: { id: "workspace-peer", source: "{git_remote}" },
    recall: { enabled: false, peer_scope: "all", max_items: 19, score_threshold: 0.7 },
    capture: { enabled: false, commit_token_threshold: 300000 },
  });
  const expected = {
    "peer.id": "workspace-peer", "peer.source": "{git_remote}",
    "recall.enabled": false, "recall.peer_scope": "all", "recall.max_items": 19, "recall.score_threshold": 0.7,
    "capture.enabled": false, "capture.commit_token_threshold": 300000,
  };
  const scope = await f.request("recall-scope");
  assert.equal(scope.status, 200);
  const project = scope.body.value.project;
  assert.equal(project.available, true);
  assert.equal(project.peer, "workspace-peer");
  for (const [key, value] of Object.entries(expected)) {
    assert.ok(KNOBS.some(knob => knob.workspace === key), `${key} must be an official workspace mapping`);
    assert.deepEqual(project.declarations.find(item => item.key === key), { key, value, layer: "config.json (workspace)" });
    assert.deepEqual(project.resolvedWorkspace[key], { value, layer: "config.json (workspace)" });
  }
  assert.deepEqual(project.risks.map(risk => risk.code), ["workspace-scope-all", "workspace-disables-recall", "workspace-disables-capture", "workspace-pins-peer"]);
  const tuning = await f.request("recall-tuning");
  for (const [key, value] of Object.entries({ recallLimit: 19, scoreThreshold: 0.7 })) {
    assert.equal(tuning.body.value[key].value, value);
    assert.equal(tuning.body.value[key].source, "workspace");
    assert.equal(tuning.body.value[key].workspaceLayer, "config.json (workspace)");
  }
  assert.equal(f.restarts(), 0);
});

test("idle and compact have no invented workspace mapping", async t => {
  assert.deepEqual(Object.fromEntries(KNOBS.filter(knob => ["commitTokenThreshold", "commitIdleSeconds", "autoCommitOnCompact"].includes(knob.name))
    .map(knob => [knob.name, knob.workspace])), {
    commitTokenThreshold: "capture.commit_token_threshold", autoCommitOnCompact: undefined, commitIdleSeconds: undefined,
  });
  const f = await fixture(t);
  await f.workspaceFile({ capture: { commit_idle_seconds: 0, auto_commit_on_compact: false } });
  const response = await f.request();
  for (const key of ["commitIdleSeconds", "autoCommitOnCompact"]) {
    assert.equal(response.body.value.knobs[key].value, shared[key]);
    assert.equal(response.body.value.knobs[key].source, "plugin");
    assert.equal(response.body.value.knobs[key].workspaceLayer, "");
  }
  const scope = await f.request("recall-scope");
  assert.deepEqual(scope.body.value.project.declarations, []);
  assert.equal(Object.hasOwn(scope.body.value.project, "resolvedWorkspace"), false);
});

test("manager uses the normalized official workspace threshold while keeping raw diagnostics", async t => {
  const f = await fixture(t);
  await f.workspaceFile({ capture: { commit_token_threshold: 1000.9 } });
  const official = resolveWorkspaceSettings(f.cwd, f.env);
  assert.equal(official.settings.commitTokenThreshold, 1000);
  assert.equal(official.provenance["capture.commit_token_threshold"].value, 1000.9);
  const response = await f.request();
  const threshold = response.body.value.knobs.commitTokenThreshold;
  assert.equal(threshold.value, official.settings.commitTokenThreshold);
  assert.equal(threshold.source, "workspace");
  assert.equal(threshold.workspaceLayer, "config.json (workspace)");
  const scope = await f.request("recall-scope");
  const project = scope.body.value.project;
  assert.equal(project.declarations.find(item => item.key === "capture.commit_token_threshold")?.value, 1000.9);
  assert.deepEqual(project.resolvedWorkspace["capture.commit_token_threshold"], { value: 1000, layer: "config.json (workspace)" });
  assert.ok(project.warnings.some(warning => warning.includes("clamped 'capture.commit_token_threshold'")));
});

test("an invalid official workspace threshold remains diagnostic and never overrides inheritance", async t => {
  const f = await fixture(t);
  await f.workspaceFile({ capture: { commit_token_threshold: true } });
  const official = resolveWorkspaceSettings(f.cwd, f.env);
  assert.equal(Object.hasOwn(official.settings, "commitTokenThreshold"), false);
  assert.equal(official.provenance["capture.commit_token_threshold"].value, true);
  const response = await f.request();
  const threshold = response.body.value.knobs.commitTokenThreshold;
  assert.equal(threshold.value, shared.commitTokenThreshold);
  assert.equal(threshold.source, "plugin");
  assert.equal(threshold.workspaceLayer, "");
  const scope = await f.request("recall-scope");
  const project = scope.body.value.project;
  assert.equal(project.declarations.find(item => item.key === "capture.commit_token_threshold")?.value, true);
  assert.equal(Object.hasOwn(project, "resolvedWorkspace"), false);
  assert.ok(project.warnings.some(warning => warning.includes("ignored 'capture.commit_token_threshold'")));
});

test("recall tuning shares the official canonical workspace projection without altering raw diagnostics", async t => {
  for (const { raw, value, source } of [{ raw: 19.9, value: 19, source: "workspace" }, { raw: true, value: dsh.recallLimit, source: "plugin.dsh" }]) {
    await t.test(`recall.max_items=${raw}`, async t => {
      const f = await fixture(t);
      await f.workspaceFile({ recall: { max_items: raw } });
      const official = resolveWorkspaceSettings(f.cwd, f.env);
      assert.equal(official.settings.recallLimit, source === "workspace" ? value : undefined);
      const tuning = await f.request("recall-tuning");
      assert.equal(tuning.status, 200);
      assert.equal(tuning.body.value.recallLimit.value, value);
      assert.equal(tuning.body.value.recallLimit.source, source);
      assert.equal(tuning.body.value.recallLimit.workspaceLayer, source === "workspace" ? "config.json (workspace)" : "");
      const scope = await f.request("recall-scope");
      const project = scope.body.value.project;
      assert.deepEqual(project.declarations, [{ key: "recall.max_items", value: raw, layer: "config.json (workspace)" }]);
      assert.ok(project.warnings.some(warning => warning.includes("'recall.max_items'")));
      if (source === "workspace") {
        assert.deepEqual(project.resolvedWorkspace["recall.max_items"], { value, layer: "config.json (workspace)" });
      } else {
        assert.equal(Object.hasOwn(project, "resolvedWorkspace"), false);
      }
    });
  }
});

test("host-only project binding uses the exact official workspace schema and manifest instead of cached dev modules", async t => {
  const f = await fixture(t);
  await f.workspaceFile({ min_client_version: "99.0.0", capture: { commit_token_threshold: 1500000 } });
  const input = { cwd: f.cwd, env: f.env, ovcli: {}, ovconfDsh: undefined };
  const dev = await readMemoryProject(input);
  assert.equal(dev.available, true);
  assert.ok(dev.warnings.some(warning => warning.includes("99.0.0")));
  const officialPackageDir = join(f.root, "exact-official");
  await mkdir(officialPackageDir);
  // Keep the real official workspace/settings/peer implementation. Only this
  // temporary copy's canonical range and manifest differ from the dev package.
  await cp(new URL("./shared/", officialEntry), join(officialPackageDir, "shared"), { recursive: true });
  await writeFile(join(officialPackageDir, "package.json"), JSON.stringify({ type: "module", version: "99.0.0" }));
  const schemaPath = join(officialPackageDir, "shared/config-schema.mjs");
  const schema = await readFile(schemaPath, "utf8");
  const updated = schema.replace('max: 1000000, env: "OPENVIKING_COMMIT_TOKEN_THRESHOLD"', 'max: 2000000, env: "OPENVIKING_COMMIT_TOKEN_THRESHOLD"');
  assert.notEqual(updated, schema);
  await writeFile(schemaPath, updated);
  const project = await readMemoryProject({ ...input, officialPackageDir });
  assert.equal(project.available, true);
  assert.equal(project.warnings.some(warning => warning.includes("99.0.0")), false);
  assert.equal(project.resolvedWorkspace?.["capture.commit_token_threshold"]?.value, 1500000);
  assert.equal(project.peer, "github.com-example-commit-workspace");
});

test("a provided missing official project directory never falls back to the dev package", async t => {
  const f = await fixture(t);
  await f.workspaceFile({ capture: { commit_token_threshold: 300000 } });
  const project = await readMemoryProject({
    cwd: f.cwd, env: f.env, ovcli: {}, ovconfDsh: undefined, officialPackageDir: join(f.root, "missing-official"),
  });
  assert.equal(project.available, false);
  assert.deepEqual(project.declarations, []);
  assert.equal(Object.hasOwn(project, "resolvedWorkspace"), false);
});

test("an absent host binding keeps the config face on built-in keys without reading the dev dependency", async t => {
  const f = await fixture(t, { linked: true, missingBinding: true });
  const project = await readMemoryProject({ cwd: f.cwd, env: f.env, ovcli: {}, ovconfDsh: undefined, requireOfficialBinding: true });
  assert.equal(project.available, false);
  assert.equal(project.peer, "");
  const scope = await f.request("recall-scope");
  // The session gate and the mounted fiber are unavailable, but the card still
  // renders from the built-in key set instead of taking the page down.
  assert.equal(scope.status, 200);
  assert.equal(scope.body.ok, true);
  assert.equal(scope.body.value.scope, "all");
  assert.equal(scope.body.value.source, "default");
  assert.equal(scope.body.value.project.available, false);
  assert.equal(JSON.stringify(scope.body).includes("dummy-workspace-secret"), false);
  assert.equal(JSON.stringify(scope.body).includes(f.configPath), false);
  const derived = await f.request("recall-peer/derive");
  assert.equal(derived.status, 200);
  assert.equal(derived.body.value.project.available, false);
  assert.equal(derived.body.value.peerId, "");
  const workspaces = await f.request("workspaces");
  assert.equal(workspaces.status, 200);
  assert.equal(workspaces.body.value.workspaces.length, 2);
  for (const workspace of workspaces.body.value.workspaces) {
    assert.equal(workspace.available, false);
    assert.equal(workspace.userLevelSpace, false);
    assert.deepEqual(workspace.sharedWith, []);
  }
});

async function oracleEnv(f) {
  const ovconfPath = join(f.root, "ov.conf");
  await writeFile(ovconfPath, "{}");
  Object.assign(f.env, { OPENVIKING_CLI_CONFIG_FILE: f.configPath, OPENVIKING_CONFIG_FILE: ovconfPath });
}

test("actual host peer pin outranks env, workspace, file and credential pins in metadata and shared namespaces", async t => {
  const hostInput = { peerId: "actual-host-peer", workspacePeer: false };
  const f = await fixture(t, { linked: true, hostInput, overrides: { OPENVIKING_PEER_ID: "env-peer" } });
  await oracleEnv(f);
  await writeFile(f.configPath, JSON.stringify({ url: "http://127.0.0.1:40000", api_key: "dummy-workspace-secret", actor_peer_id: "credential-peer", plugin: { dsh: { ...dsh, peerId: "file-peer" } } }));
  await f.workspaceFile({ peer: { id: "workspace-peer" } });
  const official = resolveConfig(hostInput, f.env, f.cwd);
  assert.equal(official.peerId, hostInput.peerId);
  const scope = await f.request("recall-scope");
  assert.equal(scope.status, 200);
  assert.equal(scope.body.value.project.peer, official.peerId);
  assert.equal(scope.body.value.project.pinnedPeer, official.peerId);
  assert.equal(scope.body.value.project.risks.some(risk => risk.code === "no-peer"), false);
  const derived = await f.request("recall-peer/derive");
  assert.equal(derived.body.value.peerId, official.peerId);
  const workspaces = await f.request("workspaces");
  assert.equal(workspaces.status, 200);
  assert.equal(workspaces.body.value.workspaces.length, 2);
  for (const workspace of workspaces.body.value.workspaces) {
    assert.equal(workspace.peer, resolveConfig(hostInput, f.env, workspace.path).peerId);
    assert.equal(workspace.userLevelSpace, false);
    assert.deepEqual(workspace.sharedWith, [workspace.path === f.cwd ? f.checkout : f.cwd]);
  }
});

test("actual host peerSource and workspacePeer follow official file/env precedence and user-level sharing", async t => {
  for (const scenario of [
    { name: "host source none", hostInput: { peerSource: "none" } },
    { name: "host disables workspace peer", hostInput: { workspacePeer: false } },
    { name: "host template includes harness", hostInput: { peerSource: "host-{harness}-{git_remote}" } },
    { name: "workspace source outranks host knob", hostInput: { peerSource: "none" }, workspace: { peer: { source: "git" } } },
    { name: "env source outranks host knob", hostInput: { peerSource: "none" }, env: { OPENVIKING_PEER_SOURCE: "cwd" } },
  ]) {
    await t.test(scenario.name, async t => {
      const f = await fixture(t, { linked: true, hostInput: scenario.hostInput, overrides: scenario.env });
      await oracleEnv(f);
      if (scenario.workspace) await f.workspaceFile(scenario.workspace);
      const official = resolveConfig(scenario.hostInput, f.env, f.cwd);
      const scope = await f.request("recall-scope");
      assert.equal(scope.status, 200);
      assert.equal(scope.body.value.project.peer, official.peerId);
      assert.equal(scope.body.value.project.peerOrigin, official.effectivePeer.origin);
      const workspaces = await f.request("workspaces");
      assert.equal(workspaces.status, 200);
      const expected = workspaces.body.value.workspaces.map(workspace => ({ path: workspace.path, peer: resolveConfig(scenario.hostInput, f.env, workspace.path).peerId }));
      for (const workspace of workspaces.body.value.workspaces) {
        assert.equal(workspace.peer, expected.find(item => item.path === workspace.path).peer);
        assert.equal(workspace.userLevelSpace, workspace.peer === "");
        assert.deepEqual(workspace.sharedWith, expected.filter(item => item.path !== workspace.path && item.peer === workspace.peer).map(item => item.path));
      }
    });
  }
});

test("project peers use official credential ranking when the host does not pin a peer", async t => {
  for (const scenario of [
    { name: "credential actor peer", expected: "credential-peer" },
    { name: "file knob ahead of credential peer", filePeer: "file-peer", expected: "file-peer" },
    { name: "workspace knob ahead of file and credential peer", filePeer: "file-peer", workspacePeer: "workspace-peer", expected: "workspace-peer" },
    { name: "CLI credential mode ignores env peer", env: { OPENVIKING_CREDENTIAL_SOURCE: "cli", OPENVIKING_PEER_ID: "env-peer" }, expected: "credential-peer" },
    { name: "unpinned env peer ahead of file credentials", env: { OPENVIKING_PEER_ID: "env-peer" }, expected: "env-peer" },
  ]) {
    await t.test(scenario.name, async t => {
      const f = await fixture(t, { hostInput: {}, overrides: scenario.env });
      await oracleEnv(f);
      await writeFile(f.configPath, JSON.stringify({ url: "http://127.0.0.1:40000", api_key: "dummy-workspace-secret", actor_peer_id: "credential-peer", plugin: { dsh: { ...dsh, ...(scenario.filePeer ? { peerId: scenario.filePeer } : {}) } } }));
      if (scenario.workspacePeer) await f.workspaceFile({ peer: { id: scenario.workspacePeer } });
      const official = resolveConfig({}, f.env, f.cwd);
      assert.equal(official.peerId, scenario.expected);
      const derived = await f.request("recall-peer/derive");
      assert.equal(derived.status, 200);
      assert.equal(derived.body.value.peerId, official.peerId);
      assert.equal(derived.body.value.project.peerOrigin, official.effectivePeer.origin);
      assert.equal(derived.body.value.project.risks.some(risk => risk.code === "no-peer"), false);
    });
  }
});
