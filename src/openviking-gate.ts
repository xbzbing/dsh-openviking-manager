/** Version-bounded compatibility adapter, not a public OpenViking extension.
 * Resolve before apply so either plugin load order shares the same modules.
 * Missing peers and unverified shapes stay visibly unavailable. */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { wrapOpenVikingFlow, type FlowHost } from "./openviking-flow-gate.js";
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
  | { kind: "legacy"; plugin: unknown; prototype: Record<string, unknown> }
  | { kind: "flow"; plugin: unknown; host: FlowHost }
  | { kind: "unavailable"; reason: SessionGateReason };

// npm @openviking/dsh-memory-plugin@1.0.0. Changes to read.skip, profile
// invalidation or module wiring need a fresh compatibility review, not an
// optimistic match on a method name. Hash only the seam and its consumers.
const FLOW_CONTRACT = {
  "index.mjs": "21f8df98c42b5a5f3ce5051a6c14aff342f3b92b35ece0da4147ed137a5d7e57",
  "host.mjs": "26a47d1c4106b34083dd7c1dda8d7742daebc880f4a86da37544e7074c77c44e",
  "shared/flow/index.mjs": "30cac5a1a402f1eac93bc4a70cc9d7d87b9d68076b92291536bb55d14007ad94",
  "shared/flow/prompt.mjs": "551852dd697000d5004f35da9aa5cbdc3b1ec0f901843102bfc09eb44891a003",
  "shared/flow/pointer.mjs": "a1e6564101a41d471b3d970c096b65a704d6d84980960a05832061695d23e28f",
  "shared/flow/start.mjs": "83d990035cb21486bbcf0284b9ac5723aa0e6f084b21c5767641ae675e56aa00",
};

const RUNTIME_METHODS = ["initialize", "profileMessage", "recallMessage", "capture", "maybeCommit", "flush", "dispose"];

let warnedUnavailable: string | undefined;
/** One-shot, version-only diagnostic so an upgrade failure distinguishes "the
 * official package changed" from "the installed copy is damaged". Never logs
 * paths, import errors or other free-form data. */
function warnUnavailable(reason: SessionGateReason, version: unknown): void {
  const label = typeof version === "string" && /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(version)
    ? version : "unknown";
  if (warnedUnavailable !== undefined) return;
  warnedUnavailable = label;
  console.warn(`[dsh-openviking-manager] session gate unavailable (${reason}) for @openviking/dsh-memory-plugin@${label}`);
}

/** Exported for isolated contract tests; never resolve from a browser path. */
export async function resolveOpenVikingAdapter(entry?: string): Promise<Adapter> {
  try {
    entry ??= import.meta.resolve("@openviking/dsh-memory-plugin");
  } catch {
    return { kind: "unavailable", reason: "plugin-unavailable" };
  }
  try {
    const manifest = JSON.parse(readFileSync(new URL("./package.json", entry), "utf8")) as { version?: unknown };
    const version = manifest.version;
    const legacy = typeof version === "string" && /^0\.5\.(?:29|3\d|4[0-4])$/.test(version);
    if (!legacy && version !== "1.0.0") {
      warnUnavailable("unsupported-version", version);
      return { kind: "unavailable", reason: "unsupported-version" };
    }
    if (!legacy) {
      // Fingerprint or interface mismatch: a new official artifact, so refuse
      // before importing it. A missing/unreadable file is a damaged install
      // and falls through to the generic adapter-unavailable catch below.
      for (const [file, digest] of Object.entries(FLOW_CONTRACT)) {
        const actual = createHash("sha256").update(readFileSync(new URL(file, entry))).digest("hex");
        if (actual !== digest) {
          warnUnavailable("fingerprint-mismatch", version);
          return { kind: "unavailable", reason: "fingerprint-mismatch" };
        }
      }
      const { default: host } = await import(new URL("host.mjs", entry).href) as { default: FlowHost };
      if (typeof host?.read !== "function") {
        warnUnavailable("fingerprint-mismatch", version);
        return { kind: "unavailable", reason: "fingerprint-mismatch" };
      }
      return { kind: "flow", plugin: await import(entry), host };
    }
    const mod = await import(new URL("runtime.mjs", entry).href) as { OpenVikingRuntime?: { prototype?: Record<string, unknown> } };
    const prototype = mod.OpenVikingRuntime?.prototype;
    if (!prototype || !RUNTIME_METHODS.every((method) => typeof prototype[method] === "function")) {
      warnUnavailable("fingerprint-mismatch", version);
      return { kind: "unavailable", reason: "fingerprint-mismatch" };
    }
    return { kind: "legacy", plugin: await import(entry), prototype };
  } catch {
    return { kind: "unavailable", reason: "adapter-unavailable" };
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
      const gate = wrapOpenVikingFlow(adapter.host, isEnabled, isEnabledForStep);
      release = gate.dispose;
      matches = gate.isInstalled;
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
