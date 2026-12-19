import test from "node:test";
import assert from "node:assert/strict";
import { OPENVIKING_MCP_PREFIX, openVikingReadOnlyToolDenialReason, openVikingToolDenialReason } from "../../lib/ov-tool-guard.js";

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

test("session read-only mirrors the official write classifier and keeps read tools", () => {
  const writes = [
    "remember", "write", "edit", "rm", "mv", "cp", "mkdir", "forget",
    "add_resource", "add_skill", "link", "unlink", "commit", "batch_write",
    "set_tags", "batch_set_tags", "reindex", "privacy_upsert", "invoke_mcp_tool",
    "set_acl", "cancel_watch", "delete_something", "update_memory", "create_item",
  ];
  for (const name of writes) assert.match(openVikingReadOnlyToolDenialReason(tool(name)), /read-only/i, name);
  for (const name of ["search", "find", "read", "list", "tree", "grep", "glob", "stat", "abstract", "overview", "session_history", "rule_search"]) {
    assert.equal(openVikingReadOnlyToolDenialReason(tool(name)), undefined, name);
  }
  assert.equal(openVikingReadOnlyToolDenialReason("write_file"), undefined);
  assert.equal(openVikingReadOnlyToolDenialReason("mcp__other__remember"), undefined);
});

test("session read-only honors official readOnlyHint annotations except for search", () => {
  assert.equal(openVikingReadOnlyToolDenialReason(tool("remember"), { annotations: { readOnlyHint: true } }), undefined);
  assert.match(openVikingReadOnlyToolDenialReason(tool("health"), { annotations: { readOnlyHint: false } }), /read-only/i);
  assert.match(openVikingReadOnlyToolDenialReason(tool("health"), { origin: { annotations: { readOnlyHint: false } } }), /read-only/i);
  assert.equal(openVikingReadOnlyToolDenialReason(tool("search"), { annotations: { readOnlyHint: false } }), undefined);
  assert.equal(openVikingReadOnlyToolDenialReason(tool("remember"), { annotations: { readOnlyHint: "false" } }) !== undefined, true,
    "a malformed annotation falls back to the known write list");
});

test("the generic MCP proxy always fails closed in read-only, whatever its annotation", () => {
  for (const definition of [
    undefined,
    { annotations: { readOnlyHint: true } },
    { origin: { annotations: { readOnlyHint: true } } },
    { annotations: { readOnlyHint: "true" } },
    { annotations: { readOnlyHint: false } },
  ]) {
    assert.match(openVikingReadOnlyToolDenialReason(tool("invoke_mcp_tool"), definition), /read-only/i);
  }
});
