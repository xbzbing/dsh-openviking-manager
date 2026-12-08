import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

export type OfficialSource = "default" | "env" | "workspace" | "plugin.dsh" | "plugin" | "ov.conf" | "host";
export interface OfficialSettingsOptions {
  legacy?: Record<string, unknown>;
  hostInput?: Record<string, unknown>;
  workspace?: Record<string, { value: unknown; layer: string } | undefined>;
  officialPackageDir?: string;
  cliPath?: string;
  /** Never fall back to the package this manager itself resolves; use the
   * built-in known key set instead. Used when a mounted host binding was
   * required and is absent, so a different installed copy cannot stand in. */
  fallbackOnly?: boolean;
}
interface Knob { name: string; aliases?: string[]; workspace?: string; default: unknown; harness?: Record<string, unknown> }
export interface OfficialKnobSchema {
  KNOBS: Knob[];
  coerceKnobValue(knob: Knob, raw: unknown, fallback: unknown): unknown;
  resolveKnobs(input: unknown): { settings: Record<string, unknown>; configured: Set<string>; sources: Record<string, string> };
}
export interface SettingsResolution {
  settings: Record<string, unknown>;
  configured: Set<string>;
  sources: Record<string, OfficialSource>;
  defaults: Record<string, unknown>;
  peerId: string;
  peerSource: OfficialSource | "ovcli";
  /** True when the values come from the built-in key set because the official
   * schema could not be read. The page renders, but must not auto-write. */
  degraded: boolean;
}
interface Modules {
  schema: OfficialKnobSchema;
  credentials: { resolveConnection(harness: string, options: unknown): { peerId: string; credentialSource: string } };
  peer: { resolvePluginPeerId(input: unknown): string; peerSourceTemplates?(source: unknown, onWarn: () => void): string[] };
}
function record(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
}
async function loadModules(packageDir?: string): Promise<Modules> {
  const root = packageDir ?? dirname(createRequire(import.meta.url).resolve("@openviking/dsh-memory-plugin/package.json"));
  const [schema, credentials, peer] = await Promise.all(["config-schema.mjs", "credentials.mjs", "workspace-peer.mjs"]
    .map(file => import(pathToFileURL(join(root, "shared", file)).href)));
  if (!Array.isArray(schema.KNOBS) || typeof schema.resolveKnobs !== "function" || typeof schema.coerceKnobValue !== "function"
    || typeof credentials.resolveConnection !== "function" || typeof peer.resolvePluginPeerId !== "function") throw new Error("Official settings schema unavailable");
  return { schema, credentials, peer } as Modules;
}
// Optional peer resolution is caught at module load; reads fail explicitly,
// never inventing defaults or causing an unhandled startup rejection.
const installedModules = await loadModules().catch(() => undefined);

/** Fail-soft declarations for the configuration page. They mirror the knobs
 * the UI reads from the official schema and are used only when the official
 * module cannot be loaded; the official module stays the source of truth for
 * every normal read. The set is deliberately the page's known keys, not a
 * second implementation of the official resolver. */
interface FallbackKnob extends Knob {
  type: "bool" | "int" | "number" | "enum" | "list" | "string" | "template";
  env?: string;
  min?: number;
  max?: number;
  values?: readonly string[];
}

/** Exported for the drift test that compares this table with the installed
 * official schema; it is not a second source of truth for production reads. */
