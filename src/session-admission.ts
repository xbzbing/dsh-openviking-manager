export type MemoryMode = "full" | "read-only" | "off";
export type AdmissionReason = "default" | "user" | "subagent" | "schedule-task" | "parent-task" | "read-only-unavailable" | "preferences-unavailable";

export function isMemoryMode(value: unknown): value is MemoryMode {
  return value === "full" || value === "read-only" || value === "off";
}

/** What the manager admits for sessions the host classified rather than the
 * user. Both are manager preferences and both default to full: subagents and
 * automation batches are no longer tightened by the manager, but a user may
 * still choose read-only or off when the runtime supports read-only. */
export interface RestrictedSessionDefaults {
  subagent: MemoryMode;
  automation: MemoryMode;
}

export const DEFAULT_RESTRICTED_SESSION_DEFAULTS: RestrictedSessionDefaults = {
  subagent: "full",
  automation: "full",
};

export interface SessionAdmissionInput {
  enabled?: boolean;
  requestedMode?: MemoryMode;
  origin?: string;
  parentMode?: MemoryMode;
  /** Official 1.0.8's policy service propagates the strictest parent policy
   * (off or read-only) to every child sharing parentSession (including forks).
   * Older versions keep the manager's subagent-only lineage rule. */
  inheritParentOff?: boolean;
  automation?: boolean;
}

export interface MemoryAdmission {
  readonly mode: MemoryMode;
  readonly reason: AdmissionReason;
  readonly canRead: boolean;
  readonly canWrite: boolean;
}

const MODE_RANK: Record<MemoryMode, number> = { full: 0, "read-only": 1, off: 2 };

/** The strictest of several memory modes: off beats read-only, which beats full. */
export function strictestMemoryMode(...modes: MemoryMode[]): MemoryMode {
  let best: MemoryMode = "full";
  for (const mode of modes) if (MODE_RANK[mode] > MODE_RANK[best]) best = mode;
  return best;
}

function admission(mode: MemoryMode, reason: AdmissionReason): MemoryAdmission {
  return { mode, reason, canRead: mode !== "off", canWrite: mode === "full" };
}

/** Read permission and write permission are deliberately independent. A
 * parent's full permission never promotes its child to a writer. */
export function resolveMemoryAdmission(
  input: SessionAdmissionInput = {},
  defaults: RestrictedSessionDefaults = DEFAULT_RESTRICTED_SESSION_DEFAULTS,
): MemoryAdmission {
  if (input.enabled === false || input.requestedMode === "off") return admission("off", "user");
  let chosen: { mode: MemoryMode; reason: AdmissionReason } | undefined;
  if (input.origin === "subagent" || input.inheritParentOff) {
    if (input.parentMode === "off" || input.parentMode === "read-only") {
      chosen = { mode: input.parentMode, reason: "parent-task" };
    }
  }
  if (input.requestedMode === "read-only" && (!chosen || MODE_RANK["read-only"] > MODE_RANK[chosen.mode])) {
    chosen = { mode: "read-only", reason: "user" };
  }
  const automatic: { mode: MemoryMode; reason: AdmissionReason } = input.origin === "subagent"
    ? { mode: defaults.subagent, reason: "subagent" }
    : input.automation ? { mode: defaults.automation, reason: "schedule-task" }
      : { mode: "full", reason: "default" };
  // An explicit read-only choice is persisted, but it is not a way to reopen
  // reads that a stricter restricted-session default (off) already closed.
  if (!chosen || MODE_RANK[automatic.mode] > MODE_RANK[chosen.mode]) chosen = automatic;
  return admission(chosen.mode, chosen.reason);
}
