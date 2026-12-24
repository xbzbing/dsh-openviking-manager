import test from "node:test";
import assert from "node:assert/strict";
import { installOfficialPolicyGate, isAuditedPolicyProvider } from "../../lib/official-policy-service.js";
import { createSessionPolicyStore } from "../../node_modules/@openviking/dsh-memory-plugin/policy.mjs";

function fakeService() {
  const resolvers = new Set();
  const overrides = new Map();
  const calls = [];
  const service = {
    calls,
    overrides,
    resolvers,
    registrations: 0,
    registerPolicyResolver(resolver) {
      resolvers.add(resolver);
      this.registrations += 1;
      calls.push(["register"]);
      return () => { resolvers.delete(resolver); calls.push(["unregister"]); };
    },
    setSessionPolicy(id, mode) {
      overrides.set(id, mode);
      calls.push(["set", id, mode]);
    },
    clearSessionPolicy(id) {
      overrides.delete(id);
      calls.push(["clear", id]);
    },
    getOwnPolicy(id) {
      if (overrides.has(id)) return overrides.get(id);
      let mode = "normal";
      for (const resolver of resolvers) {
        const value = resolver(id);
        if (value === "off") mode = "off";
      }
      return mode;
    },
  };
  return service;
}

test("a service without registerPolicyResolver is not an official policy gate", () => {
  assert.equal(installOfficialPolicyGate(undefined, () => "normal"), undefined);
  assert.equal(installOfficialPolicyGate({}, () => "normal"), undefined);
  assert.equal(installOfficialPolicyGate({ getSessionPolicy: () => "off" }, () => "normal"), undefined);
});

test("registration failure never claims an active policy gate", () => {
  const service = fakeService();
  service.registerPolicyResolver = () => { throw new Error("not ready"); };
  assert.equal(installOfficialPolicyGate(service, () => "normal"), undefined);
  service.registerPolicyResolver = () => undefined;
  assert.equal(installOfficialPolicyGate(service, () => "normal"), undefined);
});

test("sync re-registers the resolver and leaves another plugin's override intact", () => {
  const service = fakeService();
  service.setSessionPolicy("s1", "off"); // another policy plugin's stricter choice
  let mode = "normal";
  const gate = installOfficialPolicyGate(service, () => mode);
  assert.ok(gate);
  assert.equal(gate.kind, "policy");
  assert.equal(gate.isInstalled(), true);
  assert.equal(service.registrations, 1);
  mode = "off";
  gate.sync("s1");
  assert.equal(service.registrations, 2, "the same resolver registration triggers the official notification");
  assert.equal(service.resolvers.size, 1, "the resolver Set is not duplicated");
  assert.equal(service.overrides.get("s1"), "off", "the external override was not overwritten or cleared");
  assert.equal(service.calls.filter(([kind]) => kind === "set").length, 1, "sync never wrote the override table");
  assert.equal(service.getOwnPolicy("s1"), "off");
});

test("an unchanged mode does not notify twice; a changed mode notifies once more", () => {
  const service = fakeService();
  let mode = "off";
  const gate = installOfficialPolicyGate(service, () => mode);
  gate.sync("s1");
  gate.sync("s1");
  assert.equal(service.registrations, 2, "install plus one notification");
  mode = "normal";
  gate.sync("s1");
  assert.equal(service.registrations, 3);
});

test("syncAll also covers live ids known only to the caller, and forget drops tracking", () => {
  const service = fakeService();
  let mode = "off";
  const gate = installOfficialPolicyGate(service, () => mode);
  gate.syncAll(["live-a", "live-b"]);
  assert.equal(service.registrations, 2, "one install plus one broadcast for the batch");
  mode = "normal";
  gate.forget("live-a");
  gate.syncAll();
  assert.equal(service.registrations, 3, "only the remembered live-b gets a fresh broadcast");
});