export const FALLBACK_KNOBS: readonly FallbackKnob[] = [
  { name: "enabled", type: "bool", default: true, env: "OPENVIKING_MEMORY_ENABLED" },
  { name: "apiKey", type: "string", default: "" },
  { name: "accountId", type: "string", default: "" },
  { name: "userId", type: "string", default: "" },
  { name: "authMode", type: "enum", values: ["trusted", "api_key"], default: "", env: "OPENVIKING_AUTH_MODE", aliases: ["auth_mode"] },
  { name: "timeoutMs", type: "int", default: 15000, harness: { dsh: 10000 }, min: 1000, max: 300000, env: "OPENVIKING_TIMEOUT_MS", aliases: ["requestTimeoutMs"] },
  { name: "mcpEnabled", type: "bool", default: true },
  { name: "mcpToolCallTimeoutMs", type: "int", default: 60000, min: 1000, max: 600000 },
  { name: "dataDir", type: "string", default: "" },
  { name: "peerId", type: "string", default: "", env: "OPENVIKING_PEER_ID", aliases: ["peer_id"], workspace: "peer.id" },
  { name: "peerSource", type: "template", default: "", env: "OPENVIKING_PEER_SOURCE", workspace: "peer.source" },
  { name: "workspacePeer", type: "bool", default: true, env: "OPENVIKING_WORKSPACE_PEER" },
  { name: "autoRecall", type: "bool", default: true, env: "OPENVIKING_AUTO_RECALL", workspace: "recall.enabled" },
  { name: "recallLimit", type: "int", default: 10, min: 1, max: 50, env: "OPENVIKING_RECALL_LIMIT", workspace: "recall.max_items" },
  { name: "scoreThreshold", type: "number", default: 0.35, min: 0, max: 1, env: "OPENVIKING_SCORE_THRESHOLD", aliases: ["recallScoreThreshold"], workspace: "recall.score_threshold" },
  { name: "minQueryLength", type: "int", default: 3, min: 1, max: 64, env: "OPENVIKING_MIN_QUERY_LENGTH", aliases: ["recallMinQueryLength"] },
  { name: "recallTokenBudget", type: "int", default: 2000, min: 200, max: 50000, env: "OPENVIKING_RECALL_TOKEN_BUDGET", aliases: ["recallBudget"] },
  { name: "recallMaxContentChars", type: "int", default: 500, min: 100, max: 5000, env: "OPENVIKING_RECALL_MAX_CONTENT_CHARS" },
  { name: "recallPreferAbstract", type: "bool", default: true, env: "OPENVIKING_RECALL_PREFER_ABSTRACT" },
  { name: "recallPeerScope", type: "enum", values: ["all", "actor"], default: "all", env: "OPENVIKING_RECALL_PEER_SCOPE", workspace: "recall.peer_scope" },
  { name: "recallEventsDecayProtection", type: "string", default: "30d", harness: { magpie: "" }, env: "OPENVIKING_RECALL_EVENTS_DECAY_PROTECTION" },
  { name: "recallDedupTurns", type: "int", default: 5, min: 0, max: 20, env: "OPENVIKING_RECALL_DEDUP_TURNS", workspace: "recall.dedup_turns" },
  { name: "recallMaxTokens", type: "int", default: 1600, min: 64, max: 200000, env: "OPENVIKING_RECALL_MAX_TOKENS" },
  { name: "recallQueryExpansion", type: "enum", values: ["auto", "off"], default: "auto", env: "OPENVIKING_RECALL_QUERY_EXPANSION" },
  { name: "recallTimeoutMs", type: "int", default: 120000, min: 1000, max: 600000, env: "OPENVIKING_RECALL_TIMEOUT_MS" },
  { name: "recallContextTimeoutMs", type: "int", default: 0, min: 0, max: 600000, env: "OPENVIKING_RECALL_CONTEXT_TIMEOUT_MS" },
  { name: "recallExcludeUris", type: "list", default: [], env: "OPENVIKING_RECALL_EXCLUDE_URIS" },
  { name: "autoCapture", type: "bool", default: true, env: "OPENVIKING_AUTO_CAPTURE", aliases: ["syncTurns"], workspace: "capture.enabled" },
  { name: "captureMode", type: "enum", values: ["semantic", "keyword"], default: "semantic", env: "OPENVIKING_CAPTURE_MODE" },
  { name: "captureMaxLength", type: "int", default: 24000, min: 200, max: 100000, env: "OPENVIKING_CAPTURE_MAX_LENGTH" },
  { name: "captureTimeoutMs", type: "int", default: 0, min: 0, max: 600000, env: "OPENVIKING_CAPTURE_TIMEOUT_MS" },
  { name: "commitTokenThreshold", type: "int", default: 100000, min: 1000, max: 1000000, env: "OPENVIKING_COMMIT_TOKEN_THRESHOLD", workspace: "capture.commit_token_threshold" },
  { name: "autoCommitOnCompact", type: "bool", default: true, env: "OPENVIKING_AUTO_COMMIT_ON_COMPACT" },
  { name: "commitIdleSeconds", type: "int", default: 1800, min: 0, max: 604800, env: "OPENVIKING_COMMIT_IDLE_SECONDS" },
  { name: "skipSubagentSessions", type: "bool", default: false, env: "OPENVIKING_SKIP_SUBAGENT_SESSIONS" },
];

