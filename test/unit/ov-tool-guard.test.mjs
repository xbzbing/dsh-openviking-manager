import test from "node:test";
import assert from "node:assert/strict";
import { OPENVIKING_MCP_PREFIX, openVikingToolDenialReason } from "../../lib/ov-tool-guard.js";

const tool = (name) => `${OPENVIKING_MCP_PREFIX}${name}`;

test("denies OpenViking MCP tools only while the session policy is disabled", () => {
  assert.equal(openVikingToolDenialReason(tool("search"), true), undefined);
  const reason = openVikingToolDenialReason(tool("search"), false);
  assert.equal(typeof reason, "string");
  assert.match(reason, /disabled/i);
});

test("the default level blocks only remember", () => {
  const reason = openVikingToolDenialReason(tool("remember"), true, "no-remember");
  assert.match(reason, /Explicit OpenViking memory writes are disabled/);
  assert.equal(openVikingToolDenialReason(tool("search"), true, "no-remember"), undefined);
  assert.equal(openVikingToolDenialReason(tool("remember"), true, "all"), undefined);
});

test("read-only blocks the write tools and keeps the reads", () => {
  for (const write of ["remember", "write", "edit", "forget", "add_resource", "add_skill", "set_acl", "invoke_mcp_tool"]) {
    assert.match(openVikingToolDenialReason(tool(write), true, "read-only"), /write tools are turned off/, write);
  }
  for (const read of ["search", "read", "find", "list", "tree", "grep", "glob", "session_history", "health"]) {
    assert.equal(openVikingToolDenialReason(tool(read), true, "read-only"), undefined, read);
  }
});

test("off blocks every OpenViking tool", () => {
  assert.match(openVikingToolDenialReason(tool("search"), true, "off"), /MCP tools are turned off/);
  assert.match(openVikingToolDenialReason(tool("remember"), true, "off"), /MCP tools are turned off/);
});

test("the session-off message keeps precedence over the MCP level", () => {
  assert.match(openVikingToolDenialReason(tool("remember"), false, "off"), /disabled for this session/i);
});

test("never denies non-OpenViking tools", () => {
  assert.equal(openVikingToolDenialReason("write_file", false), undefined);
  assert.equal(openVikingToolDenialReason("mcp__other__memory_save", false), undefined);
  assert.equal(openVikingToolDenialReason(undefined, false), undefined);
});