test("forget stops resolving and notifying a removed session", () => {
  const service = fakeService();
  const modes = new Map([["live-a", "off"]]);
  const gate = installOfficialPolicyGate(service, id => modes.get(id) ?? "normal");
  gate.syncAll(["live-a"]);
  assert.equal(service.registrations, 2);
  modes.set("live-a", "normal");
  gate.forget("live-a");
  gate.syncAll();
  assert.equal(service.registrations, 2, "the forgotten session cannot trigger a notification");
});

test("dispose unregisters and never clears another plugin's overrides", () => {
  const service = fakeService();
  service.overrides.set("s1", "off");
  const gate = installOfficialPolicyGate(service, () => "normal");
  gate.sync("s1");
  gate.dispose();
  assert.equal(gate.isInstalled(), false);
  assert.equal(service.resolvers.size, 0);
  assert.equal(service.overrides.get("s1"), "off");
  assert.equal(service.calls.some(([kind]) => kind === "clear" || kind === "set"), false);
  gate.sync("s1");
  assert.equal(service.registrations, 2, "a disposed gate ignores later syncs");
});

test("a resolver failure does not throw through sync", () => {
  const service = fakeService();
  let bad = false;
  const gate = installOfficialPolicyGate(service, () => { if (bad) throw new Error("bad"); return "off"; });
  bad = true;
  assert.doesNotThrow(() => gate.sync("s1"));
  assert.equal(service.overrides.size, 0);
});

test("works with the real official policy store without clearing another plugin's override", () => {
  const store = createSessionPolicyStore({ sessions: new Map() });
  const service = {
    registerPolicyResolver: store.registerPolicyResolver,
    getSessionPolicy: store.getSessionPolicy,
    setSessionPolicy: store.setSessionPolicy,
    clearSessionPolicy: store.clearSessionPolicy,
  };
  store.setSessionPolicy("s1", "off");
  const gate = installOfficialPolicyGate(service, () => "normal");
  assert.ok(gate);
  gate.sync("s1");
  assert.equal(service.getSessionPolicy("s1"), "off", "the external stricter override survives the notification");
  assert.equal(store.snapshot().s1, "off");
  gate.dispose();
  assert.equal(service.getSessionPolicy("s1"), "off", "dispose only unregisters the manager resolver");
});

test("only a provision of the audited official plugin fiber proves policy provider identity", () => {
  const service = { registerPolicyResolver: () => () => {} };
  const plugin = { name: "openviking-memory" };
  const runtime = { fibers: new Set([{ state: 2, provisions: new Set([{ name: "openvikingMemory", value: service }]) }]) };
  const registry = { get: key => (key === plugin ? runtime : undefined) };
  assert.equal(isAuditedPolicyProvider(registry, plugin, service), true);
  assert.equal(isAuditedPolicyProvider({ get: () => ({ fibers: new Set([{ state: 5, provisions: new Set([{ name: "openvikingMemory", value: service }]) }]) }) }, plugin, service), false, "an unloading fiber is not an active provider");
  assert.equal(isAuditedPolicyProvider(registry, plugin, { ...service }), false, "a same-shaped object is not the provided service");
  assert.equal(isAuditedPolicyProvider(undefined, plugin, service), false);
  assert.equal(isAuditedPolicyProvider(registry, {}, service), false);
  assert.equal(isAuditedPolicyProvider({ get: () => ({ fibers: new Set([{ provisions: new Set([{ name: "other", value: service }]) }]) }) }, plugin, service), false);
  assert.equal(isAuditedPolicyProvider({ get: () => { throw new Error("unstable"); } }, plugin, service), false);
});

test("a failed notification does not record the new mode and the next sync retries it", () => {
  const service = fakeService();
  let mode = "normal";
  const gate = installOfficialPolicyGate(service, () => mode);
  const register = service.registerPolicyResolver.bind(service);
  let failNext = false;
  service.registerPolicyResolver = resolver => {
    if (failNext) { failNext = false; throw new Error("temporary"); }
    return register(resolver);
  };
  mode = "off";
  failNext = true;
  assert.doesNotThrow(() => gate.sync("s1"));
  assert.equal(service.registrations, 1, "failed broadcast");
  gate.sync("s1");
  assert.equal(service.registrations, 2, "the unchanged retry is not skipped");
});
