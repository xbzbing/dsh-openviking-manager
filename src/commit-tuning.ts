import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { readConfigSnapshot } from "./config-mutation.js";
import type { RecallTuningEnv, RecallTuningSource, WorkspaceKnobValues } from "./recall-tuning.js";

export const COMMIT_TUNING_KEYS = ["commitTokenThreshold", "commitIdleSeconds", "autoCommitOnCompact"] as const;
export type CommitTuningKey = typeof COMMIT_TUNING_KEYS[number];

export interface CommitTuningPatch {
  commitTokenThreshold: number | null;
  commitIdleSeconds: number | null;
  autoCommitOnCompact: boolean | null;
}

export interface CommitTuningKnob<T> {
  value: T;
  source: RecallTuningSource;
  configured: boolean;
  default: T;
  envVar: string;
  /** Only a successfully resolved, canonical env value; never invalid raw text. */
  envOverride: string;
  workspaceLayer: string;
  /** Safe scalar from plugin.dsh, or null when absent/invalid. */
  fileValue: T | null;
}

export interface CommitTuningKnobs {
  commitTokenThreshold: CommitTuningKnob<number>;
  commitIdleSeconds: CommitTuningKnob<number>;
  autoCommitOnCompact: CommitTuningKnob<boolean>;
}

export type CommitTuningView =
  | { kind: "ready"; revision: string; knobs: CommitTuningKnobs }
  | { kind: "unavailable"; revision: string; reason: string };

interface OfficialKnob {
  name: CommitTuningKey;
  type: "int" | "bool";
  default: number | boolean;
  env: string;
  min?: number;
  max?: number;
  workspace?: string;
  harness?: Record<string, unknown>;
}

interface OfficialResolution {
  settings: Record<string, unknown>;
  configured: Set<string>;
  sources: Record<string, unknown>;
}

interface OfficialSchema {
  knobs: OfficialKnob[];
  resolve: (input: { harness: string; layers: Array<{ name: string; data: Record<string, unknown> }>; env: RecallTuningEnv }) => OfficialResolution;
}

const DECLARATIONS = {
  commitTokenThreshold: { type: "int", min: 1000, max: 1000000, env: "OPENVIKING_COMMIT_TOKEN_THRESHOLD" },
  commitIdleSeconds: { type: "int", min: 0, max: 604800, env: "OPENVIKING_COMMIT_IDLE_SECONDS" },
  autoCommitOnCompact: { type: "bool", env: "OPENVIKING_AUTO_COMMIT_ON_COMPACT" },
} as const;

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function validValue(knob: OfficialKnob, value: unknown): value is number | boolean {
  return knob.type === "bool" ? typeof value === "boolean"
    : typeof value === "number" && Number.isInteger(value)
      && value >= knob.min! && value <= knob.max!;
}

/** Import the actual installed package's schema, not a copied resolver or a
 * version-based default. Only the three declarations cross this boundary. */
async function officialSchema(officialPackageDir?: string): Promise<OfficialSchema> {
  const packageDir = officialPackageDir ?? dirname(createRequire(import.meta.url)
    .resolve("@openviking/dsh-memory-plugin/package.json"));
  const module: unknown = await import(pathToFileURL(join(packageDir, "shared/config-schema.mjs")).href);
  const schema = record(module);
  if (!schema || !Array.isArray(schema.KNOBS) || typeof schema.resolveKnobs !== "function") {
    throw new Error("Official schema contract mismatch");
  }
  const declarations = schema.KNOBS;
  const knobs = COMMIT_TUNING_KEYS.map((key) => {
    const matches = declarations.filter((value: unknown) => record(value)?.name === key);
    const knob = record(matches[0]);
    const expected = DECLARATIONS[key];
    if (matches.length !== 1 || !knob || knob.type !== expected.type || knob.env !== expected.env
      || (expected.type === "int" && (knob.min !== expected.min || knob.max !== expected.max))
      || (knob.aliases !== undefined && (!Array.isArray(knob.aliases) || knob.aliases.length !== 0))
      || (knob.workspace !== undefined && (typeof knob.workspace !== "string" || !/^[a-z_]+\.[a-z_]+$/.test(knob.workspace)))) {
      throw new Error("Official schema contract mismatch");
    }
    const declaration = knob as unknown as OfficialKnob;
    if (!validValue(declaration, declaration.default)
      || (declaration.harness !== undefined && (!record(declaration.harness)
        || (declaration.harness.dsh !== undefined && !validValue(declaration, declaration.harness.dsh))))) {
      throw new Error("Official schema contract mismatch");
    }
    return declaration;
  });
  return { knobs, resolve: schema.resolveKnobs as OfficialSchema["resolve"] };
}

