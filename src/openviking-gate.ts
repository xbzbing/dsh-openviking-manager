/** Contract-bounded compatibility adapter, not a public OpenViking extension.
 * Resolve before apply so either plugin load order shares the same modules.
 * Missing peers and unverified shapes stay visibly unavailable. */

import { readFileSync } from "node:fs";
import { wrapOpenVikingFlow, type FlowHost, type FlowPolicy } from "./openviking-flow-gate.js";
import { verifySharedFlowContract } from "./openviking-flow-contract.js";
import type { RegistryLike } from "./openviking-restart.js";
import type { SessionGateReason, SessionGateStatus } from "./session-gate-status.js";

type AnyFn = (...args: any[]) => any;

export type GateSessionEnabled = (sessionId: unknown) => boolean;

function agentSessionId(agent: unknown): unknown {
  const value = agent as { id?: unknown; session?: { id?: unknown } } | null | undefined;
  return value?.id ?? value?.session?.id;
}

function sessionIdOf(session: unknown): unknown {
  return (session as { id?: unknown } | null | undefined)?.id;
}

type Adapter =
  | { kind: "legacy"; plugin: unknown; prototype: Record<string, unknown>; version?: string }
  | { kind: "flow"; plugin: unknown; host: FlowHost; version?: string; isHealthy?: () => boolean }
  | { kind: "unavailable"; reason: SessionGateReason; version?: string };

const RUNTIME_METHODS = ["initialize", "profileMessage", "recallMessage", "capture", "maybeCommit", "flush", "dispose"];

/** A version label safe to carry into diagnostics: semantic versions only, so
 * a malformed manifest value can never smuggle a path or free-form text. */
function versionLabel(version: unknown): string {
  if (typeof version !== "string" || version.length > 128) return "unknown";
  const numeric = "(?:0|[1-9]\\d*)";
  const prerelease = `(?:${numeric}|[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*)`;
  const semver = new RegExp(`^${numeric}\\.${numeric}\\.${numeric}(?:-${prerelease}(?:\\.${prerelease})*)?(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?$`);
  return semver.test(version) ? version : "unknown";
}

function unavailable(reason: SessionGateReason, version?: string): Adapter {
  return version === undefined ? { kind: "unavailable", reason } : { kind: "unavailable", reason, version };
}

type FieldSnapshot = ReadonlyArray<readonly [string, unknown]>;

/** Snapshot only flat, descriptor-backed metadata actually loaded from the
 * verified host. read is deliberately excluded: manager owns its wrapper and
 * the flow gate separately checks that wrapper's identity. */
function flowHostHealth(host: FlowHost): () => boolean {
  const emit = staticField(host, "emit");
  if (typeof emit !== "function") throw new Error("OpenViking emit metadata shape");
  const root: FieldSnapshot = [["id", "dsh"], ["sessionPrefix", "dsh-"], ["observe", undefined], ["present", undefined], ["locate", undefined], ["emit", emit]];
  const expectedEvents: FieldSnapshot = [
    ["agent/created", "start"], ["agent/pre-step", "prompt"], ["session/event", "turnEnd"],
    ["compaction/start", "compactSoon"], ["session/dispose", "end"], ["tools/pre-execute", "toolCall"],
  ];
  const events = flatFields(staticField(host, "events"));
  const facts = flatFields(staticField(host, "facts"));
  const budgets = flatFields(staticField(host, "budgets"));
  if (budgets.some(([, value]) => typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 300_000)) throw new Error("OpenViking numeric budget shape");
  const effectiveBudgets: FieldSnapshot = expectedEvents.map(([key]) => [key, staticField(staticField(host, "budgets") as object, key)] as const);
  if (effectiveBudgets.some(([, value]) => value !== undefined && (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 300_000))) throw new Error("OpenViking inherited budget shape");
  // The DSH host must not opt into any optional shared-flow path: not the
  // generic resume facts, and not the counterpart/strict-peer facts, which
  // would let this manager's wrapped read answer `read.peer` and become an
  // input to the outbound actor-peer header.
  const criticalFacts: FieldSnapshot = [["transcript", false], ["compactionDropsProfile", true], ["profileAt", undefined], ["resumeDropsStart", undefined], ["peer", undefined], ["strictPeerScope", undefined]];
  if (!sameFields(events, [...expectedEvents].sort(([a], [b]) => a.localeCompare(b)))
    || !root.every(([key, value]) => Object.is(staticField(host, key), value))
    || !criticalFacts.every(([key, value]) => Object.is(staticField(staticField(host, "facts") as object, key), value))) {
    throw new Error("OpenViking host metadata differs from the verified contract");
  }
  return () => {
    try {
      return root.every(([key, value]) => Object.is(staticField(host, key), value))
        && sameFields(events, flatFields(staticField(host, "events")))
        && sameFields(facts, flatFields(staticField(host, "facts")))
        && sameFields(budgets, flatFields(staticField(host, "budgets")))
        && effectiveBudgets.every(([key, value]) => Object.is(staticField(staticField(host, "budgets") as object, key), value))
        && criticalFacts.every(([key, value]) => Object.is(staticField(staticField(host, "facts") as object, key), value));
    } catch { return false; }
  };
}

