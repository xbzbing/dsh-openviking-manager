import { randomUUID } from "node:crypto";
import type { GateSessionEnabled } from "./openviking-gate.js";
import type { MemoryMode } from "./session-admission.js";

/** The narrow, contract-checked shared-flow seam. Not a public OpenViking API. */
export interface FlowRead extends Record<string, unknown> {
  skip?: string;
  defer?: boolean;
  compaction?: unknown;
}

export interface FlowHost {
  read(event: string, payload: Record<string, unknown>, extra?: unknown): FlowRead;
}

export interface FlowGate {
  isInstalled(): boolean;
  dispose(): void;
  /** Record the context bookkeeping a skipped flow event would have done.
   * When the official 1.0.8+ policy service short-circuits before `host.read`,
   * the wrapper never sees that event; the manager mirrors the few state
   * updates needed so a later admitted prompt still refreshes the profile. */
  noteSkipped(event: string, sessionId: string): void;
}

export interface FlowPolicy {
  modeForEvent(sessionId: string, event: string, payload: Record<string, unknown>): MemoryMode;
}

const STEP_EVENTS = new Set(["agent/pre-step", "session/event", "compaction/start"]);
const LIVE_EVENTS = new Set(["agent/created", "session/dispose"]);

interface SharedGate {
  original: FlowHost["read"];
  wrapper: FlowHost["read"];
  live: GateSessionEnabled;
  step: GateSessionEnabled;
  policy: FlowPolicy | undefined;
  contexts: Map<string, string | null>;
  owners: number;
}

const installed = new WeakMap<FlowHost, SharedGate>();
interface SharedPolicy {
  modeForEvent?: FlowPolicy["modeForEvent"];
  policy?: FlowPolicy;
}
const sharedPolicies = new WeakMap<FlowHost, SharedPolicy>();

/** The manager fiber may be reapplied while an official provider is still
 * unloading and its delayed flow gate still owns the wrapper. A stable policy
 * object lets the new manager join that wrapper instead of treating the
 * reapply as a conflicting owner. */
export function sharedFlowPolicy(host: FlowHost, resolve: FlowPolicy["modeForEvent"]): FlowPolicy {
  let state = sharedPolicies.get(host);
  if (!state) {
    state = {};
    sharedPolicies.set(host, state);
  }
  state.modeForEvent = resolve;
  state.policy ??= {
    modeForEvent: (sessionId, event, payload) => state.modeForEvent?.(sessionId, event, payload) ?? "full",
  };
  return state.policy;
}


/** Snapshot policy before the flow takes a lock or queues a request. A refresh
 * token is only an input to the official flow: it owns profile construction,
 * hook-state persistence and failed-profile retries. We never acknowledge an
 * injection from read(), because its network work has not happened yet. */
export function wrapOpenVikingFlow(
  host: FlowHost,
  isEnabled: GateSessionEnabled,
  isEnabledForStep: GateSessionEnabled = isEnabled,
  policy?: FlowPolicy,
): FlowGate {
  let shared = installed.get(host);
  if (shared && (host.read !== shared.wrapper || shared.live !== isEnabled || shared.step !== isEnabledForStep || shared.policy !== policy)) {
    throw new Error("OpenViking flow gate already has a different owner or read adapter");
  }
  if (!shared) {
    const original = host.read;
    // null means a normal start was observed; a string is an outstanding
    // refresh revision. UUIDs cannot collide with persisted earlier revisions.
    const contexts = new Map<string, string | null>();
    const wrapper: FlowHost["read"] = function (this: FlowHost, event, payload, extra) {
      const read = original.call(this, event, payload, extra);
      const id = typeof payload.session_id === "string" ? payload.session_id : undefined;
      if (!id || (!STEP_EVENTS.has(event) && !LIVE_EVENTS.has(event))) return read;
      const enabled = LIVE_EVENTS.has(event) ? isEnabled(id) : isEnabledForStep(id);
      const mode = enabled ? (policy?.modeForEvent(id, event, payload) ?? "full") : "off";
      // Startup mixes reads with pending-write replay. Defer a closed or
      // read-only session and let the next real prompt run the official
      // profile path. Read-only events always stop here at write stages
      // rather than relying on the official effective policy: a shared
      // runtime override elsewhere can keep that policy wider than the
      // manager's read-only resolver. The prompt path remains open for reads.
      const skipped = mode === "off" || (mode === "read-only" && event !== "agent/pre-step");

      if (event === "agent/created") {
        if (skipped || read.defer) contexts.set(id, randomUUID());
        else if (!contexts.has(id)) contexts.set(id, null);
      } else if (event === "session/dispose") {
        // Release ended-session state. Official restart disposes its open
        // sessions too; their next prompt then takes the lazy refresh path.
        contexts.delete(id);
      } else if (event === "compaction/start" && skipped) {
        contexts.set(id, randomUUID());
      }
      if (skipped) {
        return {
          ...read,
          skip: read.skip || (mode === "read-only" ? "openviking-manager-read-only" : "openviking-manager-disabled"),
        };
      }
      if (event !== "agent/pre-step") return read;
      if (!contexts.has(id)) contexts.set(id, randomUUID());
      const refresh = contexts.get(id);
      const promptRead = mode === "read-only" ? { ...read, note: undefined } : read;
      return refresh ? { ...promptRead, compaction: refresh } : promptRead;
    };
    host.read = wrapper;
    shared = { original, wrapper, live: isEnabled, step: isEnabledForStep, policy, contexts, owners: 0 };
    installed.set(host, shared);
  }
  shared.owners += 1;
  const owned = shared;
  let disposed = false;
  return {
    isInstalled: () => !disposed && host.read === owned.wrapper,
    noteSkipped(event, sessionId) {
      if (!sessionId) return;
      // Same bookkeeping the wrapper's skipped branches perform. A skipped
      // compaction or start leaves an outstanding refresh for the next
      // admitted prompt; a skipped dispose releases the session's state.
      if (event === "agent/created" || event === "compaction/start") owned.contexts.set(sessionId, randomUUID());
      else if (event === "session/dispose") owned.contexts.delete(sessionId);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      if (--owned.owners !== 0) return;
      // Do not overwrite a later extension's replacement.
      if (host.read === owned.wrapper) host.read = owned.original;
      installed.delete(host);
    },
  };
}
