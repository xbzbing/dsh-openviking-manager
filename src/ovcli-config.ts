import { chmod, mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export interface OvcliConfigView {
  url: string;
  account: string;
  user: string;
  apiKeySet: boolean;
  apiKeyMasked: string;
}

/** Server-only connection fields. Never return this shape from an API route. */
export interface OvcliConnectionSnapshot {
  url: string;
  apiKey: string;
  account: string;
  user: string;
}

export type OvcliConnectionLoadResult =
  | { kind: "missing" }
  | { kind: "invalid-json"; message: string }
  | { kind: "invalid-shape"; message: string }
  | { kind: "ready"; connection: OvcliConnectionSnapshot; permissionWarning: boolean };

export type OvcliLoadResult =
  | { kind: "missing"; config: OvcliConfigView }
  | { kind: "invalid-json"; message: string; config: OvcliConfigView }
  | { kind: "invalid-shape"; message: string; config: OvcliConfigView }
  | { kind: "ready"; config: OvcliConfigView; permissionWarning: boolean };

export interface OvcliConfigInput {
  url: string;
  account: string;
  user: string;
  /** Undefined preserves a previously stored user key. */
  apiKey?: string;
}

const EMPTY_CONFIG: OvcliConfigView = {
  url: "http://127.0.0.1:1933",
  account: "",
  user: "",
  apiKeySet: false,
  apiKeyMasked: "",
};

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function maskKey(value: string): string {
  // A short key has no safe prefix/suffix to reveal: showing two characters of
  // a five-character key would hand over most of it.
  if (value.length <= 8) return value === "" ? "" : "••••";
  return `${value.slice(0, 2)}…${value.slice(-3)}`;
}

function viewOf(value: Record<string, unknown>): OvcliConfigView {
  const apiKey = asString(value.api_key);
  return {
    url: asString(value.url) || EMPTY_CONFIG.url,
    account: asString(value.account) || asString(value.account_id),
    user: asString(value.user) || asString(value.user_id),
    apiKeySet: apiKey !== "",
    apiKeyMasked: maskKey(apiKey),
  };
}

function isUnsafeMode(mode: number): boolean {
  return (mode & 0o077) !== 0;
}

export function assertHttpEndpoint(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error("OpenViking URL must be an absolute http(s) URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("OpenViking URL must be an absolute http(s) URL");
  }
  return parsed.toString().replace(/\/$/, "");
}

export async function readOvcliObject(path: string): Promise<Record<string, unknown>> {
  try {
    const raw = await readFile(path, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error("ovcli.conf must contain a JSON object");
    }
    return parsed as Record<string, unknown>;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
}

/** Atomically replace ovcli.conf with the caller's merged object, verbatim:
 * unknown keys written by other tools survive, and the 0600 mode is kept. */
export async function writeOvcliObject(path: string, next: Record<string, unknown>): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.tmp-${process.pid}-${Date.now()}`;
  await writeFile(temporary, `${JSON.stringify(next, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  await chmod(temporary, 0o600);
  await rename(temporary, path);
}

export async function loadOvcliUserKey(path: string): Promise<string> {
  const stored = await readOvcliObject(path);
  return asString(stored.api_key);
}

async function readOvcliFile(path: string): Promise<
  | { kind: "missing" }
  | { kind: "invalid-json" | "invalid-shape"; message: string }
  | { kind: "ready"; value: Record<string, unknown>; permissionWarning: boolean }
> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "missing" };
    throw error;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { kind: "invalid-json", message: "ovcli.conf is not valid JSON" };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { kind: "invalid-shape", message: "ovcli.conf must contain a JSON object" };
  }

  const info = await stat(path);
  return { kind: "ready", value: parsed as Record<string, unknown>, permissionWarning: isUnsafeMode(info.mode) };
}

/** Read the endpoint, identity and user key from one file snapshot. Callers
 * that make outbound requests must use this result as a unit; a later save
 * must never be able to pair a new key with an older endpoint. */
export async function loadOvcliConnection(path: string): Promise<OvcliConnectionLoadResult> {
  const snapshot = await readOvcliFile(path);
  if (snapshot.kind !== "ready") return snapshot;
  const value = snapshot.value;
  return {
    kind: "ready",
    connection: {
      url: asString(value.url) || EMPTY_CONFIG.url,
      apiKey: asString(value.api_key),
      account: asString(value.account) || asString(value.account_id),
      user: asString(value.user) || asString(value.user_id),
    },
    permissionWarning: snapshot.permissionWarning,
  };
}

export async function loadOvcliConfig(path: string): Promise<OvcliLoadResult> {
  const snapshot = await readOvcliFile(path);
  if (snapshot.kind !== "ready") {
    return { ...snapshot, config: EMPTY_CONFIG };
  }
  return { kind: "ready", config: viewOf(snapshot.value), permissionWarning: snapshot.permissionWarning };
}

/** The origin a stored URL points at, or undefined when it is not a URL. A
 * credential is scoped to an origin: changing the origin must not send the old
 * key to the new server. */
function originOf(value: string): string | undefined {
  try {
    return new URL(value).origin;
  } catch {
    return undefined;
  }
}

export async function saveOvcliConfig(path: string, input: OvcliConfigInput): Promise<OvcliConfigView> {
  const url = assertHttpEndpoint(input.url);
  const existing = await readOvcliObject(path);
  const existingKey = asString(existing.api_key);
  const previousUrl = asString(existing.url);
  // A key is a credential for one origin. Keep it only while the endpoint
  // stays on that origin; an endpoint rewrite (which a rebinding page could
  // attempt) would otherwise forward the stored user key to a new server.
  const endpointOriginChanged = previousUrl !== "" && originOf(previousUrl) !== originOf(url);
  const apiKey = input.apiKey === undefined
    ? (endpointOriginChanged ? "" : existingKey)
    : input.apiKey.trim();
  const next: Record<string, unknown> = {
    ...existing,
    url,
    api_key: apiKey,
    account: input.account.trim(),
    user: input.user.trim(),
  };

  await writeOvcliObject(path, next);
  return viewOf(next);
}

export async function repairOvcliPermissions(path: string): Promise<void> {
  await chmod(path, 0o600);
}
