const PREFIX = "mcp__openviking__";
const DENIAL = "OpenViking is read-only for this session. This request is outside the verified read contract and is unavailable; use an explicit content URI with supported parameters. Unknown tools, credential access, composite execution, and download URL issuance are not enabled.";
const LIVE_DENIAL = "OpenViking is read-only for this session. A full read can execute Live Context tools. Use a paginated read with an explicit nonnegative limit or positive offset; live execution has not been verified for this mode.";

type Validator = (value: unknown) => boolean;
type Fields = Record<string, Validator>;

/** Only JSON-style data records; do not evaluate model-supplied accessors. */
function isRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return false;
  return Reflect.ownKeys(value).every((key) => {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return typeof key === "string" && descriptor?.enumerable === true && "value" in descriptor;
  });
}

const text: Validator = (v) => typeof v === "string";
const bool: Validator = (v) => typeof v === "boolean";
const number: Validator = (v) => typeof v === "number" && Number.isFinite(v);
const integer = (min: number, max = Number.MAX_SAFE_INTEGER): Validator =>
  (v) => typeof v === "number" && Number.isSafeInteger(v) && v >= min && v <= max;
const oneOf = (...values: unknown[]): Validator => (v) => values.includes(v);
const array = (item: Validator): Validator => (v) => {
  if (!Array.isArray(v) || Reflect.ownKeys(v).length !== v.length + 1) return false;
  for (let index = 0; index < v.length; index++) {
    const descriptor = Object.getOwnPropertyDescriptor(v, index);
    if (!descriptor || !("value" in descriptor) || !item(descriptor.value)) return false;
  }
  return true;
};
const nullable = (validate: Validator): Validator => (v) => v === null || validate(v);

function fields(value: unknown, shape: Fields, required: string[] = []): boolean {
  return isRecord(value)
    && required.every((key) => Object.hasOwn(value, key))
    && Object.entries(value).every(([key, v]) => Object.hasOwn(shape, key) && shape[key]!(v));
}

/**
 * Explicit, canonical content scopes, not an authorization replacement. The
 * server still checks account/peer/ACL. Reject root/privacy/internal scopes and
 * encodings, traversal, variables, query/fragment and unverified aliases rather
 * than guessing how another layer canonicalizes them. Raw Unicode is preserved.
 */
