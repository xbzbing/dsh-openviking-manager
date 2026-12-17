export type MemoryMode = "full" | "off";
export type AdmissionReason = "default" | "user" | "subagent" | "schedule-task" | "parent-task" | "preferences-unavailable";

export function isMemoryMode(value: unknown): value is MemoryMode {
  return value === "full" || value === "off";
}

/** What the manager admits for sessions the host classified rather than the
 * user. Both are manager preferences and both default to full: subagents and
 * automation batches are no longer tightened by the manager, but a user may
 * still choose to close them. */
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
  /** Official 1.0.8's policy service propagates a parent off to every child
   * sharing parentSession (including forks). Older versions keep the
   * manager's subagent-only lineage rule. */
  inheritParentOff?: boolean;
  automation?: boolean;
}

export interface MemoryAdmission {
  readonly mode: MemoryMode;
  readonly reason: AdmissionReason;
  readonly canRead: boolean;
  readonly canWrite: boolean;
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
  if (input.parentMode === "off" && (input.origin === "subagent" || input.inheritParentOff)) return admission("off", "parent-task");
  if (input.origin === "subagent") return admission(defaults.subagent, "subagent");
  if (input.automation) return admission(defaults.automation, "schedule-task");
  return admission("full", "default");
}
