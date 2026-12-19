import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm, realpath, cp, readFile, symlink } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { installOpenVikingSessionGate, resolveOpenVikingAdapter } from "../../lib/openviking-gate.js";
import { extractFlowArtifact, isolatedEnv } from "../fixtures/openviking-artifact.mjs";
import { verifySharedFlowContract } from "../../lib/openviking-flow-contract.js";

test("real published 1.0.1 is accepted by the existing adapter resolver", { timeout: 90_000 }, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "ovm-adapter-real-")));
  try {
    const directory = await extractFlowArtifact(root, "1.0.1");
    const code = [
      'globalThis.fetch = () => { throw new Error("adapter test forbids HTTP"); };',
      `const { resolveOpenVikingAdapter } = await import(${JSON.stringify(new URL("../../lib/openviking-gate.js", import.meta.url).href)});`,
      `const result = await resolveOpenVikingAdapter(${JSON.stringify(pathToFileURL(join(directory, "index.mjs")).href)});`,
      'process.stdout.write(JSON.stringify({ kind: result.kind, reason: result.reason, version: result.version }));',
    ].join("\n");
    const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", code], { cwd: root, env: isolatedEnv(root) });
    assert.deepEqual(JSON.parse(stdout), { kind: "flow", version: "1.0.1" });
  } finally {
    assert.equal(await realpath(root), root);
    assert.ok(root.startsWith(join(await realpath(tmpdir()), "ovm-adapter-real-")));
    await rm(root, { recursive: true, force: true });
  }
});

test("only the wrapped read identity and registry identity gate the switch", { timeout: 90_000 }, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "ovm-adapter-real-")));
  try {
    const directory = await extractFlowArtifact(root, "1.0.1");
    const code = [
      'globalThis.fetch = () => { throw new Error("health test forbids HTTP"); };',
      'const { default: assert } = await import("node:assert/strict");',
      `const { resolveOpenVikingAdapter, installOpenVikingSessionGate } = await import(${JSON.stringify(new URL("../../lib/openviking-gate.js", import.meta.url).href)});`,
      `const adapter = await resolveOpenVikingAdapter(${JSON.stringify(pathToFileURL(join(directory, "index.mjs")).href)});`,
      'assert.equal(adapter.kind, "flow"); const host = adapter.host; const originalRead = host.read;',
      'const runtime = { name: "openviking-memory" };',
      'const registry = { get: plugin => plugin === adapter.plugin ? runtime : undefined, forEach: visit => visit(runtime) };',
      'const gate = installOpenVikingSessionGate(registry, () => true, undefined, adapter);',
      'try {',
      'assert.notEqual(host.read, originalRead); const wrapper = host.read; assert.deepEqual(gate.status(), { available: true, kind: "flow" });',
      // Metadata that the manager no longer consumes must not take the switch
      // down: the seam is host.read plus the flow's skip join.
      'const targets = [[host.events, "session/dispose", "start"], [host.facts, "compactionDropsProfile", false], [host.facts, "profileAt", "firstPrompt"], [host, "observe", () => {}], [host, "sessionPrefix", "other-"], [host, "emit", () => null], [host.budgets, "session/dispose", 4000]];',
      'for (const [target, key, value] of targets) {',
      'const descriptor = Object.getOwnPropertyDescriptor(target, key); target[key] = value;',
      'try { assert.deepEqual(gate.status(), { available: true, kind: "flow" }, `unrelated metadata ${key} must not invalidate the switch`); }',
      'finally { if (descriptor) Object.defineProperty(target, key, descriptor); else delete target[key]; }',
      '}',
      // Replacing the wrapper is the one replacement that matters.
      'host.read = () => ({});',
      'assert.deepEqual(gate.status(), { available: false, kind: "unavailable", reason: "adapter-replaced" });',
      'host.read = wrapper;',
      'assert.equal(gate.status().available, true);',
      '} finally { gate.dispose(); }',
      'assert.equal(host.read, originalRead); process.stdout.write("read seam health: PASS");',
    ].join("\n");
    const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", code], { cwd: root, env: isolatedEnv(root) });
    assert.match(stdout, /read seam health: PASS/);
  } finally {
    assert.equal(await realpath(root), root);
    assert.ok(root.startsWith(join(await realpath(tmpdir()), "ovm-adapter-real-")));
    await rm(root, { recursive: true, force: true });
  }
});

async function tempPackage(t, version) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "ovm-adapter-contract-")));
  t.after(async () => {
    assert.equal(await realpath(directory), directory);
    assert.ok((await realpath(directory)).startsWith(join(await realpath(tmpdir()), "ovm-adapter-contract-")));
    await rm(directory, { recursive: true, force: true });
  });
  await writeFile(join(directory, "package.json"), JSON.stringify({ type: "module", version }));
  return { directory, entry: pathToFileURL(join(directory, "index.mjs")).href };
}

