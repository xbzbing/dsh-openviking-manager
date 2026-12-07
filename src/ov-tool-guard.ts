import { OPENVIKING_MCP_PREFIX, OPENVIKING_WRITE_TOOLS, type McpToolsMode } from "./mcp-tool-policy.js";

export { OPENVIKING_MCP_PREFIX };

const WRITE_TOOLS = new Set(OPENVIKING_WRITE_TOOLS.map((tool) => `${OPENVIKING_MCP_PREFIX}${tool}`));

export function openVikingToolDenialReason(
  name: unknown,
  enabled: boolean,
  mode: McpToolsMode = "all",
): string | undefined {
  if (typeof name !== "string" || !name.startsWith(OPENVIKING_MCP_PREFIX)) return undefined;
  if (!enabled) {
    return "OpenViking is disabled for this session, so its memory tools are unavailable. Ask the user to re-enable the OpenViking toggle in the input bar if memory access is needed.";
  }
  // The manager's MCP level governs the model's own tool calls; automatic
  // capture, commit and recall are HTTP and never pass through here.
  if (mode === "off") {
    return "The OpenViking MCP tools are turned off in the OpenViking manager. Its automatic capture, commit and recall keep working; turn the level down from Off if the model needs to search manually.";
  }
  if (mode === "read-only" && WRITE_TOOLS.has(name)) {
    return "OpenViking MCP write tools are turned off in the OpenViking manager (Read-only level). Reads stay available; automatic capture and commit still record the conversation.";
  }
  // `remember` has no peer argument: an explicit call lands in the user-level
  // space instead of this project's peer. The manager setting blocks that one
  // tool while leaving automatic capture (which does carry the peer) alone.
  if (mode === "no-remember" && name === `${OPENVIKING_MCP_PREFIX}remember`) {
    return "Explicit OpenViking memory writes are disabled by the OpenViking manager. State the fact in the conversation instead; automatic capture records it with this project's peer.";
  }
  return undefined;
}
