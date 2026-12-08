import { resolve } from "node:path";
import { withConfigMutation } from "./config-mutation.js";
import {
  ownProperties,
  PreferencesError,
  preferencesObject,
  readPreferences,
  readPreferencesSync,
  writePreferences,
} from "./preferences-file.js";
import type { MemoryMode } from "./session-admission.js";

export type SessionMemoryMode = MemoryMode;

const MAX_MODE_ENTRIES = 2048;

function validId(id: unknown): id is string {
  return typeof id === "string" && id.length > 0 && id.length <= 512 && id.trim() === id;
}

function validMode(mode: unknown): mode is SessionMemoryMode {
  return mode === "full" || mode === "off";
}

/** The removed read-only level was the only readable non-writable mode, so a
 * stored choice migrates to full rather than silently closing a feature the
 * user asked to keep reading. Migration is idempotent and never touches other
 * entries or unknown fields. */
function migratedMode(value: unknown): SessionMemoryMode | undefined {
  if (value === "read-only") return "full";
  return validMode(value) ? value : undefined;
}

function modesFrom(root: Record<string, unknown>): Record<string, unknown> {
  const modes = Object.hasOwn(root, "sessionModes")
    ? preferencesObject(root.sessionModes, "sessionModes in manager preferences")
    : {};
  if (Object.keys(modes).length > MAX_MODE_ENTRIES) {
    throw new PreferencesError("Manager preferences exceed the 2048 session mode entry limit");
  }
  return modes;
}

/** Pure startup read. Missing files have no explicit choices; damaged storage
 * throws so the caller can report unavailable preferences and apply its safe
 * runtime policy, rather than silently treating a lost off choice as full. */
export function loadSessionModesSync(path: string): Record<string, SessionMemoryMode> {
  const modes = modesFrom(readPreferencesSync(path));
  const entries: Array<[string, SessionMemoryMode]> = [];
  for (const [id, raw] of Object.entries(modes)) {
    if (!validId(id)) continue;
    const mode = migratedMode(raw);
    if (mode !== undefined) entries.push([id, mode]);
  }
  return Object.fromEntries(entries);
}

/** Persist only a user's explicit override in the manager-owned file. Full
 * removes that override; runtime subagent rules still independently apply.
 * Serializes cooperating writers, not a cross-process compare-and-swap. */
export async function saveSessionMode(path: string, id: string, mode: SessionMemoryMode): Promise<void> {
  if (!validId(id)) throw new PreferencesError("Session id must be a nonempty trimmed string of at most 512 characters");
  if (!validMode(mode)) throw new PreferencesError("Session mode must be full or off");
  const target = resolve(path);
  await withConfigMutation(target, async () => {
    const root = await readPreferences(target);
    const stored = modesFrom(root);
    if (mode === "full" ? !Object.hasOwn(stored, id) : Object.hasOwn(stored, id) && migratedMode(stored[id]) === mode) return;
    // Own data properties, including __proto__, instead of prototype setters.
    // Unknown root/mode fields survive intact; a stored read-only choice is
    // rewritten as full so the next write retires the removed level.
    const entries = Object.entries(stored)
      .filter(([key]) => key !== id)
      .map(([key, value]) => [key, value === "read-only" ? "full" : value] as [string, unknown]);
    if (mode !== "full") entries.push([id, mode]);
    const next = ownProperties(Object.entries(root));
    next.sessionModes = ownProperties(entries);
    modesFrom(next);
    await writePreferences(target, next);
  });
}
