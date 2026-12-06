import test from "node:test";
import assert from "node:assert/strict";
import { readOnlyOpenVikingToolDenial } from "../../lib/ov-read-tool-policy.js";

const check = (name, args = {}) => readOnlyOpenVikingToolDenial(`mcp__openviking__${name}`, args);

test("read-only rejects explicit writes and unknown contracts", () => {
  for (const name of ["write", "edit", "add_resource", "add_skill", "remember", "forget",
    "set_acl", "privacy_upsert", "cancel_watch", "invoke_mcp_tool", "unknown_read"] ) {
    assert.equal(typeof check(name), "string", name);
  }
});

test("does not classify other namespaces or non-string names", () => {
  for (const name of [undefined, null, 2, {}, "read", "mcp__other__write", "mcp__openviking_write"] ) {
    assert.equal(readOnlyOpenVikingToolDenial(name, null), undefined);
  }
});

const resource = "viking://resources/repos/project";
const memory = "viking://~/peers/github.com-example-project/memories/profile.md";
const staticRequests = [
  ["find", { query: "project", target_uri: resource, read_content: true, context_type: ["resource"], level: [0, 2] }],
  ["find", { query: "project", target_uri: "viking://~/memories" }],
  ["search", { query: "project", target_uri: resource, mode: "list", read_content: true }],
  ["search", { query: "project", target_uri: resource, search_type: "keywords", args: { bm25_k1: 1.2, bm25_b: 0.75 } }],
  ["grep", { uri: resource, pattern: ["class", "function"], case_insensitive: true }],
  ["glob", { uri: resource, pattern: "**/*.md" }],
  ["list", { uri: resource, recursive: true, offset: 0, limit: 20, sort_by: "mtime", sort_order: "desc" }],
  ["tree", { uri: resource, include_abstract: true, level_limit: 3 }],
  ["read", { uri: memory, limit: 200 }],
  ["read", { uris: [memory, "viking://agent/skills/code/SKILL.md"], limit: 200 }],
  ["read", { uri: resource + "/README.md", offset: 1 }],
  ["read", { uri: "viking://user/alice/resources/diagram.png", limit: 100 }],
  ["read", { uri: "viking://user/alice/peers/github.com-example-project/memories/profile.md", limit: 50 }],
  ["session_history", { action: "search", query: "test", session: "sample#one,sample#two", role: "tool" }],
  ["session_history", { action: "read", id: "sample#870", limit: 1000 }],
  ["session_history", { action: "overview" }],
  ["list_users", { query: "alice", include_credentials: false }],
  ["list_groups", {}],
  ["get_acl", { uri: resource }],
  ["health", {}],
  ["rule_search", { task_context: "Read the project spec", rule_probability_threshold: 0.7 }],
];

test("allows verified static reads with their registered parameter shapes", () => {
  for (const [name, args] of staticRequests) assert.equal(check(name, args), undefined, name);
});

test("full read is not safe by extension, namespace, or a caller-supplied annotation", () => {
  for (const uri of [memory, resource + "/README.md", "viking://agent/skills/code/SKILL.md", resource + "/live-context.txt"]) {
    assert.match(check("read", { uri }), /paginated|Live Context/i);
    assert.equal(typeof check("read", { uri, limit: -1, offset: 0 }), "string");
    assert.equal(typeof check("read", { uri, limit: 20, readOnly: true }), "string");
  }
  assert.equal(check("read", { uri: resource + "/live-context.txt", offset: 0, limit: 0 }), undefined);
});

test("rejects credential disclosure and composite execution even if called read-only", () => {
  for (const args of [{ include_credentials: true }, { include_credentials: "false" },
    { include_credentials: 1 }, { include_credentials: null }, { api_key: "fake-secret" }]) {
    assert.equal(typeof check("list_users", args), "string");
  }
  for (const name of ["privacy_resolve", "privacy_tree", "privacy_upsert", "invoke_mcp_tool", "find_mcp_tools", "list_watches"]) {
    assert.equal(typeof check(name, { reference: "fake-secret", readOnlyHint: true }), "string");
  }
});

test("requires bounded content namespaces rather than ROOT/default searches", () => {
  for (const name of ["find", "search"]) {
    for (const target_uri of [undefined, "", "viking://", "viking://~", "viking://user/alice", "viking://agent"]) {
      const args = { query: "project" };
      if (target_uri !== undefined) args.target_uri = target_uri;
      assert.equal(typeof check(name, args), "string", `${name}: ${target_uri}`);
    }
  }
  for (const name of ["list", "tree", "glob"]) assert.equal(typeof check(name, {}), "string");
});

