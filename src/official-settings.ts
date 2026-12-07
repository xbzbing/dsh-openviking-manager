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
  options: OfficialSettingsOptions = {}, modules = installedModules): SettingsResolution {
  if (!modules) throw new Error("Official settings schema unavailable");
  const resolved = resolveOfficialKnobSettings(modules.schema, config, env, options);
  const host = options.hostInput ?? {};
  const connection = modules.credentials.resolveConnection("dsh", { env, files: { cliFile: config, ovFile: { dsh: options.legacy ?? {} },
    cliPath: options.cliPath ?? "inline", ovPath: "inline" }, hostInput: { peerId: host.peerId } });
  const peerId = modules.peer.resolvePluginPeerId({ ...resolved, sources: resolved.rawSources, credentials: connection, hostInput: host.peerId, env });
  let peerSource: SettingsResolution["peerSource"] = "default";
  if (typeof host.peerId === "string" && host.peerId.trim()) peerSource = "host";
  else if (connection.credentialSource !== "ovcli" && env.OPENVIKING_PEER_ID?.trim()) peerSource = "env";
  else if (peerId && resolved.configured.has("peerId") && resolved.rawSources.peerId === "ovcli.conf") peerSource = resolved.sources.peerId!;
  else if (peerId && connection.peerId === peerId) peerSource = "ovcli";
  else if (peerId) peerSource = resolved.sources.peerId!;
  return { ...resolved, peerId, peerSource };
}

export async function readOfficialSettings(config: Record<string, unknown>, env: Record<string, string | undefined>, options: OfficialSettingsOptions = {}): Promise<SettingsResolution> {
  return resolveOfficialSettings(config, env, options, options.officialPackageDir ? await loadModules(options.officialPackageDir) : installedModules);
}

function peerSourceProjection(config: Record<string, unknown>, env: Record<string, string | undefined>, options: OfficialSettingsOptions, modules = installedModules) {
  const resolved = resolveOfficialSettings(config, env, options, modules);
  if (!modules?.peer.peerSourceTemplates || resolved.sources.peerSource === undefined) throw new Error("Official peer source schema unavailable");
  // The official normalizer owns its preset semantics. Suppress raw-value
  // warnings here: a config view must not echo untrusted values into logs.
  const templates = modules.peer.peerSourceTemplates(resolved.settings.peerSource, () => {});
  if (!Array.isArray(templates) || !templates.every(value => typeof value === "string")) throw new Error("Official peer source schema unavailable");
  return { templates, source: resolved.sources.peerSource, configured: resolved.configured.has("peerSource") };
}

export function resolveOfficialPeerSource(config: Record<string, unknown>, env: Record<string, string | undefined>, options: OfficialSettingsOptions = {}) {
  return peerSourceProjection(config, env, options);
}

export async function readOfficialPeerSource(config: Record<string, unknown>, env: Record<string, string | undefined>, options: OfficialSettingsOptions = {}) {
  return peerSourceProjection(config, env, options, options.officialPackageDir ? await loadModules(options.officialPackageDir) : installedModules);
}
