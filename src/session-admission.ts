export type MemoryMode = "full" | "read-only" | "off";
export type AdmissionReason = "default" | "user" | "subagent" | "schedule-task" | "parent-task" | "preferences-unavailable";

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
export function resolveMemoryAdmission(input: SessionAdmissionInput = {}): MemoryAdmission {
  if (input.enabled === false || input.requestedMode === "off") return admission("off", "user");
  if (input.origin === "subagent" && input.parentMode === "off") return admission("off", "parent-task");
  if (input.origin === "subagent") return admission("read-only", "subagent");
  if (input.requestedMode === "read-only") return admission("read-only", "user");
  if (input.automation) return admission("read-only", "schedule-task");
  return admission("full", "default");
}