test("contract binds the actual module entry, not a nearby verified index", async t => {
  const pkg = await tempPackage(t, "1.0.0");
  await cp(new URL("../../node_modules/@openviking/dsh-memory-plugin/", import.meta.url), pkg.directory, { recursive: true });
  await writeFile(join(pkg.directory, "alternate.mjs"), 'export const marker = "unverified alternate";');
  const alternate = pathToFileURL(join(pkg.directory, "alternate.mjs")).href;
  // Only the nonexecuting verifier is called: no alternate source is imported.
  assert.deepEqual(verifySharedFlowContract(alternate), { kind: "unavailable", reason: "contract-mismatch" });
});

test("an unknown version label alone cannot admit a missing architecture", async (t) => {
  const pkg = await tempPackage(t, "9.9.9");
  assert.deepEqual(await resolveOpenVikingAdapter(pkg.entry), { kind: "unavailable", reason: "adapter-unavailable", version: "9.9.9" });
});

test("a manifest version that is not a semantic version is reported as unknown", async (t) => {
  const pkg = await tempPackage(t, "../../etc/passwd");
  assert.deepEqual(await resolveOpenVikingAdapter(pkg.entry), { kind: "unavailable", reason: "adapter-unavailable", version: "unknown" });
});

test("shared-flow candidates are selected by architecture, not their version prefix", async t => {
  const pkg = await tempPackage(t, "1.0.45");
  const official = new URL("../../node_modules/@openviking/dsh-memory-plugin/", import.meta.url);
  await cp(official, pkg.directory, { recursive: true });
  const manifest = JSON.parse(await readFile(join(pkg.directory, "package.json"), "utf8"));
  await writeFile(join(pkg.directory, "package.json"), JSON.stringify({ ...manifest, version: "1.0.45" }));
  await symlink(new URL("../../node_modules", import.meta.url), join(pkg.directory, "node_modules"), "dir");
  const adapter = await resolveOpenVikingAdapter(pkg.entry);
  assert.equal(adapter.kind, "flow");
  assert.equal(adapter.version, "1.0.45");
  await writeFile(join(pkg.directory, "host.mjs"), 'throw new Error("unverified code must not be imported");');
  assert.deepEqual(await resolveOpenVikingAdapter(pkg.entry), { kind: "unavailable", reason: "contract-mismatch", version: "1.0.45" });
});

test("a legacy 0.5.x runtime package is refused without importing its entry or runtime", async t => {
  const pkg = await tempPackage(t, "0.5.44");
  // The old layout: an entry and a runtime, but none of the shared-flow
  // modules the contract requires. Both would throw if anything imported them.
  globalThis.__ovmLegacyImport = false;
  try {
    await writeFile(join(pkg.directory, "runtime.mjs"), 'globalThis.__ovmLegacyImport = "runtime"; throw new Error("legacy runtime must not be imported");');
    await writeFile(join(pkg.directory, "index.mjs"), 'globalThis.__ovmLegacyImport = "entry"; throw new Error("legacy entry must not be imported");');
    assert.deepEqual(await resolveOpenVikingAdapter(pkg.entry), { kind: "unavailable", reason: "adapter-unavailable", version: "0.5.44" });
    assert.equal(globalThis.__ovmLegacyImport, false, "the legacy entry and runtime must not be imported");
  } finally {
    delete globalThis.__ovmLegacyImport;
  }
});

test("version diagnostics accept complete semver labels and reject malformed or oversized labels", async t => {
  for (const version of ["1.0.0-rc.1+build.2", "0.0.0+build.01", "1.2.3-alpha-1.0"]) {
    const pkg = await tempPackage(t, version);
    assert.deepEqual(await resolveOpenVikingAdapter(pkg.entry), { kind: "unavailable", reason: "adapter-unavailable", version });
  }
  for (const version of ["01.0.0", "1.0.0-01", "1.0.0-..", "1.0.0+", `1.0.0+${"a".repeat(256)}`]) {
    const pkg = await tempPackage(t, version);
    assert.deepEqual(await resolveOpenVikingAdapter(pkg.entry), { kind: "unavailable", reason: "adapter-unavailable", version: "unknown" });
  }
});

test("a supported version label cannot admit a modified seam", async (t) => {
  const pkg = await tempPackage(t, "1.0.0");
  const official = new URL("../../node_modules/@openviking/dsh-memory-plugin/", import.meta.url);
  await cp(official, pkg.directory, { recursive: true });
  // Whatever label the copied manifest carries, the broken seam decides.
  const { version } = JSON.parse(await readFile(join(pkg.directory, "package.json"), "utf8"));
  await writeFile(join(pkg.directory, "host.mjs"), 'throw new Error("this unverified module must never execute");');
  assert.deepEqual(await resolveOpenVikingAdapter(pkg.entry), { kind: "unavailable", reason: "contract-mismatch", version });
});

