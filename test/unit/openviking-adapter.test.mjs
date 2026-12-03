import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { installOpenVikingSessionGate, resolveOpenVikingAdapter } from "../../lib/openviking-gate.js";

async function tempPackage(t, version) {
  const directory = await mkdtemp(join(tmpdir(), "ovm-adapter-contract-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, "package.json"), JSON.stringify({ type: "module", version }));
  return { directory, entry: pathToFileURL(join(directory, "index.mjs")).href };
}

test("unknown official versions are unsupported even if they might have a read method", async (t) => {
  const pkg = await tempPackage(t, "1.0.1");
  assert.deepEqual(await resolveOpenVikingAdapter(pkg.entry), { kind: "unavailable", reason: "unsupported-version", version: "1.0.1" });
});

test("a manifest version that is not a semantic version is reported as unknown", async (t) => {
  const pkg = await tempPackage(t, "../../etc/passwd");
  assert.deepEqual(await resolveOpenVikingAdapter(pkg.entry), { kind: "unavailable", reason: "unsupported-version", version: "unknown" });
});

test("1.0.0 with a modified seam is rejected before importing that seam", async (t) => {
  const pkg = await tempPackage(t, "1.0.0");
  const official = new URL("../../node_modules/@openviking/dsh-memory-plugin/", import.meta.url);
  await writeFile(join(pkg.directory, "index.mjs"), await readFile(new URL("index.mjs", official)));
  await writeFile(join(pkg.directory, "host.mjs"), 'throw new Error("this unverified module must never execute");');
  assert.deepEqual(await resolveOpenVikingAdapter(pkg.entry), { kind: "unavailable", reason: "fingerprint-mismatch", version: "1.0.0" });
});

test("an unreadable official copy is a damaged install, not a new artifact", async (t) => {
  const pkg = await tempPackage(t, "1.0.0");
  // package.json resolves but none of the fingerprinted files exist.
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
  const gate = installOpenVikingSessionGate(undefined, () => true, undefined, { kind: "unavailable", reason: "unsupported-version" });
  assert.deepEqual(gate.status(), { available: false, kind: "unavailable", reason: "unsupported-version" });
  gate.dispose();
});