function projectedKnob(
  knob: OfficialKnob, result: OfficialResolution, harness: Record<string, unknown>, workspace: WorkspaceKnobValues,
): CommitTuningKnob<number | boolean> {
  const value = result.settings[knob.name];
  const fallback = knob.harness?.dsh ?? knob.default;
  if (!validValue(knob, value) || !validValue(knob, fallback)) throw new Error("Official resolution contract mismatch");
  const source = result.sources[knob.name] ?? "default";
  if (source !== "default" && source !== "plugin" && source !== "plugin.dsh" && source !== "workspace" && source !== "env") {
    throw new Error("Official resolution contract mismatch");
  }
  const fileValue = harness[knob.name];
  return {
    value, source, configured: result.configured.has(knob.name), default: fallback,
    envVar: knob.env, envOverride: source === "env" ? String(value) : "",
    workspaceLayer: source === "workspace" && knob.workspace ? workspace[knob.workspace]?.layer ?? "" : "",
    fileValue: validValue(knob, fileValue) ? fileValue : null,
  };
}

/** Read-only configuration plan, not proof of the mounted plugin's loaded
 * state. Opening the card never initializes configuration or reloads. */
export async function readCommitTuning(
  path: string,
  options: {
    env: RecallTuningEnv;
    workspace?: WorkspaceKnobValues;
    /** Host-only binding to a verified official plugin; never request input. */
    officialPackageDir?: string;
  },
): Promise<CommitTuningView> {
  const { text, revision } = await readConfigSnapshot(path);
  let config: Record<string, unknown>;
  let shared: Record<string, unknown>;
  let harness: Record<string, unknown>;
  try {
    const parsed = text === null ? {} : record(JSON.parse(text));
    if (!parsed) throw new Error("Invalid configuration");
    config = parsed;
    const plugin = Object.hasOwn(config, "plugin") ? record(config.plugin) : {};
    if (!plugin) throw new Error("Invalid configuration");
    shared = plugin;
    const dsh = Object.hasOwn(shared, "dsh") ? record(shared.dsh) : {};
    if (!dsh) throw new Error("Invalid configuration");
    harness = dsh;
  } catch {
    return { kind: "unavailable", revision, reason: "ovcli.conf must contain valid JSON object sections" };
  }
  try {
    const schema = await officialSchema(options.officialPackageDir);
    const workspace = options.workspace ?? {};
    const workspaceData = Object.fromEntries(schema.knobs
      .filter((knob) => knob.workspace && workspace[knob.workspace] !== undefined)
      .map((knob) => [knob.name, workspace[knob.workspace!]!.value]));
    const pick = (data: Record<string, unknown>) => Object.fromEntries(COMMIT_TUNING_KEYS
      .filter((key) => Object.hasOwn(data, key)).map((key) => [key, data[key]]));
    const resolved = schema.resolve({ harness: "dsh", layers: [
      { name: "plugin", data: pick(shared) }, { name: "plugin.dsh", data: pick(harness) },
      { name: "workspace", data: workspaceData },
    ], env: Object.fromEntries(schema.knobs.map((knob) => [knob.env, options.env[knob.env]])) });
    if (!record(resolved.settings) || !(resolved.configured instanceof Set) || !record(resolved.sources)) {
      throw new Error("Official resolution contract mismatch");
    }
    const knobs = Object.fromEntries(schema.knobs.map((knob) => [knob.name, projectedKnob(knob, resolved, harness, workspace)])) as unknown as CommitTuningKnobs;
    return { kind: "ready", revision, knobs };
  } catch {
    return { kind: "unavailable", revision, reason: "Official commit tuning schema is unavailable or incompatible" };
  }
}
