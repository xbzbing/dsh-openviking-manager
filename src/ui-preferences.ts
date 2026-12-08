import { homedir } from "node:os";
import { join } from "node:path";
import { DEFAULT_MCP_TOOLS_MODE, isMcpToolsMode, type McpToolsMode } from "./mcp-tool-policy.js";
import {
  mergePreferences,
  ownProperties,
  readPreferences,
  readPreferencesSync,
  writePreferences,
} from "./preferences-file.js";
import {
  DEFAULT_RESTRICTED_SESSION_DEFAULTS,
  isMemoryMode,
  type MemoryMode,
} from "./session-admission.js";

/** Preferences owned by this manager, not by OpenViking. They live in the
 * plugin's own file under the DSH home rather than in ovcli.conf: that file
 * only carries keys the official plugin declares. The same file also holds the
 * per-session modes, so both readers share one storage contract. */
export interface UiPreferences {
  /** Whether the composer shows the per-session OpenViking pill. Off by default:
   * the session toggle keeps working (and defaults to on) while hidden. */
  showInputToggle: boolean;
  /** Which OpenViking MCP tools the model may use. `no-remember` by default:
   * `remember` has no peer argument, so an explicit call writes to the
   * user-level space. Automatic capture, commit and recall are HTTP calls and
   * never depend on this setting. */
  mcpTools: McpToolsMode;
  /** Admission for sessions the host created as subagents. Full by default,
   * like ordinary sessions; a user may close them here. */
  subagentMode: MemoryMode;
  /** Admission for a turn whose input came from a confirmed schedule task.
   * Full by default for the same reason. */
  automationMode: MemoryMode;
}

/** The restricted-mode defaults have one source, shared with the admission
 * registry; this file only maps them onto its own key names. */
export const DEFAULT_UI_PREFERENCES: UiPreferences = {
  showInputToggle: false,
  mcpTools: DEFAULT_MCP_TOOLS_MODE,
  subagentMode: DEFAULT_RESTRICTED_SESSION_DEFAULTS.subagent,
  automationMode: DEFAULT_RESTRICTED_SESSION_DEFAULTS.automation,
};

export function resolveUiPreferencesPath(env: { [key: string]: string | undefined } = process.env): string {
  const home = env.DSH_HOME?.trim() || join(homedir(), ".dsh");
  return join(home, "plugin-data", "dsh-openviking-manager", "preferences.json");
}

function normalizePreferences(stored: Record<string, unknown>): UiPreferences {
  return {
    showInputToggle: typeof stored.showInputToggle === "boolean" ? stored.showInputToggle : DEFAULT_UI_PREFERENCES.showInputToggle,
    mcpTools: isMcpToolsMode(stored.mcpTools) ? stored.mcpTools
      // The boolean this replaced: true hid remember, false allowed everything.
      : typeof stored.disableMcpRemember === "boolean" ? (stored.disableMcpRemember ? "no-remember" : "all")
        : DEFAULT_UI_PREFERENCES.mcpTools,
    subagentMode: isMemoryMode(stored.subagentMode) ? stored.subagentMode : DEFAULT_UI_PREFERENCES.subagentMode,
    automationMode: isMemoryMode(stored.automationMode) ? stored.automationMode : DEFAULT_UI_PREFERENCES.automationMode,
  };
}

/** Request-path read. A file that exists but cannot be parsed throws instead of
 * looking empty, so the route can report it and refuse to overwrite it. */
export async function loadUiPreferences(path: string): Promise<UiPreferences> {
  return normalizePreferences(await readPreferences(path));
}

/** Startup read for the synchronous tool guard. Unlike the request path this
 * cannot fail the plugin mount: a missing or damaged file keeps the safe
 * defaults (remember blocked, every session full). Damaged mode storage is
 * caught separately by the session-mode reader, which fails the admission
 * closed instead of admitting a lost `off` choice as full. */
export function loadUiPreferencesSync(path: string): UiPreferences {
  try {
    return normalizePreferences(readPreferencesSync(path));
  } catch {
    return { ...DEFAULT_UI_PREFERENCES };
  }
}

/** The retired boolean is read for migration but is not writable: a client
 * still sending it gets the unknown-key error, so the file cannot carry two
 * answers to the same question. */
const PREFERENCE_KEYS = ["showInputToggle", "mcpTools", "subagentMode", "automationMode"] as const;

/** Validate a PUT body: only known keys with the right type are accepted. A
 * patch may carry any subset of the known keys; an empty object is not a no-op. */
export function parseUiPreferencesPatch(body: unknown): Partial<UiPreferences> {
  if (typeof body !== "object" || body === null || Array.isArray(body)) throw new Error("body must be a JSON object");
  const record = body as Record<string, unknown>;
  const unknownKeys = Object.keys(record).filter((key) => !(PREFERENCE_KEYS as readonly string[]).includes(key));
  if (unknownKeys.length > 0) throw new Error(`unknown preference: ${unknownKeys.join(", ")}`);

  const patch: Partial<UiPreferences> = {};
  if ("showInputToggle" in record) {
    if (typeof record.showInputToggle !== "boolean") throw new Error("showInputToggle must be a boolean");
    patch.showInputToggle = record.showInputToggle;
  }
  if ("mcpTools" in record) {
    if (!isMcpToolsMode(record.mcpTools)) throw new Error("mcpTools must be all, no-remember, read-only, or off");
    patch.mcpTools = record.mcpTools;
  }
  if ("subagentMode" in record) {
    if (!isMemoryMode(record.subagentMode)) throw new Error("subagentMode must be full or off");
    patch.subagentMode = record.subagentMode;
  }
  if ("automationMode" in record) {
    if (!isMemoryMode(record.automationMode)) throw new Error("automationMode must be full or off");
    patch.automationMode = record.automationMode;
  }
  if (Object.keys(patch).length === 0) throw new Error("at least one preference is required");
  return patch;
}

/** Merge the patch into the stored object and replace the file atomically.
 * The read is strict: a damaged file is never replaced by a patch-only root,
 * which would drop the stored session modes and any key a later version added.
 * Writing the level retires the boolean it replaced. */
export async function saveUiPreferences(path: string, patch: Partial<UiPreferences>): Promise<UiPreferences> {
  const next = mergePreferences(await readPreferences(path), patch);
  if (patch.mcpTools !== undefined) delete next.disableMcpRemember;
  // A UI save is also a full-file write: retire the removed read-only session
  // level there too, so a later session-mode save does not have to.
  if (next.sessionModes && typeof next.sessionModes === "object" && !Array.isArray(next.sessionModes)) {
    next.sessionModes = ownProperties(Object.entries(next.sessionModes)
      .map(([id, value]) => [id, value === "read-only" ? "full" : value] as [string, unknown]));
  }
  // The two restricted defaults are memory modes too. They resolve to full
  // when read, and the next full-file save retires the stored read-only value
  // instead of leaving a level the current code no longer accepts.
  if (next.subagentMode === "read-only") next.subagentMode = "full";
  if (next.automationMode === "read-only") next.automationMode = "full";
  await writePreferences(path, next);
  return normalizePreferences(next);
}
