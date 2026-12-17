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
  | { kind: "flow"; plugin: unknown; host: FlowHost; version?: string }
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
      // Runtime presence is necessary, but never sufficient for admission: the
      // nonexecuting seam contract already passed above. The wrapper identity
      // is checked by the gate itself, so no metadata snapshot is pinned here.
      if (typeof host?.read !== "function") return unavailable("contract-mismatch", version);
      return { kind: "flow", plugin: await import(entry), host, version };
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
): { status(): SessionGateStatus; dispose(): void; noteSkipped(event: string, sessionId: string): void } {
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
      noteSkipped() {},
    };
  }
  const kind = adapter.kind;
  let disposed = false;
  let release = () => {};
  let matches = () => false;
  let noteSkipped: (event: string, sessionId: string) => void = () => {};
  let failure: SessionGateReason | undefined;
  try {
    if (adapter.kind === "flow") {
      const gate = wrapOpenVikingFlow(adapter.host, isEnabled, isEnabledForStep, flowPolicy);
      release = gate.dispose;
      noteSkipped = (event, sessionId) => gate.noteSkipped(event, sessionId);
      matches = () => {
        try { return gate.isInstalled(); }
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
    noteSkipped(event, sessionId) { if (!disposed) noteSkipped(event, sessionId); },
  };
}