const contentUri: Validator = (value) => {
  if (typeof value !== "string" || !value.startsWith("viking://")) return false;
  if (value !== value.trim() || /[\\%?#{}\u0000-\u001f\u007f]/u.test(value)) return false;
  const path = value.slice("viking://".length).replace(/\/$/u, "");
  const parts = path.split("/");
  if (parts.some((part) => !part || part === "." || part === ".." || /[:]/u.test(part))) return false;
  if (parts[0] === "resources") return true;
  if (parts[0] === "agent") return parts[1] === "skills";
  const start = parts[0] === "~" ? 1 : parts[0] === "user" && parts[1] ? 2 : -1;
  if (start < 0) return false;
  if (["memories", "resources", "skills", "sessions"].includes(parts[start] ?? "")) return true;
  return parts[start] === "peers" && !!parts[start + 1]
    && ["memories", "resources"].includes(parts[start + 2] ?? "");
};

const tags = nullable(array(text));
const commonSearch: Fields = {
  query: text,
  target_uri: contentUri,
  limit: integer(1),
  min_score: number,
  level: nullable(array(integer(0, 2))),
  context_type: nullable(array(oneOf("memory", "resource", "skill"))),
  tags,
  read_content: bool,
  events_time_decay_protection: nullable(text),
};

// Actual registered shapes, checked against the requesting agent's Tool.listTools
// and the tagged v0.5.7 implementation, not inferred from readOnly annotations.
// https://github.com/volcengine/OpenViking/blob/v0.5.7/openviking/server/mcp_endpoint.py
// find/search read_content -> fs.read_visible only (lines 1133-1145), unlike read.
// fs_service.py lines 1451-1485 read/sanitize stored bytes, without Live Context
// dispatch or credential restoration. session/history.py lines 578-638 and
// 653-673 use visibility sanitization and open(auto_create=False), not capture.
// This is a version-specific contract, not attestation of a changed server.
const CONTRACTS: Record<string, Validator> = {
  find: (v) => fields(v, commonSearch, ["query", "target_uri"]),
  search: (v) => fields(v, {
    ...commonSearch,
    min_score: nullable(number),
    mode: oneOf("list"),
    search_type: oneOf("semantic", "keywords"),
    // The list path has no context assembly/dedup/session-load options here.
    args: nullable((args) => fields(args, {
      bm25_k1: (n) => number(n) && (n as number) > 0,
      bm25_b: (n) => number(n) && (n as number) >= 0 && (n as number) <= 1,
      post_process_input_limit: integer(1, 2000000),
    })),
  }, ["query", "target_uri"]),
  grep: (v) => fields(v, {
    uri: contentUri, pattern: (p) => array(text)(p) && (p as unknown[]).length > 0,
    case_insensitive: bool, node_limit: integer(1), tags, include_tags: bool,
  }, ["uri", "pattern"]),
  glob: (v) => fields(v, { uri: contentUri, pattern: text, node_limit: integer(1) }, ["uri", "pattern"]),
  list: (v) => fields(v, {
    uri: contentUri, recursive: bool, offset: integer(0), limit: nullable(integer(1)),
    sort_by: nullable(oneOf("name", "mtime")), sort_order: oneOf("asc", "desc"), tags, include_tags: bool,
  }, ["uri"]),
  tree: (v) => fields(v, {
    uri: contentUri, level_limit: integer(0), node_limit: integer(1),
    include_abstract: bool, tags, include_tags: bool, offset: integer(0), limit: nullable(integer(1)),
  }, ["uri"]),
  read: (v) => fields(v, {
    uri: contentUri,
    uris: (uris) => array(contentUri)(uris) && (uris as unknown[]).length > 0,
    offset: integer(0), limit: integer(-1),
  }) && isRecord(v) && Object.hasOwn(v, "uri") !== Object.hasOwn(v, "uris"),
  session_history: (v) => fields(v, {
    action: oneOf("search", "read", "overview"),
    // IDs are opaque, but cannot be substituted URI/path requests.
    session: (s) => text(s) && !/[\\/\u0000-\u001f\u007f]/u.test(s as string),
    query: text, role: oneOf("user", "assistant", "tool"), from_id: text, to_id: text, id: text,
    before: integer(0, 20), after: integer(0, 20), offset: integer(0), limit: integer(1, 16000),
  }, ["action"]),
  list_users: (v) => fields(v, { query: text, page: integer(1), limit: integer(1), include_credentials: oneOf(false) }),
  list_groups: (v) => fields(v, {}),
  get_acl: (v) => fields(v, { uri: contentUri }, ["uri"]),
  health: (v) => fields(v, {}),
  rule_search: (v) => fields(v, {
    task_context: (s) => text(s) && (s as string).length > 0 && (s as string).length <= 64000,
    rule_probability_threshold: (n) => number(n) && (n as number) >= 0 && (n as number) <= 1,
  }, ["task_context"]),
};

/**
 * Synchronous policy for the caller's read-only mode; full/off belong to its
 * existing guard. This is a tool-routing boundary, not content DLP or a network
 * firewall, and reads can still incur retrieval/audit/model costs.
 *
 * Limits are deliberate: implicit root queries/listings, search context mode or
 * session state, privacy tools, discovery/unknown contracts and download (which
 * issues a one-time capability token at v0.5.7 lines 1477-1485) are not adapted.
 * Native plugin profile/recall/WM reads do not pass through this MCP policy.
 */
export function readOnlyOpenVikingToolDenial(
  name: unknown,
  args: unknown,
): string | undefined {
  if (typeof name !== "string" || !name.startsWith(PREFIX)) return undefined;
  const tool = name.slice(PREFIX.length);
  try {
    if (!Object.hasOwn(CONTRACTS, tool) || !CONTRACTS[tool]!(args)) return DENIAL;
    // v0.5.7 lines 1381-1384: ANY complete text read can execute Live Context.
    // No URI prefix or extension proves static content. Pagination bypasses
    // that dispatch; even a full-looking file can only return stored text here.
    if (tool === "read" && isRecord(args)
      && (args.offset ?? 0) === 0 && (args.limit ?? -1) === -1) return LIVE_DENIAL;
    return undefined;
  } catch {
    // Unknown input can include throwing proxies. Never echo its error/values.
    return DENIAL;
  }
}
