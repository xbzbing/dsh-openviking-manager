import { closeSync, constants, lstatSync, mkdirSync, openSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  ACTIVITY_METRICS, ACTIVITY_REASONS, ACTIVITY_STAGES,
  type ActivityCapabilities, type ActivityCounts, type ActivityDay, type ActivityEvent,
  type ActivityGroup, type ActivityInput, type ActivitySnapshot,
} from "./activity-types.js";
import { readPreferencesSync, writePreferences } from "./preferences-file.js";

const DAYS = 7, ROWS = 200, EVENTS = 100;
const GROUPS: ActivityGroup[] = ["capture", "recall", "commit", "skip"];
const NONE: ActivityCapabilities = { capture: false, recall: false, commit: false, skip: false };
const ADMIN = new Set(["modeChanged", "modeFailed", "configSaved", "configFailed", "reloadOk", "reloadFailed"]);
const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const isCount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const isStamp = (value: unknown): value is string => typeof value === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) && Number.isFinite(Date.parse(value));
const isId = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 512 && Buffer.byteLength(JSON.stringify(value)) <= 514 && !/[\x00-\x1f\x7f]/.test(value);
const has = <T extends string>(items: readonly T[], value: unknown): value is T => items.some(item => item === value);
const own = (row: Record<string, unknown>, keys: readonly string[]) => Object.keys(row).every(key => keys.includes(key));

export function activityDayKey(now: Date): string {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

function dayOffset(now: Date, offset: number): Date {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset, 12);
}

function emptyDay(day: string): ActivityDay {
  return { day, counts: {}, sessions: [], incomplete: [], truncated: false };
}

function counts(value: unknown): boolean {
  return isObject(value) && Object.entries(value).every(([metric, count]) => has(ACTIVITY_METRICS, metric) && isCount(count));
}

function validDay(value: unknown): value is ActivityDay {
  if (!isObject(value) || !own(value, ["day", "counts", "sessions", "incomplete", "truncated", "managementIncomplete"]) ||
    (value.managementIncomplete !== undefined && typeof value.managementIncomplete !== "boolean") ||
    typeof value.day !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value.day) || !counts(value.counts) ||
    typeof value.truncated !== "boolean" || !Array.isArray(value.incomplete) || value.incomplete.length > GROUPS.length ||
    !value.incomplete.every(group => has(GROUPS, group)) || !Array.isArray(value.sessions) || value.sessions.length > ROWS) return false;
  const ids = new Set<string>();
  return value.sessions.every(row => {
    if (!isObject(row) || !own(row, ["sessionId", "lastAt", "counts"]) || !isId(row.sessionId) || !isStamp(row.lastAt) || !counts(row.counts) || ids.has(row.sessionId)) return false;
    ids.add(row.sessionId); return true;
  });
}

function validEvent(value: unknown): value is ActivityEvent {
  return isObject(value) && own(value, ["at", "metric", "count", "sessionId", "stage", "reason"]) && isStamp(value.at)
    && has(ACTIVITY_METRICS, value.metric) && isCount(value.count)
    && (value.sessionId === undefined || isId(value.sessionId))
    && (value.stage === undefined || has(ACTIVITY_STAGES, value.stage))
    && (value.reason === undefined || has(ACTIVITY_REASONS, value.reason));
}

function regular(path: string): boolean {
  try {
    if (!lstatSync(path).isFile()) throw Error();
    return true;
  } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
}

function add(target: ActivityCounts, input: ActivityInput): void {
  target[input.metric] = Math.min(Number.MAX_SAFE_INTEGER, (target[input.metric] ?? 0) + input.count);
}

/** A crash between these two steps leaves the previous marker (or only a
 * recognizable temporary file), never a partially written canonical marker. */
function writeRunningMarker(marker: string, startedAt: string, uncertainFrom?: string): void {
  const temporary = `${marker}.tmp`;
  const value = uncertainFrom === undefined ? { startedAt } : { startedAt, uncertainFrom };
  try {
    writeFileSync(temporary, JSON.stringify(value), { mode: 0o600, flag: "w", flush: true });
    renameSync(temporary, marker);
  } catch (error) {
    try { unlinkSync(temporary); } catch { /* best-effort cleanup */ }
    throw error;
  }
}

export interface ActivityStoreOptions {
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
  flushDelayMs?: number;
}

export class ActivityStore {
  private readonly now: () => Date;
  private readonly delay: number;
  private readonly slot: ActivitySnapshot["slot"];
  private health: ActivitySnapshot["health"] = "ok";
  private since: string;
  private days: ActivityDay[] = [];
  private recent: ActivityEvent[] = [];
  private capabilities = { ...NONE };
  private coverageFrom?: string;
  private prunedDay?: string;
  private path?: string;
  private marker?: string;
  private readonly processStartedAt: string;
  private uncertainFrom?: string;
  private lock?: DatabaseSync;
  private dirty = false;
  private timer?: NodeJS.Timeout;
  private pending?: Promise<void>;
  private stopped = false;
  private closing?: Promise<void>;

