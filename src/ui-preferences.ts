import { readFileSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { DEFAULT_MCP_TOOLS_MODE, isMcpToolsMode, type McpToolsMode } from "./mcp-tool-policy.js";
import { isMemoryMode, type MemoryMode } from "./session-admission.js";

/** Preferences owned by this manager, not by OpenViking. They live in the
 * plugin's own file under the DSH home rather than in ovcli.conf: that file
 * only carries keys the official plugin declares. */
export interface UiPreferences {
  /** Whether the composer shows the per-session OpenViking pill. Off by default:
   * the session toggle keeps working (and defaults to on) while hidden. */
  showInputToggle: boolean;
  /** Which OpenViking MCP tools the model may use. `no-remember` by default:
   * `remember` has no peer argument, so an explicit call writes to the
   * user-level space. Automatic capture, commit and recall are HTTP calls and
   * never depend on this setting. */
  mcpTools: McpToolsMode;
  /** Admission for sessions the host created as subagents. Read-only by
   * default: reads stay, new capture/commit does not. */
  subagentMode: MemoryMode;
  /** Admission for a turn whose input came from a confirmed schedule task.
   * Read-only by default for the same reason. */
  automationMode: MemoryMode;
}

export const DEFAULT_UI_PREFERENCES: UiPreferences = {
  showInputToggle: false,
  mcpTools: DEFAULT_MCP_TOOLS_MODE,
  subagentMode: "read-only",
  automationMode: "read-only",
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

async function readObject(path: string): Promise<Record<string, unknown>> {
  try {
    const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    // Missing or unreadable: a preference falls back to its default instead of
    // breaking the composer or the tool guard.
    return {};
  }
}

function readObjectSync(path: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export async function loadUiPreferences(path: string): Promise<UiPreferences> {
  return normalizePreferences(await readObject(path));
}

/** Startup read for the synchronous tool guard. The file is tiny (two booleans);
 * a missing or malformed file keeps the safety default: remember blocked. */
export function loadUiPreferencesSync(path: string): UiPreferences {
  return normalizePreferences(readObjectSync(path));
}

const PREFERENCE_KEYS = ["showInputToggle", "mcpTools", "disableMcpRemember", "subagentMode", "automationMode"] as const;

/** Validate a PUT body: only known keys with the right type are accepted. A
 * patch may carry either key or both; an empty object is not a no-op. */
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
  if ("mcpTools" in record && "disableMcpRemember" in record) {
    throw new Error("mcpTools and disableMcpRemember cannot be sent together");
  }
  if ("mcpTools" in record) {
    if (!isMcpToolsMode(record.mcpTools)) throw new Error("mcpTools must be all, no-remember, read-only, or off");
    patch.mcpTools = record.mcpTools;
  }
  if ("disableMcpRemember" in record) {
    if (typeof record.disableMcpRemember !== "boolean") throw new Error("disableMcpRemember must be a boolean");
    patch.mcpTools = record.disableMcpRemember ? "no-remember" : "all";
  }
  if ("subagentMode" in record) {
    if (!isMemoryMode(record.subagentMode)) throw new Error("subagentMode must be full, read-only, or off");
    patch.subagentMode = record.subagentMode;
  }
  if ("automationMode" in record) {
    if (!isMemoryMode(record.automationMode)) throw new Error("automationMode must be full, read-only, or off");
    patch.automationMode = record.automationMode;
  }
  if (Object.keys(patch).length === 0) throw new Error("at least one preference is required");
  return patch;
}

/** Merge the patch into the stored object and replace the file atomically.
 * Keys a later version may add survive a write from this one. */
export async function saveUiPreferences(path: string, patch: Partial<UiPreferences>): Promise<UiPreferences> {
  const next: Record<string, unknown> = { ...(await readObject(path)), ...patch };
  // The boolean is a migration input only; writing the level retires it so the
  // file cannot carry two answers to the same question.
  if (patch.mcpTools !== undefined) delete next.disableMcpRemember;
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.tmp-${process.pid}-${Date.now()}`;
  await writeFile(temporary, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  await rename(temporary, path);
  return loadUiPreferences(path);
}
