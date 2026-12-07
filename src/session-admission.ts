export type MemoryMode = "full" | "read-only" | "off";
export type AdmissionReason = "default" | "user" | "subagent" | "schedule-task" | "parent-task" | "preferences-unavailable";

export function isMemoryMode(value: unknown): value is MemoryMode {
  return value === "full" || value === "read-only" || value === "off";
}

/** What the manager admits for sessions the host classified rather than the
 * user. Both are manager preferences; the default keeps subagents and
 * confirmed automation read-only, which is the cost-control decision. */
export interface RestrictedSessionDefaults {
  subagent: MemoryMode;
  automation: MemoryMode;
}

export const DEFAULT_RESTRICTED_SESSION_DEFAULTS: RestrictedSessionDefaults = {
  subagent: "read-only",
  automation: "read-only",
};

export interface SessionAdmissionInput {
  enabled?: boolean;
  requestedMode?: MemoryMode;
  origin?: string;
  parentMode?: MemoryMode;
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
  if (input.origin === "subagent" && input.parentMode === "off") return admission("off", "parent-task");
  if (input.requestedMode === "read-only") return admission("read-only", "user");
  if (input.origin === "subagent") return admission(defaults.subagent, "subagent");
  if (input.automation) return admission(defaults.automation, "schedule-task");
  return admission("full", "default");
}