const INVALID = Symbol("invalid");

function coerceFallback(knob: FallbackKnob, raw: unknown): unknown {
  switch (knob.type) {
    case "bool":
      return raw === true || raw === "true" ? true : raw === false || raw === "false" ? false : INVALID;
    case "int": case "number": {
      const value = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() ? Number(raw) : Number.NaN;
      if (!Number.isFinite(value) || (knob.type === "int" && !Number.isInteger(value))) return INVALID;
      if (knob.min !== undefined && value < knob.min) return INVALID;
      if (knob.max !== undefined && value > knob.max) return INVALID;
      return value;
    }
    case "enum":
      return typeof raw === "string" && (raw === "" || knob.values!.includes(raw)) ? raw : INVALID;
    case "list":
      return Array.isArray(raw) ? raw : INVALID;
    case "string": case "template":
      return typeof raw === "string" ? raw : INVALID;
  }
}

function fallbackSchema(): OfficialKnobSchema {
  return {
    KNOBS: [...FALLBACK_KNOBS],
    coerceKnobValue: (knob, raw, fallback) => {
      const value = coerceFallback(knob as FallbackKnob, raw);
      return value === INVALID ? fallback : value;
    },
    resolveKnobs: (input: unknown) => {
      const { harness, layers, env } = (input ?? {}) as {
        harness?: string;
        layers?: Array<{ name?: unknown; data?: unknown }>;
        env?: Record<string, string | undefined>;
      };
      const settings: Record<string, unknown> = {};
      const sources: Record<string, string> = {};
      const configured = new Set<string>();
      for (const knob of FALLBACK_KNOBS) settings[knob.name] = (knob.harness?.[harness ?? ""] as unknown) ?? knob.default;
      const apply = (data: Record<string, unknown>, source: string) => {
        for (const knob of FALLBACK_KNOBS) {
          const keys = [...knob.aliases ?? [], knob.name];
          const key = keys.find((candidate) => Object.hasOwn(data, candidate) && data[candidate] !== undefined);
          if (key === undefined) continue;
          const value = coerceFallback(knob, data[key]);
          if (value === INVALID) continue;
          settings[knob.name] = value;
          sources[knob.name] = source;
          configured.add(knob.name);
        }
      };
      for (const layer of layers ?? []) {
        if (typeof layer?.name === "string" && layer.data && typeof layer.data === "object" && !Array.isArray(layer.data)) {
          apply(layer.data as Record<string, unknown>, layer.name);
        }
      }
      for (const knob of FALLBACK_KNOBS) {
        if (!knob.env || env?.[knob.env] === undefined) continue;
        const value = coerceFallback(knob, env[knob.env]);
        if (value === INVALID) continue;
        settings[knob.name] = value;
        sources[knob.name] = "env";
        configured.add(knob.name);
      }
      return { settings, configured, sources };
    },
  };
}

