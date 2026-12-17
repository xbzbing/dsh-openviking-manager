/** Safe, bounded capability data returned by the existing session-toggle API.
 * No package paths, import errors or secrets cross into the browser. */
export type SessionGateReason = "plugin-unavailable" | "unsupported-version" | "adapter-unavailable"
  | "fingerprint-mismatch" | "contract-mismatch" | "module-mismatch" | "adapter-replaced";

export type SessionGateStatus =
  | { available: true; kind: "legacy" | "flow" | "policy" }
  | { available: false; kind: "unavailable"; reason: SessionGateReason };

const readers = new Map<symbol, () => SessionGateStatus>();

export function getSessionGateStatus(): SessionGateStatus {
  const reader = [...readers.values()].at(-1);
  return reader?.() ?? { available: false, kind: "unavailable", reason: "plugin-unavailable" };
}

export function registerSessionGateStatus(reader: () => SessionGateStatus): () => void {
  const owner = Symbol("openviking-session-gate");
  readers.set(owner, reader);
  return () => { readers.delete(owner); };
}
