import { COMMIT_TUNING_KEYS, readCanonicalCommitFileValues, type CommitTuningPatch } from "./commit-tuning.js";
import { readConfigRevision, readConfigSnapshot } from "./config-mutation.js";
import { writeOvcliObject } from "./ovcli-config.js";

export class RevisionConflictError extends Error {
  constructor() {
    super("ovcli.conf changed; reload the configuration before saving");
    this.name = "RevisionConflictError";
  }
}

function object(value: unknown, section: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`ovcli.conf ${section} must be a JSON object`);
  }
  return value as Record<string, unknown>;
}

function parseConfig(text: string | null): Record<string, unknown> {
  if (text === null) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // JSON.parse errors may include a snippet containing credentials.
    throw new Error("ovcli.conf is not valid JSON");
  }
  return object(parsed, "root");
}

function integerOrNull(value: unknown, key: string, min: number, max: number): number | null {
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${key} must be an integer between ${min} and ${max}, or null`);
  }
  return value;
}

/** The API passes values, not its revision envelope, to this parser. */
export function parseCommitTuningPatch(raw: unknown): CommitTuningPatch {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("commit tuning values must be a JSON object");
  }
  const body = raw as Record<string, unknown>;
  if (Object.keys(body).length !== COMMIT_TUNING_KEYS.length
    || !COMMIT_TUNING_KEYS.every((key) => Object.hasOwn(body, key))) {
    throw new Error("commit tuning values must contain exactly the three supported keys");
  }
  const commitTokenThreshold = integerOrNull(body.commitTokenThreshold, "commitTokenThreshold", 1000, 1000000);
  const commitIdleSeconds = integerOrNull(body.commitIdleSeconds, "commitIdleSeconds", 0, 604800);
  const autoCommitOnCompact = body.autoCommitOnCompact;
  if (autoCommitOnCompact !== null && typeof autoCommitOnCompact !== "boolean") {
    throw new Error("autoCommitOnCompact must be a boolean, or null");
  }
  return { commitTokenThreshold, commitIdleSeconds, autoCommitOnCompact };
}

/** Caller serializes the entire save/reload transaction with withConfigMutation. */
export async function saveCommitTuning(
  path: string, patch: CommitTuningPatch, expectedRevision: string, officialPackageDir?: string,
): Promise<{ changed: boolean; revision: string }> {
  const values = parseCommitTuningPatch(patch);
  if (typeof expectedRevision !== "string" || !/^[a-f0-9]{64}$/.test(expectedRevision)) {
    throw new Error("revision must be a configuration revision");
  }
  const snapshot = await readConfigSnapshot(path);
  if (snapshot.revision !== expectedRevision) throw new RevisionConflictError();
  const existing = parseConfig(snapshot.text);
  const shared = { ...(Object.hasOwn(existing, "plugin") ? object(existing.plugin, "plugin") : {}) };
  const harness = { ...(Object.hasOwn(shared, "dsh") ? object(shared.dsh, "plugin.dsh") : {}) };
  // Preserve the original raw spelling of unchanged, valid official values.
  // Explicit inheritance still deletes; a changed scalar is written strictly.
  let canonical: CommitTuningPatch | undefined;
  try { canonical = await readCanonicalCommitFileValues(harness, officialPackageDir); } catch { /* Explicit repair/restoration remains possible in this low-level writer. */ }
  let changed = false;
  for (const key of COMMIT_TUNING_KEYS) {
    if (values[key] === null) {
      if (Object.hasOwn(harness, key)) {
        delete harness[key];
        changed = true;
      }
    } else if (!Object.hasOwn(harness, key) || (harness[key] !== values[key] && canonical?.[key] !== values[key])) {
      harness[key] = values[key];
      changed = true;
    }
  }
  if (!changed) return { changed: false, revision: snapshot.revision };
  if (Object.keys(harness).length === 0) delete shared.dsh;
  else shared.dsh = harness;
  // Best-effort detection of non-cooperating writers. Atomic rename below is
  // not cross-process CAS; another process can still race after this check.
  if (await readConfigRevision(path) !== snapshot.revision) throw new RevisionConflictError();
  await writeOvcliObject(path, { ...existing, plugin: shared });
  return { changed: true, revision: await readConfigRevision(path) };
}