function fallbackModules(): Modules {
  return {
    schema: fallbackSchema(),
    credentials: {
      resolveConnection(_harness, options) {
        const input = record(options) as Record<string, unknown>;
        const files = record(input.files) as Record<string, unknown>;
        const cli = record(files.cliFile);
        const env = record(input.env) as Record<string, unknown>;
        const host = record(input.hostInput) as Record<string, unknown>;
        const peerId = [host.peerId, cli.peerId, cli.peer_id, env.OPENVIKING_PEER_ID]
          .find((value): value is string => typeof value === "string" && value.trim() !== "") ?? "";
        const credentialSource = typeof cli.api_key === "string" || typeof cli.apiKey === "string" ? "ovcli" : "default";
        return { peerId, credentialSource };
      },
    },
    peer: {
      resolvePluginPeerId(input) {
        const source = record(input) as Record<string, unknown>;
        const settings = record(source.settings) as Record<string, unknown>;
        const credentials = record(source.credentials) as Record<string, unknown>;
        const host = record(source.hostInput) as Record<string, unknown>;
        return [host.peerId, credentials.peerId, settings.peerId]
          .find((value): value is string => typeof value === "string" && value.trim() !== "") ?? "";
      },
      peerSourceTemplates(source) {
        if (Array.isArray(source)) return source.map(String).filter(Boolean);
        const raw = String(source ?? "").trim();
        if (!raw) return ["{git_remote}", "{git_root}"];
        if (raw === "git") return ["{git_remote}", "{git_root}"];
        if (raw === "cwd") return ["{cwd}"];
        if (raw === "none") return [];
        return raw.includes("{") ? [raw] : ["{git_remote}", "{git_root}"];
      },
    },
  };
}

/** One canonical raw-merge projection shared by all config cards. The coercion
 * is the actual official function, not a second local parser. */
export function resolveOfficialKnobSettings(schema: OfficialKnobSchema, config: Record<string, unknown>, env: Record<string, string | undefined>, options: OfficialSettingsOptions = {}) {
  const shared = record(config.plugin);
  const dsh = record(shared.dsh);
  const scalarShared = Object.fromEntries(Object.entries(shared).filter(([, value]) => !value || typeof value !== "object" || Array.isArray(value)));
  const workspace = Object.fromEntries(schema.KNOBS.filter(knob => knob.workspace && options.workspace?.[knob.workspace] !== undefined)
    .map(knob => [knob.name, options.workspace![knob.workspace!]!.value]));
  const file = { ...scalarShared, ...dsh, ...workspace };
  const host = options.hostInput ?? {};
  const legacy = { ...options.legacy, ...host };
  const resolved = schema.resolveKnobs({ harness: "dsh", layers: [{ name: "ov.conf", data: legacy }, { name: "ovcli.conf", data: file }], env });
  const sources: Record<string, OfficialSource> = {};
  const defaults: Record<string, unknown> = {};
  const invalid = Symbol("invalid");
  for (const knob of schema.KNOBS) {
    defaults[knob.name] = knob.harness?.dsh ?? knob.default;
    const layer = resolved.sources[knob.name];
    let source: OfficialSource = layer === "env" ? "env" : "default";
    if (layer === "ovcli.conf" || layer === "ov.conf") {
      const data = layer === "ovcli.conf" ? file : legacy;
      for (const key of [...knob.aliases ?? [], knob.name]) {
        if (!Object.hasOwn(data, key) || data[key] === undefined || schema.coerceKnobValue(knob, data[key], invalid) === invalid) continue;
        source = layer === "ov.conf" ? Object.hasOwn(host, key) ? "host" : "ov.conf"
          : Object.hasOwn(workspace, key) ? "workspace" : Object.hasOwn(dsh, key) ? "plugin.dsh" : "plugin";
      }
    }
    sources[knob.name] = source;
  }
  return { settings: resolved.settings, configured: resolved.configured, sources, defaults, rawSources: resolved.sources };
}

