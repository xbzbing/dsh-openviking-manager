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
}

export interface FlowPolicy {
  modeForEvent(sessionId: string, event: string, payload: Record<string, unknown>): MemoryMode;
  /** The caller owns a separately verified native read path; do not also run
   * the original prompt with a different profile refresh revision. */
  useNativeReads?: boolean;
}

const STEP_EVENTS = new Set(["agent/pre-step", "session/event", "compaction/start"]);
const LIVE_EVENTS = new Set(["agent/created", "session/dispose"]);

interface SharedGate {
  original: FlowHost["read"];
  wrapper: FlowHost["read"];
  live: GateSessionEnabled;
  step: GateSessionEnabled;
  policy: FlowPolicy | undefined;
  owners: number;
}

const installed = new WeakMap<FlowHost, SharedGate>();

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
      // Startup mixes reads with pending-write replay. Defer it for read-only
      // sessions and let the next real prompt run the official profile path.
      const skipped = mode === "off" || (mode === "read-only" && (event !== "agent/pre-step" || policy?.useNativeReads === true));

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
      if (skipped) return { ...read, skip: read.skip || (mode === "off" ? "openviking-manager-disabled" : "openviking-manager-read-only") };
      if (event !== "agent/pre-step") return read;
      if (!contexts.has(id)) contexts.set(id, randomUUID());
      const refresh = contexts.get(id);
      const promptRead = mode === "read-only" ? { ...read, note: undefined } : read;
      return refresh ? { ...promptRead, compaction: refresh } : promptRead;
    };
    host.read = wrapper;
    shared = { original, wrapper, live: isEnabled, step: isEnabledForStep, policy, owners: 0 };
    installed.set(host, shared);
  }
  shared.owners += 1;
  const owned = shared;
  let disposed = false;
  return {
    isInstalled: () => !disposed && host.read === owned.wrapper,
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
