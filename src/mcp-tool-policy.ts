/** Model-facing prefix of the bridged OpenViking MCP tools. Mirrors
 * `MCP_SERVER_NAME = "openviking"` in the official memory plugin. The name is
 * copied rather than read from the installed package: a server rename would
 * make every prefix match miss, and the call-time guard would still deny calls
 * while `off` silently hid nothing. `test/unit/mcp-tool-restriction.test.mjs`
 * pins the prefix, so a rename has to be a deliberate edit here. */
export const OPENVIKING_MCP_PREFIX = "mcp__openviking__";

/** How much of the OpenViking MCP tool surface the model may use.
 *
 * None of these levels touch long-term memory: capture, commit and recall are
 * HTTP calls from the official plugin, not MCP tools. Only the model's own
 * manual reads and writes are gated here. `no-remember` is the default because
 * `remember` has no peer argument and writes to the user-level space. */
export type McpToolsMode = "all" | "no-remember" | "read-only" | "off";

export const MCP_TOOLS_MODES: readonly McpToolsMode[] = ["all", "no-remember", "read-only", "off"];
export const DEFAULT_MCP_TOOLS_MODE: McpToolsMode = "no-remember";

export function isMcpToolsMode(value: unknown): value is McpToolsMode {
  return value === "all" || value === "no-remember" || value === "read-only" || value === "off";
}

/** Tools that change OpenViking state. `read-only` removes exactly these and
 * keeps the rest, so a new read tool from a server upgrade needs no release.
 * `invoke_mcp_tool` can reach any upstream tool, so it counts as a write. */
export const OPENVIKING_WRITE_TOOLS = [
  "remember",
  "write",
  "edit",
  "forget",
  "add_resource",
  "add_skill",
  "set_acl",
  "privacy_upsert",
  "cancel_watch",
  "invoke_mcp_tool",
] as const;

/** Names to hide for one level. `available` is the agent's current tool list;
 * `off` can only hide what the registry has announced, so a later sync after
 * `tools/change` widens that set. A deny entry may name a tool that is not
 * registered yet: `tools.restrict` accepts unknown names. */
export function openVikingDenyList(mode: McpToolsMode, available: readonly string[] = []): string[] {
  if (mode === "all") return [];
  if (mode === "no-remember") return [`${OPENVIKING_MCP_PREFIX}remember`];
  if (mode === "read-only") return OPENVIKING_WRITE_TOOLS.map((tool) => `${OPENVIKING_MCP_PREFIX}${tool}`);
  return available.filter((name) => name.startsWith(OPENVIKING_MCP_PREFIX));
}
