import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { mkdir, open, rename, unlink } from "node:fs/promises";
import { dirname } from "node:path";

/** UI preferences and per-session modes share one small manager-owned JSON
 * file, so every reader and writer must agree on the same format, size limit
 * and permissions. The one implementation lives here. */
export const MAX_PREFERENCES_BYTES = 2 * 1024 * 1024;

/** A storage problem callers must report instead of papering over. Treating a
 * damaged file as empty would let the next patch replace it with a bare root,
 * dropping the stored session modes and silently admitting them as full. */
export class PreferencesError extends Error {}

function sizeError(): PreferencesError {
  return new PreferencesError("Manager preferences exceed the 2 MiB size limit");
}

function checkSize(size: number): void {
  if (size > MAX_PREFERENCES_BYTES) throw sizeError();
}

function checkFile(file: { isFile(): boolean; size: number }): void {
  if (!file.isFile()) throw new PreferencesError("Manager preferences must be a regular file");
  checkSize(file.size);
}

/** Own data properties only: a stored `__proto__` key stays an ordinary key
 * instead of reaching `Object.prototype`. */
export function ownProperties(entries: Iterable<readonly [string, unknown]>): Record<string, unknown> {
  return Object.fromEntries(entries);
}

/** Reject anything that is not a JSON object, without echoing the value: it
 * may hold credentials or other unknown stored fields. */
export function preferencesObject(value: unknown, label = "Manager preferences"): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new PreferencesError(`${label} must be a JSON object`);
  }
  return value as Record<string, unknown>;
}

function parsePreferences(text: string | null): Record<string, unknown> {
  if (text === null) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // Native JSON errors may echo credentials or other unknown stored fields.
    throw new PreferencesError("Manager preferences file is unreadable: invalid JSON");
  }
  return preferencesObject(parsed);
}

function storageError(error: unknown): Error {
  return error instanceof PreferencesError ? error : new PreferencesError("Manager preferences file is unreadable");
}

function readTextSync(path: string): string | null {
  let fd: number;
  try {
    // Nonblocking prevents a substituted pipe from stalling before fstat.
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw storageError(error);
  }
  try {
    checkFile(fstatSync(fd));
    const bytes = Buffer.allocUnsafe(MAX_PREFERENCES_BYTES + 1);
    let length = 0;
    while (length < bytes.length) {
      const count = readSync(fd, bytes, length, bytes.length - length, null);
      if (count === 0) break;
      length += count;
    }
    checkSize(length);
    return bytes.toString("utf8", 0, length);
  } catch (error) {
    throw storageError(error);
  } finally {
    closeSync(fd);
  }
}

async function readText(path: string): Promise<string | null> {
  let file;
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw storageError(error);
  }
  try {
    checkFile(await file.stat());
    const bytes = Buffer.allocUnsafe(MAX_PREFERENCES_BYTES + 1);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await file.read(bytes, length, bytes.length - length, null);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    checkSize(length);
    return bytes.toString("utf8", 0, length);
  } catch (error) {
    throw storageError(error);
  } finally {
    await file.close();
  }
}

/** Pure startup read. A missing file is empty; a damaged one throws so the
 * caller can report unavailable preferences instead of assuming defaults. */
export function readPreferencesSync(path: string): Record<string, unknown> {
  return parsePreferences(readTextSync(path));
}

/** Request-path read with the same contract as the synchronous one. */
export async function readPreferences(path: string): Promise<Record<string, unknown>> {
  return parsePreferences(await readText(path));
}

/** Merge a validated patch over the stored root, keeping unknown root keys and
 * defining every key as an own data property (including `__proto__`). Later
 * entries win, so the patch overrides the stored value. */
export function mergePreferences(root: Record<string, unknown>, patch: object): Record<string, unknown> {
  return ownProperties([...Object.entries(root), ...Object.entries(patch)]);
}

/** Replace the file atomically: a private temporary file in the same directory,
 * then rename. A missing directory is created 0o700; an existing one keeps its
 * mode, so this never claims to repair permissions. Readers never observe a
 * partial file. */
export async function writePreferences(path: string, root: Record<string, unknown>): Promise<void> {
  const text = `${JSON.stringify(preferencesObject(root), null, 2)}\n`;
  checkSize(Buffer.byteLength(text, "utf8"));
  const temporary = `${path}.tmp-${randomUUID()}`;
  let file;
  let created = false;
  try {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    file = await open(temporary, "wx", 0o600);
    created = true;
    await file.writeFile(text, "utf8");
    await file.close();
    file = undefined;
    await rename(temporary, path);
    created = false;
  } catch (error) {
    throw error instanceof PreferencesError ? error : new PreferencesError("Cannot save manager preferences");
  } finally {
    if (file) await file.close().catch(() => {});
    if (created) await unlink(temporary).catch(() => {});
  }
}
