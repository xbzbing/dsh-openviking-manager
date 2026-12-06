import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { mkdir, open, rename, unlink } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { withConfigMutation } from "./config-mutation.js";
import type { MemoryMode } from "./session-admission.js";

export type SessionMemoryMode = MemoryMode;

const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_MODE_ENTRIES = 2048;

class PreferencesError extends Error {}

function validId(id: unknown): id is string {
  return typeof id === "string" && id.length > 0 && id.length <= 512 && id.trim() === id;
}

function validMode(mode: unknown): mode is SessionMemoryMode {
  return mode === "full" || mode === "read-only" || mode === "off";
}

function checkSize(size: number): void {
  if (size > MAX_FILE_BYTES) throw new PreferencesError("Manager preferences exceed the 2 MiB size limit");
}

function checkFile(file: { isFile(): boolean; size: number }): void {
  if (!file.isFile()) throw new PreferencesError("Manager preferences must be a regular file");
  checkSize(file.size);
}

function object(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new PreferencesError("Manager preferences and sessionModes must be JSON objects");
  }
  return value as Record<string, unknown>;
}

function parseObject(text: string | null): Record<string, unknown> {
  if (text === null) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // Native JSON errors may echo credentials or other unknown stored fields.
    throw new PreferencesError("Manager preferences contain invalid JSON");
  }
  return object(parsed);
}

function modesFrom(root: Record<string, unknown>): Record<string, unknown> {
  const modes = Object.hasOwn(root, "sessionModes") ? object(root.sessionModes) : {};
  if (Object.keys(modes).length > MAX_MODE_ENTRIES) {
    throw new PreferencesError("Manager preferences exceed the 2048 session mode entry limit");
  }
  return modes;
}

function readError(error: unknown): Error {
  return error instanceof PreferencesError ? error : new PreferencesError("Cannot read manager preferences");
}

function readTextSync(path: string): string | null {
  let fd: number;
  try {
    // Nonblocking prevents a substituted pipe from stalling before fstat.
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw readError(error);
  }
  try {
    checkFile(fstatSync(fd));
    const bytes = Buffer.allocUnsafe(MAX_FILE_BYTES + 1);
    let length = 0;
    while (length < bytes.length) {
      const count = readSync(fd, bytes, length, bytes.length - length, null);
      if (count === 0) break;
      length += count;
    }
    checkSize(length);
    return bytes.toString("utf8", 0, length);
  } catch (error) {
    throw readError(error);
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
    throw readError(error);
  }
  try {
    checkFile(await file.stat());
    const bytes = Buffer.allocUnsafe(MAX_FILE_BYTES + 1);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await file.read(bytes, length, bytes.length - length, null);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    checkSize(length);
    return bytes.toString("utf8", 0, length);
  } catch (error) {
    throw readError(error);
  } finally {
    await file.close();
  }
}

/** Pure startup read. Missing files have no explicit choices; damaged storage
 * throws so the caller can report unavailable preferences and apply its safe
 * runtime policy, rather than silently treating a lost off choice as full. */
export function loadSessionModesSync(path: string): Record<string, SessionMemoryMode> {
  const modes = modesFrom(parseObject(readTextSync(path)));
  return Object.fromEntries(Object.entries(modes).filter(
    (entry): entry is [string, SessionMemoryMode] => validId(entry[0]) && validMode(entry[1]),
  ));
}

async function replaceObject(path: string, root: Record<string, unknown>): Promise<void> {
  const text = `${JSON.stringify(root, null, 2)}\n`;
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
  } catch {
    throw new PreferencesError("Cannot save manager preferences");
  } finally {
    if (file) await file.close().catch(() => {});
    if (created) await unlink(temporary).catch(() => {});
  }
}

/** Persist only a user's explicit override in the manager-owned file. Full
 * removes that override; runtime subagent rules still independently apply.
 * Serializes cooperating writers, not a cross-process compare-and-swap. */
export async function saveSessionMode(path: string, id: string, mode: SessionMemoryMode): Promise<void> {
  if (!validId(id)) throw new PreferencesError("Session id must be a nonempty trimmed string of at most 512 characters");
  if (!validMode(mode)) throw new PreferencesError("Session mode must be full, read-only, or off");
  const target = resolve(path);
  await withConfigMutation(target, async () => {
    const root = parseObject(await readText(target));
    const stored = modesFrom(root);
    if (mode === "full" ? !Object.hasOwn(stored, id) : Object.hasOwn(stored, id) && stored[id] === mode) return;
    // FromEntries defines own data properties, including __proto__, instead
    // of invoking prototype setters. Unknown root/mode fields survive intact.
    const modes = Object.fromEntries(mode === "full"
      ? Object.entries(stored).filter(([key]) => key !== id)
      : [...Object.entries(stored), [id, mode]]);
    const next = Object.fromEntries(Object.entries(root));
    next.sessionModes = modes;
    modesFrom(next);
    await replaceObject(target, next);
  });
}
