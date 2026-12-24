/** Contract-bounded compatibility adapter, not a public OpenViking extension.
 * Resolve before apply so either plugin load order shares the same modules.
 * Missing peers and unverified shapes stay visibly unavailable. */

import { readFileSync } from "node:fs";
import { wrapOpenVikingFlow, type FlowHost, type FlowPolicy } from "./openviking-flow-gate.js";
import { verifySharedFlowContract, verifyWorkProofContract } from "./openviking-flow-contract.js";
import type { RegistryLike } from "./openviking-restart.js";
import type { SessionGateReason, SessionGateStatus } from "./session-gate-status.js";

export type GateSessionEnabled = (sessionId: unknown) => boolean;

type Adapter =
  | {
    kind: "flow";
    plugin: unknown;
    host: FlowHost;
    version?: string;
    /** Whether the audited shared flow exposes the in-process recall observer.
     * This is reporting-only capability: the session gate never depends on it. */
    workProof: boolean;
  }
  | { kind: "unavailable"; reason: SessionGateReason; version?: string };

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
    // Candidates are selected by the shared-flow architecture contract,
    // never by a patch-version allowlist. The 0.5.x runtime seam is gone.
    const contract = verifySharedFlowContract(entry);
    if (contract.kind === "unavailable") return unavailable(contract.reason, version);
    const { default: host } = await import(new URL("host.mjs", entry).href) as { default: FlowHost };
    // Runtime presence is necessary, but never sufficient for admission: the
    // nonexecuting seam contract already passed above. The wrapper identity
    // is checked by the gate itself, so no metadata snapshot is pinned here.
    if (typeof host?.read !== "function") return unavailable("contract-mismatch", version);
    return { kind: "flow", plugin: await import(entry), host, version, workProof: verifyWorkProofContract(entry) };
  } catch {
    return unavailable("adapter-unavailable", version);
  }
}

export const resolvedOpenVikingAdapter = await resolveOpenVikingAdapter();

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
    const gate = wrapOpenVikingFlow(adapter.host, isEnabled, isEnabledForStep, flowPolicy);
    release = gate.dispose;
    noteSkipped = (event, sessionId) => gate.noteSkipped(event, sessionId);
    matches = () => {
      try { return gate.isInstalled(); }
      catch { return false; }
    };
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