test("an unreadable official copy is a damaged install, not a new artifact", async (t) => {
  const pkg = await tempPackage(t, "1.0.0");
  // package.json resolves but none of the protected modules exist.
  assert.deepEqual(await resolveOpenVikingAdapter(pkg.entry), { kind: "unavailable", reason: "adapter-unavailable", version: "1.0.0" });
});

test("adapter status uses live registry identity, not installed-package presence", () => {
  const plugin = { apply() {} };
  const runtime = { name: "openviking-memory" };
  let live;
  const registry = {
    get: (key) => key === plugin ? live : undefined,
    forEach: (visit) => { if (live) visit(live); },
  };
  const host = { read: (_event, payload) => ({ sessionId: payload.session_id }) };
  const gate = installOpenVikingSessionGate(registry, () => true, undefined, { kind: "flow", host, plugin });
  try {
    assert.deepEqual(gate.status(), { available: false, kind: "unavailable", reason: "plugin-unavailable" });
    live = runtime;
    assert.deepEqual(gate.status(), { available: true, kind: "flow" }, "late official apply needs no manager reload");
    live = undefined;
    assert.equal(gate.status().available, false);
    live = runtime;
    assert.equal(gate.status().available, true, "official restart retains the same module adapter");
    host.read = () => ({});
    assert.deepEqual(gate.status(), { available: false, kind: "unavailable", reason: "adapter-replaced" });
  } finally { gate.dispose(); }
  assert.equal(gate.status().available, false);
});

test("a similarly named different module cannot claim a working gate", () => {
  const plugin = { apply() {} };
  const host = { read: () => ({}) };
  const registry = { get: () => undefined, forEach: (visit) => visit({ name: "openviking-memory" }) };
  const gate = installOpenVikingSessionGate(registry, () => true, undefined, { kind: "flow", host, plugin });
  try {
    assert.deepEqual(gate.status(), { available: false, kind: "unavailable", reason: "module-mismatch" });
  } finally { gate.dispose(); }
});

test("unavailable adapter results expose only bounded reason codes", () => {
  const gate = installOpenVikingSessionGate(undefined, () => true, undefined, { kind: "unavailable", reason: "adapter-unavailable" });
  assert.deepEqual(gate.status(), { available: false, kind: "unavailable", reason: "adapter-unavailable" });
  gate.dispose();
});

test("real contract mismatch flows through GET and PUT 409 without changing selection", async t => {
  const pkg = await tempPackage(t, "1.0.0");
  await cp(new URL("../../node_modules/@openviking/dsh-memory-plugin/", import.meta.url), pkg.directory, { recursive: true });
  await writeFile(join(pkg.directory, "host.mjs"), 'throw new Error("must not execute");');
  const adapter = await resolveOpenVikingAdapter(pkg.entry);
  const gate = installOpenVikingSessionGate(undefined, () => true, undefined, adapter);
  t.after(() => gate.dispose());
  const { makeManagerRoutes } = await import("../../lib/manager-api.js");
  const { isSessionOpenVikingEnabled } = await import("../../lib/session-toggle.js");
  const routes = new Map(makeManagerRoutes({ ovcliPath: join(pkg.directory, "ovcli.conf"), officialPackageDir: pkg.directory, sessionGateStatus: gate.status }).map(route => [route.path, route.handler]));
  const server = createServer((request, response) => {
    const handler = routes.get(new URL(request.url, "http://127.0.0.1").pathname);
    if (!handler) return response.writeHead(404).end();
    handler(request, response);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const endpoint = `http://127.0.0.1:${server.address().port}/plugins/dsh-openviking-manager/api/session-toggle`;
  const sessionId = `contract-mismatch-${process.pid}`;
  const get = await fetch(`${endpoint}?sessionId=${sessionId}`);
  assert.equal(get.headers.get("cache-control"), "no-store");
  assert.deepEqual((await get.json()).value, {
    sessionId, enabled: true, available: false, modes: ["full", "off"], reason: "contract-mismatch",
  });
  const put = await fetch(endpoint, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ sessionId, enabled: false }) });
  assert.equal(put.status, 409);
  const result = await put.json();
  assert.equal(result.code, "session-gate-unavailable");
  assert.equal(result.value.reason, "contract-mismatch");
  assert.equal(isSessionOpenVikingEnabled(sessionId), true);
  // A rejected session seam must not take the configuration page with it: the
  // official schema is still read from the installed package directory.
  const scope = await fetch(`${endpoint.replace(/\/session-toggle$/, "/recall-scope")}?cwd=${encodeURIComponent(pkg.directory)}`);
  assert.equal(scope.status, 200);
  const scopeBody = await scope.json();
  assert.equal(scopeBody.ok, true);
  assert.equal(scopeBody.value.scope, "all");
});