/** Inspect data descriptors without invoking a replacement metadata getter.
 * Inherited callbacks/facts count too: flow property access would consume them. */
function staticField(value: object, key: string): unknown {
  let current: object | null = value;
  for (let depth = 0; current && depth < 8; depth++) {
    const descriptor = Object.getOwnPropertyDescriptor(current, key);
    if (descriptor) {
      if (!("value" in descriptor)) throw new Error("OpenViking metadata accessor");
      return descriptor.value as unknown;
    }
    current = Object.getPrototypeOf(current) as object | null;
  }
  if (current) throw new Error("OpenViking metadata prototype depth");
  return undefined;
}

function flatFields(value: unknown): FieldSnapshot {
  if (!value || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype) throw new Error("OpenViking metadata shape");
  const keys = Reflect.ownKeys(value);
  if (keys.length > 32 || keys.some(key => typeof key !== "string")) throw new Error("OpenViking metadata keys");
  return (keys as string[]).sort((a, b) => a.localeCompare(b)).map(key => {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !("value" in descriptor)) throw new Error("OpenViking metadata accessor");
    const field = descriptor.value as unknown;
    if (field !== null && !["string", "boolean", "number", "undefined"].includes(typeof field)) throw new Error("OpenViking metadata field");
    return [key, field] as const;
  });
}

function sameFields(left: FieldSnapshot, right: FieldSnapshot): boolean {
  return left.length === right.length && left.every(([key, value], index) => key === right[index]?.[0] && Object.is(value, right[index]?.[1]));
}

/** Exported for isolated contract tests; never resolve from a browser path. */
export async function resolveOpenVikingAdapter(entry?: string): Promise<Adapter> {
  try {
    entry ??= import.meta.resolve("@openviking/dsh-memory-plugin");
  } catch {
    return unavailable("plugin-unavailable");
  }
  let version: string | undefined;
  try {
    const manifest = JSON.parse(readFileSync(new URL("./package.json", entry), "utf8")) as { version?: unknown };
    version = versionLabel(manifest.version);
    const legacy = typeof manifest.version === "string" && /^0\.5\.(?:29|3\d|4[0-4])$/.test(manifest.version);
    // Keep the historically audited runtime range unchanged. All other
    // candidates are selected by architecture, never a shared-flow patch list.
    if (!legacy) {
      const contract = verifySharedFlowContract(entry);
      if (contract.kind === "unavailable") return unavailable(contract.reason, version);
      const { default: host } = await import(new URL("host.mjs", entry).href) as { default: FlowHost };
      // Runtime health is necessary, but never sufficient for admission: the
      // nonexecuting seam contract already passed above.
      if (typeof host?.read !== "function") return unavailable("contract-mismatch", version);
      let isHealthy: () => boolean;
      try { isHealthy = flowHostHealth(host); }
      catch { return unavailable("contract-mismatch", version); }
      return { kind: "flow", plugin: await import(entry), host, version, isHealthy };
    }
    const mod = await import(new URL("runtime.mjs", entry).href) as { OpenVikingRuntime?: { prototype?: Record<string, unknown> } };
    const prototype = mod.OpenVikingRuntime?.prototype;
    if (!prototype || !RUNTIME_METHODS.every((method) => typeof prototype[method] === "function")) {
      return unavailable("fingerprint-mismatch", version);
    }
    return { kind: "legacy", plugin: await import(entry), prototype, version };
  } catch {
    return unavailable("adapter-unavailable", version);
  }
}

export const resolvedOpenVikingAdapter = await resolveOpenVikingAdapter();

interface RuntimeGate {
  live: GateSessionEnabled;
  step: GateSessionEnabled;
  owners: number;
  restores: Array<() => void>;
  matches: Array<() => boolean>;
}
const runtimeGates = new WeakMap<Record<string, unknown>, RuntimeGate>();

/** Wrap listed runtime methods so a disabled session short-circuits before any
 * official runtime work. `dispose` is included because it enqueues the final
 * commit during agent teardown. */