export function resolveOfficialSettings(config: Record<string, unknown>, env: Record<string, string | undefined> = {},
  options: OfficialSettingsOptions = {}, modules?: Modules, forceFallback = false): SettingsResolution {
  // Fail soft on the configuration page: a missing or damaged official schema
  // falls back to the page's known key set instead of failing every card.
  const configured = forceFallback ? undefined : modules ?? installedModules;
  const active = configured ?? fallbackModules();
  const degraded = configured === undefined;
  const resolved = resolveOfficialKnobSettings(active.schema, config, env, options);
  const host = options.hostInput ?? {};
  const connection = active.credentials.resolveConnection("dsh", { env, files: { cliFile: config, ovFile: { dsh: options.legacy ?? {} },
    cliPath: options.cliPath ?? "inline", ovPath: "inline" }, hostInput: { peerId: host.peerId } });
  const peerId = active.peer.resolvePluginPeerId({ ...resolved, sources: resolved.rawSources, credentials: connection, hostInput: host.peerId, env });
  let peerSource: SettingsResolution["peerSource"] = "default";
  if (typeof host.peerId === "string" && host.peerId.trim()) peerSource = "host";
  else if (connection.credentialSource !== "ovcli" && env.OPENVIKING_PEER_ID?.trim()) peerSource = "env";
  else if (peerId && resolved.configured.has("peerId") && resolved.rawSources.peerId === "ovcli.conf") peerSource = resolved.sources.peerId!;
  else if (peerId && connection.peerId === peerId) peerSource = "ovcli";
  else if (peerId) peerSource = resolved.sources.peerId!;
  return { ...resolved, peerId, peerSource, degraded };
}

export async function readOfficialSettings(config: Record<string, unknown>, env: Record<string, string | undefined>, options: OfficialSettingsOptions = {}): Promise<SettingsResolution> {
  let modules: Modules | undefined;
  let forceFallback = options.fallbackOnly === true;
  if (options.officialPackageDir) {
    modules = await loadModules(options.officialPackageDir).catch(() => undefined);
    // An explicit directory never falls back to a different installed copy.
    forceFallback = modules === undefined;
  } else if (!options.fallbackOnly) {
    modules = installedModules;
  }
  return resolveOfficialSettings(config, env, options, modules, forceFallback);
}

function peerSourceProjection(config: Record<string, unknown>, env: Record<string, string | undefined>, options: OfficialSettingsOptions, modules?: Modules, forceFallback = false) {
  const configured = forceFallback ? undefined : modules ?? installedModules;
  const active = configured ?? fallbackModules();
  const resolved = resolveOfficialSettings(config, env, options, configured, configured === undefined);
  if (!active.peer.peerSourceTemplates || resolved.sources.peerSource === undefined) throw new Error("Official peer source schema unavailable");
  // The official normalizer owns its preset semantics. Suppress raw-value
  // warnings here: a config view must not echo untrusted values into logs.
  const templates = active.peer.peerSourceTemplates(resolved.settings.peerSource, () => {});
  if (!Array.isArray(templates) || !templates.every(value => typeof value === "string")) throw new Error("Official peer source schema unavailable");
  return { templates, source: resolved.sources.peerSource, configured: resolved.configured.has("peerSource"), degraded: resolved.degraded };
}

export function resolveOfficialPeerSource(config: Record<string, unknown>, env: Record<string, string | undefined>, options: OfficialSettingsOptions = {}) {
  return peerSourceProjection(config, env, options);
}

export async function readOfficialPeerSource(config: Record<string, unknown>, env: Record<string, string | undefined>, options: OfficialSettingsOptions = {}) {
  let modules: Modules | undefined;
  let forceFallback = options.fallbackOnly === true;
  if (options.officialPackageDir) {
    modules = await loadModules(options.officialPackageDir).catch(() => undefined);
    forceFallback = modules === undefined;
  } else if (!options.fallbackOnly) {
    modules = installedModules;
  }
  return peerSourceProjection(config, env, options, modules, forceFallback);
}
