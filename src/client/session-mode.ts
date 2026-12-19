/** Session memory modes exposed by the server. The server reports which ones
 * the installed official plugin can enforce: older versions only full/off,
 * while the official 1.0.8+ policy service also supports read-only. */
export type MemoryMode = "full" | "read-only" | "off";

/** Least privilege first, matching the platform's permission menus. */
export const SESSION_MODE_ORDER: readonly MemoryMode[] = ["off", "read-only", "full"];

export function isMemoryMode(value: unknown): value is MemoryMode {
  return value === "full" || value === "read-only" || value === "off";
}

/** What a stored restricted default currently permits. A read-only default on
 * a runtime without the policy service stays in the file but admits only off;
 * it is not the same thing as the user choosing off. */
export interface RestrictedModeState {
  subagentMode: MemoryMode;
  automationMode: MemoryMode;
  effective: { subagentMode: MemoryMode; automationMode: MemoryMode };
}

export function restrictedModeStateFrom(value: unknown): RestrictedModeState | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const v = value as Record<string, unknown>;
  if (!isMemoryMode(v.subagentMode) || !isMemoryMode(v.automationMode)) return undefined;
  const effective = v.effective;
  if (typeof effective !== "object" || effective === null || Array.isArray(effective)) return undefined;
  const e = effective as Record<string, unknown>;
  if (!isMemoryMode(e.subagentMode) || !isMemoryMode(e.automationMode)) return undefined;
  // Capability loss can only degrade a stored read-only choice to off.
  // full and off have no such projection and must match their stored value.
  const project = (stored: MemoryMode, value: MemoryMode) => value === stored
    || (stored === "read-only" && value === "off");
  if (!project(v.subagentMode, e.subagentMode) || !project(v.automationMode, e.automationMode)) return undefined;
  return {
    subagentMode: v.subagentMode, automationMode: v.automationMode,
    effective: { subagentMode: e.subagentMode, automationMode: e.automationMode },
  };
}

/** Parse the capability list. Older servers omit it and keep the two modes
 * they have always supported; a malformed list never enables read-only. */
export function parseSessionModes(value: unknown): readonly MemoryMode[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const modes = new Set<MemoryMode>();
  for (const entry of value) {
    if (!isMemoryMode(entry) || modes.has(entry)) return undefined;
    modes.add(entry);
  }
  if (!modes.has("full") || !modes.has("off")) return undefined;
  return SESSION_MODE_ORDER.filter((mode) => modes.has(mode));
}

/** Capability from a response that may predate the modes field. */
export function sessionModesFromResponse(value: unknown): readonly MemoryMode[] {
  if (value === undefined) return ["off", "full"];
  return parseSessionModes(value) ?? ["off", "full"];
}
