/** Session memory modes exposed by the server. The server reports which ones
 * the installed official plugin can enforce: older versions only full/off,
 * while the official 1.0.8+ policy service also supports read-only. */
export type MemoryMode = "full" | "read-only" | "off";

/** Least privilege first, matching the platform's permission menus. */
export const SESSION_MODE_ORDER: readonly MemoryMode[] = ["off", "read-only", "full"];

export function isMemoryMode(value: unknown): value is MemoryMode {
  return value === "full" || value === "read-only" || value === "off";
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
