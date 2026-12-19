import { OPENVIKING_MCP_PREFIX, OPENVIKING_WRITE_TOOLS, type McpToolsMode } from "./mcp-tool-policy.js";

export { OPENVIKING_MCP_PREFIX };

const WRITE_TOOLS = new Set(OPENVIKING_WRITE_TOOLS.map((tool) => `${OPENVIKING_MCP_PREFIX}${tool}`));

// Mirror of official 1.0.8 `isOvWriteTool` so a read-only step snapshot still
// denies writes when the official session policy is held at normal during a
// live/step disagreement. Keep the known list and name pattern in sync with
// the official policy classifier; the official guard remains authoritative
// whenever it sees the read-only policy itself.
const SESSION_READ_ONLY_WRITE_TOOLS = new Set([
  "remember", "write", "edit", "rm", "mv", "cp", "mkdir", "forget",
  "add_resource", "add_skill", "link", "unlink", "commit",
  "batch_write", "set_tags", "batch_set_tags", "reindex", "privacy_upsert",
  "invoke_mcp_tool",
  ...OPENVIKING_WRITE_TOOLS,
]);
const SESSION_READ_ONLY_WRITE_NAME = /^(?:add_|write|edit|delete|remove|forget|remember|update_|upsert|set_|batch_write|batch_set_|create_|invoke_|mv$|rm$|cp$|mkdir$|link$|unlink$|commit$|reindex$|privacy_upsert$)/i;

type ToolDefinitionWithAnnotations = {
  annotations?: { readOnlyHint?: unknown };
  origin?: { annotations?: { readOnlyHint?: unknown } };
};

/** Same classification as the official read-only guard, except that the
 * generic upstream proxy is always denied: its target can be a write whatever
 * annotation the server supplies. `search` always stays readable; for other
 * tools an explicit `readOnlyHint` decides, otherwise they fall back to the
 * known write list and mutating-name pattern. */
export function openVikingReadOnlyToolDenialReason(name: unknown, definition?: unknown): string | undefined {
  if (typeof name !== "string" || !name.startsWith(OPENVIKING_MCP_PREFIX)) return undefined;
  const raw = name.slice(OPENVIKING_MCP_PREFIX.length);
  if (raw === "search") return undefined;
  const tool = definition as ToolDefinitionWithAnnotations | undefined;
  const annotations = tool?.annotations ?? tool?.origin?.annotations;
  const isWrite = raw === "invoke_mcp_tool" || (annotations && typeof annotations.readOnlyHint === "boolean"
    ? annotations.readOnlyHint === false
    : SESSION_READ_ONLY_WRITE_TOOLS.has(raw) || SESSION_READ_ONLY_WRITE_NAME.test(raw));
  if (!isWrite) return undefined;
  return "OpenViking is read-only for this session, so its memory write tools are unavailable. Reads and automatic recall stay available; ask the user to switch the session to read/write in the OpenViking pill if memory writes are needed.";
}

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