export function wrapOpenVikingRuntime(
  proto: Record<string, unknown>,
  isEnabled: GateSessionEnabled,
  isEnabledForStep: GateSessionEnabled = isEnabled,
): () => void {
  const existing = runtimeGates.get(proto);
  if (existing) {
    if (existing.live !== isEnabled || existing.step !== isEnabledForStep || !existing.matches.every((match) => match())) {
      throw new Error("OpenViking runtime gate already has a different owner or adapter");
    }
    existing.owners += 1;
    return releaseRuntimeGate(proto, existing);
  }
  const restores: Array<() => void> = [];
  const matches: Array<() => boolean> = [];

  const wrap = (
    name: string,
    pickSession: (...args: unknown[]) => unknown,
    disabledValue: () => unknown,
    policy: GateSessionEnabled,
  ): void => {
    const original = proto[name];
    if (typeof original !== "function") return;
    const originalFn = original as AnyFn;
    const wrapper = function (this: unknown, ...args: unknown[]): unknown {
      if (!policy(pickSession(...args))) return disabledValue();
      return originalFn.apply(this, args);
    };
    proto[name] = wrapper;
    matches.push(() => proto[name] === wrapper);
    restores.push(() => {
      if (proto[name] === wrapper) proto[name] = originalFn;
    });
  };

  try {
    // The 0.5.x lifecycle calls initialize() before profileMessage(). Gating
    // only the latter would still fetch/replay on a disabled resumed session.
    wrap("initialize", agentSessionId, () => Promise.resolve(undefined), isEnabledForStep);
    wrap("profileMessage", agentSessionId, () => Promise.resolve(null), isEnabledForStep);
    wrap("recallMessage", agentSessionId, () => Promise.resolve(null), isEnabledForStep);
    wrap("capture", sessionIdOf, () => undefined, isEnabledForStep);
    wrap("maybeCommit", sessionIdOf, () => undefined, isEnabledForStep);
    wrap("flush", sessionIdOf, () => Promise.resolve(), isEnabledForStep);
    wrap("dispose", sessionIdOf, () => Promise.resolve(), isEnabled);
    wrap("historyPointerMessage", agentSessionId, () => null, isEnabledForStep);
  } catch (error) {
    for (const restore of restores.reverse()) restore();
    throw error;
  }

  const shared = { live: isEnabled, step: isEnabledForStep, owners: 1, restores, matches };
  runtimeGates.set(proto, shared);
  return releaseRuntimeGate(proto, shared);
}

function releaseRuntimeGate(proto: Record<string, unknown>, shared: RuntimeGate): () => void {
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    if (--shared.owners !== 0) return;
    for (const restore of shared.restores) restore();
    runtimeGates.delete(proto);
  };
}

/** Registry lookup is read-only: exact callback identity proves the adapter
 * is attached to the live plugin, not an import of another installed copy. */
export function installOpenVikingSessionGate(
  registry: RegistryLike | undefined,
  isEnabled: GateSessionEnabled,
  isEnabledForStep: GateSessionEnabled = isEnabled,
  adapter: Adapter = resolvedOpenVikingAdapter,
  flowPolicy?: FlowPolicy,
): { status(): SessionGateStatus; dispose(): void } {
  // An unresolvable adapter never reaches the wrapping path: its reason is the
  // whole status, so `failure` only ever describes a failed wrap below.
  if (adapter.kind === "unavailable") {
    const reason = adapter.reason;
    let disposed = false;
    return {
      status() {
        if (disposed) return { available: false, kind: "unavailable", reason: "adapter-unavailable" };
        return { available: false, kind: "unavailable", reason };
      },
      dispose() { disposed = true; },
    };
  }
  const kind = adapter.kind;
  let disposed = false;
  let release = () => {};
  let matches = () => false;
  let failure: SessionGateReason | undefined;
  try {
    if (adapter.kind === "flow") {
      const gate = wrapOpenVikingFlow(adapter.host, isEnabled, isEnabledForStep, flowPolicy);
      release = gate.dispose;
      matches = () => {
        try { return gate.isInstalled() && (adapter.isHealthy ? adapter.isHealthy() === true : true); }
        catch { return false; }
      };
    } else {
      release = wrapOpenVikingRuntime(adapter.prototype, isEnabled, isEnabledForStep);
      matches = () => runtimeGates.get(adapter.prototype)?.matches.every((match) => match()) === true;
    }
  } catch { failure = "adapter-unavailable"; }
  return {
    status() {
      if (disposed) return { available: false, kind: "unavailable", reason: "adapter-unavailable" };
      if (failure) return { available: false, kind: "unavailable", reason: failure };
      if (!matches()) return { available: false, kind: "unavailable", reason: "adapter-replaced" };
      let exact = false;
      let another = false;
      try {
        // One lookup: identity is proven by the live callback, not by a
        // second resolve per registered runtime.
        const live = registry?.get?.(adapter.plugin);
        exact = Boolean(live);
        registry?.forEach?.((runtime) => {
          if (runtime.name === "openviking-memory" && runtime !== live) another = true;
        });
      } catch { return { available: false, kind: "unavailable", reason: "module-mismatch" }; }
      if (another) return { available: false, kind: "unavailable", reason: "module-mismatch" };
      if (!exact) return { available: false, kind: "unavailable", reason: "plugin-unavailable" };
      return { available: true, kind };
    },
    dispose() { if (!disposed) { disposed = true; release(); } },
  };
}