test("rejects URI traversal, substitutions, ambiguous aliases and privacy namespaces", () => {
  const unsafe = ["viking://", "viking://~/privacy/credential/github", "viking://user/alice/privacy/credential/github",
    "viking://user/alice/peers/project/privacy/key", "viking://agent/privacy/key", "viking://system/key",
    "viking://resources/../user/alice/privacy/key", "viking://resources/./README.md",
    "viking://resources/%2e%2e/user/alice/privacy/key", "viking://resources/%252e%252e/key",
    "viking://resources//README.md", "viking://resources/README.md?scope=privacy",
    "viking://resources/README.md#secret", "viking://resources/{calendar:today}/key",
    "viking://resources\\..\\privacy", "viking://resources/file\u0000", " viking://resources/file",
    "viking://~alice/memories/file", "viking://memories/profile.md", "https://example.com/README.md"];
  for (const uri of unsafe) {
    for (const [name, args] of [["read", { uri, limit: 20 }], ["list", { uri }], ["tree", { uri }],
      ["grep", { uri, pattern: ["key"] }], ["glob", { uri, pattern: "*.md" }], ["get_acl", { uri }]]) {
      assert.equal(typeof check(name, args), "string", `${name}: ${uri}`);
    }
    assert.equal(typeof check("find", { query: "test", target_uri: uri }), "string", uri);
  }
});

test("preserves safe explicit aliases and unicode content paths", () => {
  for (const uri of ["viking://resources/", "viking://~/resources/", "viking://~/memories/用户/编码规范.md",
    "viking://~/skills/code/SKILL.md", "viking://~/sessions/sample/messages.jsonl",
    "viking://user/alice/memories/profile.md", "viking://agent/skills/code/SKILL.md"]) {
    assert.equal(check("read", { uri, limit: 200 }), undefined, uri);
  }
});

test("does not allow partial batches to smuggle an unsafe URI", () => {
  for (const args of [
    { uris: [memory, "viking://~/privacy/credential/github"], limit: 100 },
    { uris: [], limit: 100 }, { uri: memory, uris: [memory], limit: 100 },
    { uri: [memory], limit: 100 }, { uris: memory, limit: 100 },
  ]) assert.equal(typeof check("read", args), "string");
});

test("rejects non-object arguments, unknown fields, prototype values and accessors", () => {
  for (const args of [undefined, null, [], "{}", 1, true, new Date(), Object.create({ uri: resource })]) {
    assert.equal(typeof readOnlyOpenVikingToolDenial("mcp__openviking__list", args), "string");
  }
  assert.equal(typeof check("find", { query: "test", target_uri: resource, filter: { privacy: true } }), "string");
  assert.equal(typeof check("health", { hidden: "fake-secret" }), "string");
  let called = false;
  const args = Object.defineProperty({}, "uri", { enumerable: true, get() { called = true; return resource; } });
  assert.equal(typeof check("list", args), "string");
  assert.equal(called, false);
  assert.equal(check("list", Object.freeze({ uri: resource })), undefined);
});

test("array parameters must be dense data, without accessors or extra fields", () => {
  const sparse = new Array(2);
  sparse[1] = memory;
  assert.equal(typeof check("read", { uris: sparse, limit: 100 }), "string");
  let called = false;
  const accessor = Object.defineProperty([memory], "0", { get() { called = true; return memory; } });
  assert.equal(typeof check("read", { uris: accessor, limit: 100 }), "string");
  assert.equal(called, false);
  assert.equal(typeof check("find", { query: "test", target_uri: resource,
    context_type: Object.assign(["memory"], { extra: "fake-secret" }) }), "string");
});

test("rejects parameter coercion and unverified search stateful modes", () => {
  const invalid = [
    ["read", { uri: memory, limit: "100" }], ["read", { uri: memory, limit: NaN }],
    ["read", { uri: memory, limit: Infinity }], ["read", { uri: memory, limit: 1.5 }],
    ["read", { uri: memory, limit: -2 }], ["read", { uri: memory, offset: -1, limit: 20 }],
    ["list", { uri: resource, recursive: "false" }], ["glob", { uri: resource, pattern: ["*.md"] }],
    ["grep", { uri: resource, pattern: "key" }], ["find", { query: "test", target_uri: resource, context_type: ["privacy"] }],
    ["find", { query: "test", target_uri: resource, read_content: "false" }],
    ["search", { query: "test", target_uri: resource, mode: "context" }],
    ["search", { query: "test", target_uri: resource, session_id: "sample" }],
    ["search", { query: "test", target_uri: resource, rewrite: "auto" }],
    ["search", { query: "test", target_uri: resource, args: { command: "write" } }],
    ["session_history", { action: "delete" }], ["session_history", { action: "overview", limit: "30" }],
    ["session_history", { action: "search", session: "viking://~/privacy/credential/key", query: "test" }],
  ];
  for (const [name, args] of invalid) assert.equal(typeof check(name, args), "string", name);
});

test("download issues a capability URL and stays unavailable until explicitly adapted", () => {
  assert.match(check("download", { uri: resource + "/README.md" }), /unavailable|verified/i);
});

test("denial reasons are static and never interpolate input or thrown errors", () => {
  const secret = "TEST_FAKE_SECRET_123456";
  for (const [name, args] of [[secret, { api_key: secret }], ["read", { uri: secret }],
    ["list_users", { include_credentials: true, query: secret }]]) {
    const denial = check(name, args);
    assert.equal(typeof denial, "string");
    assert.equal(denial.includes(secret), false);
  }
  const args = new Proxy({}, { getPrototypeOf() { throw new Error(secret); } });
  assert.equal(check("list", args).includes(secret), false);
});