  constructor(options: ActivityStoreOptions = {}) {
    this.now = options.now ?? (() => new Date());
    this.delay = options.flushDelayMs ?? 200;
    const now = this.now(); this.since = now.toISOString();
    this.processStartedAt = this.since;
    const env = options.env ?? process.env;
    const name = env.OVM_STATS_SLOT;
    this.slot = name ? "stable" : "runtime";
    if (!name) return;
    try {
      if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(name)) throw Error();
      let dir = env.DSH_HOME?.trim() || join(homedir(), ".dsh");
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      for (const part of ["plugin-data", "dsh-openviking-manager", "activity-v1", Buffer.from(name).toString("hex")]) {
        dir = join(dir, part); mkdirSync(dir, { recursive: true, mode: 0o700 });
        if (!lstatSync(dir).isDirectory()) throw Error();
      }
      const lease = join(dir, "writer.sqlite");
      if (!regular(lease)) {
        try { closeSync(openSync(lease, constants.O_CREAT | constants.O_EXCL | constants.O_RDWR, 0o600)); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST" || !regular(lease)) throw error; }
      }
      const sqlite = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
      this.lock = new sqlite.DatabaseSync(lease);
      try { this.lock.exec("BEGIN EXCLUSIVE"); }
      catch (error) { if ((error as { errcode?: number }).errcode === 5) this.health = "conflict"; throw error; }
      this.path = join(dir, "ledger.json");
      let lastAt: string | undefined;
      if (regular(this.path)) {
        const data = readPreferencesSync(this.path);
        if (data.version !== 1 || !isStamp(data.since) || !isStamp(data.lastAt) || !Array.isArray(data.days) || data.days.length > DAYS || !data.days.every(validDay)
          || new Set(data.days.map(day => day.day)).size !== data.days.length || !Array.isArray(data.recent) || data.recent.length > EVENTS || !data.recent.every(validEvent)) throw Error();
        this.since = data.since; this.days = data.days; this.recent = data.recent;
        lastAt = data.lastAt;
      }
      const marker = join(dir, "running.json");
      let markerStartedAt: string | undefined;
      let inheritedUncertainty: string | undefined;
      let unclean = regular(marker);
      if (unclean) {
        try {
          const saved = readPreferencesSync(marker);
          if (isStamp(saved.startedAt)
            && (saved.uncertainFrom === undefined || isStamp(saved.uncertainFrom))) {
            markerStartedAt = saved.startedAt;
            inheritedUncertainty = saved.uncertainFrom as string | undefined;
          }
        } catch {
          // An interrupted marker write is itself evidence of an unclean exit.
        }
      }
      if (regular(`${marker}.tmp`)) unclean = true;
      let uncertainFrom: string | undefined;
      if (unclean) {
        // Without a trustworthy start time or durable snapshot, bound the
        // uncertain interval by everything this slot can still report.
        const inferred = markerStartedAt === undefined
          ? lastAt ?? dayOffset(now, 1 - DAYS).toISOString()
          : lastAt && lastAt > markerStartedAt ? lastAt : markerStartedAt;
        uncertainFrom = inheritedUncertainty === undefined || inferred < inheritedUncertainty
          ? inferred : inheritedUncertainty;
        let fromDay = activityDayKey(new Date(uncertainFrom));
        const today = activityDayKey(now);
        if (fromDay > today) {
          fromDay = today;
          uncertainFrom = this.processStartedAt;
        }
        if (!lastAt) {
          // A valid marker may carry an earlier unresolved gap through
          // uncertainFrom; an unreadable marker has no trustworthy start.
          this.since = markerStartedAt === undefined ? this.processStartedAt : uncertainFrom;
          lastAt = uncertainFrom;
        }
        for (let offset = 1 - DAYS; offset <= 0; offset++) {
          const day = activityDayKey(dayOffset(now, offset));
          if (day >= fromDay) this.bucket(day).managementIncomplete = true;
        }
        this.changed();
      }
      // Persist the unresolved gap alongside the new start time. A second
      // crash before the first ledger flush must not lose that earlier gap.
      writeRunningMarker(marker, this.processStartedAt, uncertainFrom);
      this.marker = marker;
      this.uncertainFrom = uncertainFrom;
      if (lastAt) { this.coverageFrom = activityDayKey(new Date(lastAt)); this.advance(now); }
    } catch {
      if (this.health !== "conflict") this.health = "unreadable";
      clearTimeout(this.timer);
      this.path = undefined; this.release();
    }
  }

  private release(): void {
    try { this.lock?.close(); } catch { /* no recovery action in the host */ }
    this.lock = undefined;
  }

  private active(): boolean {
    return !this.stopped && (this.health === "ok" || this.health === "writeError");
  }

  private bucket(key: string): ActivityDay {
    const existing = this.days.find(day => day.day === key);
    if (existing) return existing;
    const day = emptyDay(key); this.days.push(day); return day;
  }

  private advance(now: Date): void {
    const key = activityDayKey(now);
    if (this.prunedDay !== key) {
      this.prunedDay = key;
      const first = activityDayKey(dayOffset(now, 1 - DAYS));
      const size = this.days.length + this.recent.length;
      this.days = this.days.filter(day => day.day >= first && day.day <= key);
      this.recent = this.recent.filter(event => { const day = activityDayKey(new Date(event.at)); return day >= first && day <= key; });
      if (this.days.length + this.recent.length !== size) this.changed();
    }
    if (!this.coverageFrom) return;
    const missing = GROUPS.filter(group => !this.capabilities[group]);
    if (missing.length) {
      const earliest = this.coverageFrom > key ? key : this.coverageFrom;
      for (let offset = earliest === key ? 0 : 1 - DAYS; offset <= 0; offset++) {
        const day = activityDayKey(dayOffset(now, offset));
        if (day < earliest) continue;
        const bucket = this.bucket(day);
        for (const group of missing) if (!bucket.incomplete.includes(group)) { bucket.incomplete.push(group); this.changed(); }
      }
    }
    this.coverageFrom = key;
  }

  setCoverage(caps: ActivityCapabilities): void {
    if (!this.active()) return;
    const now = this.now();
    const changed = GROUPS.some(group => caps[group] !== this.capabilities[group]);
    if (!changed && this.coverageFrom === activityDayKey(now)) return;
    this.advance(now);
    const first = !this.coverageFrom;
    this.coverageFrom = activityDayKey(now);
    this.capabilities = { ...caps };
    this.advance(now);
    if (changed || first) this.changed();
  }

  record(input: ActivityInput): void {
    if (!this.active() || !input || !has(ACTIVITY_METRICS, input.metric) || !isCount(input.count) || (input.sessionId !== undefined && !isId(input.sessionId))) return;
    const now = this.now(); this.advance(now);
    const day = this.bucket(activityDayKey(now));
    const at = now.toISOString(); add(day.counts, input);
    if (input.sessionId && !ADMIN.has(input.metric)) {
      let row = day.sessions.find(item => item.sessionId === input.sessionId);
      if (!row && day.sessions.length < ROWS) { row = { sessionId: input.sessionId, lastAt: at, counts: {} }; day.sessions.push(row); }
      if (row) { add(row.counts, input); row.lastAt = at; } else day.truncated = true;
    }
    this.recent.unshift({ at, metric: input.metric, count: input.count,
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      ...(has(ACTIVITY_STAGES, input.stage) ? { stage: input.stage } : {}),
      ...(has(ACTIVITY_REASONS, input.reason) ? { reason: input.reason } : {}),
    });
    if (this.recent.length > EVENTS) this.recent.pop();
    this.changed();
  }

  snapshot(): ActivitySnapshot {
    if (this.active()) this.advance(this.now());
    return structuredClone({ since: this.since, slot: this.slot, health: this.health, capabilities: this.capabilities, days: this.days, recent: this.recent });
  }

  private changed(): void {
    if (!this.path) return;
    this.dirty = true;
    if (!this.timer && !this.pending && !this.stopped) {
      this.timer = setTimeout(() => { this.timer = undefined; void this.flush(); }, this.delay);
      this.timer.unref();
    }
  }

  flush(): Promise<void> {
    clearTimeout(this.timer); this.timer = undefined;
    if (this.pending) return this.pending;
    const path = this.path;
    if (!path || !this.dirty) return Promise.resolve();
    this.pending = (async () => {
      while (this.dirty) {
        this.dirty = false;
        try {
          await writePreferences(path, { version: 1, since: this.since, lastAt: this.now().toISOString(), days: this.days, recent: this.recent });
          if (this.uncertainFrom !== undefined && this.marker !== undefined) {
            // The ledger now contains every management gap; only then may the
            // marker stop carrying the earlier unresolved watermark.
            writeRunningMarker(this.marker, this.processStartedAt);
            this.uncertainFrom = undefined;
          }
          this.health = "ok";
        } catch { this.health = "writeError"; this.dirty = true; break; }
      }
    })().finally(() => { this.pending = undefined; });
    return this.pending;
  }

  dispose(): Promise<void> {
    if (!this.closing) {
      this.stopped = true;
      if (this.path) { this.advance(this.now()); this.dirty = true; }
      this.closing = this.flush().finally(() => {
        try { if (this.marker && this.health === "ok" && !this.dirty) unlinkSync(this.marker); }
        catch { this.health = "writeError"; }
        finally { this.release(); this.path = undefined; }
      });
    }
    return this.closing;
  }
}
