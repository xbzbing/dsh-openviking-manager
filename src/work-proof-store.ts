import { homedir } from "node:os";
import { join } from "node:path";
import { readPreferencesSync, writePreferences } from "./preferences-file.js";

/** The local ledger holds counts and opaque source ids only. Bump the version
 * when its shape changes; an unknown version is treated as unreadable. */
export const WORK_PROOF_VERSION = 2 as const;
/** v1 rows had no source. They are retained but never attributed to a source. */
export const LEGACY_WORK_PROOF_SOURCE = "legacy-v1";
/** Bound the ledger so an installation with thousands of old sessions cannot
 * grow the file without limit. Least recently active sessions go first. */
export const MAX_WORK_PROOF_SESSIONS = 300;
const DEFAULT_FLUSH_DELAY_MS = 200;

export type RecallOutcome = "hit" | "miss" | "error";

/** One observed flow fact. The ledger never sees prompt, message or recall
 * text: those stay wherever the official plugin already keeps them. */
export interface WorkProofObservation {
  sessionId: string;
  sourceId: string;
  recall: RecallOutcome;
}

export interface WorkProofSession {
  sessionId: string;
  sourceId: string;
  firstSeenAt: string;
  lastActivityAt: string;
  recallHits: number;
  recallMisses: number;
  recallErrors: number;
}

export interface WorkProofLedger {
  version: typeof WORK_PROOF_VERSION;
  since: string;
  /** Older sessions were dropped to respect MAX_WORK_PROOF_SESSIONS. */
  truncated: boolean;
  sessions: WorkProofSession[];
}

export function resolveWorkProofPath(env: { [key: string]: string | undefined } = process.env): string {
  const home = env.DSH_HOME?.trim() || join(homedir(), ".dsh");
  return join(home, "plugin-data", "dsh-openviking-manager", "work-proof.json");
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isStamp(value: unknown): value is string {
  return typeof value === "string" && value !== "" && !Number.isNaN(Date.parse(value));
}

export function emptyWorkProofLedger(now: string): WorkProofLedger {
  return { version: WORK_PROOF_VERSION, since: now, truncated: false, sessions: [] };
}

/** Parse a stored ledger strictly enough that a shaped hole cannot turn into
 * `NaN` counters. An empty object is how the preference reader spells "no
 * file yet"; anything else malformed throws so callers can decide to reset. */
export function parseWorkProofLedger(value: unknown, now: string): WorkProofLedger {
  if (!isObject(value) || Object.keys(value).length === 0) return emptyWorkProofLedger(now);
  if ((value.version !== WORK_PROOF_VERSION && value.version !== 1) || !isStamp(value.since) || !Array.isArray(value.sessions)) {
    throw new Error("work-proof ledger has an unsupported shape");
  }
  const legacy = value.version === 1;
  if (!legacy && typeof value.truncated !== "boolean") throw new Error("work-proof ledger has an invalid retention marker");
  const sessions: WorkProofSession[] = [];
  const seen = new Set<string>();
  for (const raw of value.sessions) {
    if (!isObject(raw) || typeof raw.sessionId !== "string" || raw.sessionId === "" || raw.sessionId.length > 512
      || (!legacy && (typeof raw.sourceId !== "string" || raw.sourceId === "" || raw.sourceId.length > 128))
      || !isStamp(raw.firstSeenAt) || !isStamp(raw.lastActivityAt)
      || !isCount(raw.recallHits) || !isCount(raw.recallMisses) || !isCount(raw.recallErrors)) {
      throw new Error("work-proof ledger has an invalid session entry");
    }
    const sourceId = legacy ? LEGACY_WORK_PROOF_SOURCE : raw.sourceId as string;
    const key = `${sourceId}\0${raw.sessionId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    sessions.push({
      sessionId: raw.sessionId,
      sourceId,
      firstSeenAt: raw.firstSeenAt,
      lastActivityAt: raw.lastActivityAt,
      recallHits: raw.recallHits,
      recallMisses: raw.recallMisses,
      recallErrors: raw.recallErrors,
    });
  }
  sessions.sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt));
  const truncated = legacy ? false : value.truncated === true;
  return {
    version: WORK_PROOF_VERSION,
    since: value.since,
    truncated: truncated || sessions.length > MAX_WORK_PROOF_SESSIONS,
    sessions: sessions.slice(0, MAX_WORK_PROOF_SESSIONS),
  };
}

export interface WorkProofStoreOptions {
  now?: () => Date;
  /** Delay before a burst of observations is written; 0 writes on the next
   * tick. Tests may drive `flush()` directly instead. */
  flushDelayMs?: number;
  onError?: (error: unknown) => void;
}

/** In-memory counters persisted to a manager-owned file. `record()` is
 * synchronous so the official flow observer never waits on disk; writes are
 * debounced and atomic, and a disposal flushes what is still pending. Like
 * the manager's preferences it assumes one writer per DSH_HOME: two DSH
 * processes sharing one home would keep only the last writer's counters. */
export class WorkProofStore {
  private readonly sessions = new Map<string, WorkProofSession>();
  private readonly since: string;
  private truncated = false;
  private readonly now: () => Date;
  private readonly flushDelayMs: number;
  private readonly onError: ((error: unknown) => void) | undefined;
  private revision = 0;
  private writtenRevision = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private writing: Promise<void> | undefined;
  private disposed = false;
  private ledgerStateValue: "ok" | "unreadable" = "ok";

  constructor(private readonly path: string, options: WorkProofStoreOptions = {}) {
    this.now = options.now ?? (() => new Date());
    this.flushDelayMs = options.flushDelayMs ?? DEFAULT_FLUSH_DELAY_MS;
    this.onError = options.onError;
    const now = this.now().toISOString();
    try {
      const ledger = parseWorkProofLedger(readPreferencesSync(path), now);
      this.since = ledger.since;
      this.truncated = ledger.truncated;
      for (const session of ledger.sessions) this.sessions.set(this.keyOf(session), session);
    } catch {
      // These are counters, not configuration that carries a safety decision.
      // A damaged ledger is rebuilt from this point instead of blocking mount.
      this.since = now;
      this.ledgerStateValue = "unreadable";
    }
  }

  /** `unreadable` when an existing file failed to parse at mount. It returns
   * to `ok` once a fresh ledger has been written successfully. */
  get ledgerState(): "ok" | "unreadable" {
    return this.ledgerStateValue;
  }

  record(observation: WorkProofObservation): void {
    if (this.disposed) return;
    const { sessionId, sourceId, recall } = observation;
    if (typeof sessionId !== "string" || sessionId === "" || sessionId.length > 512) return;
    if (typeof sourceId !== "string" || sourceId === "" || sourceId.length > 128) return;
    if (recall !== "hit" && recall !== "miss" && recall !== "error") return;
    const at = this.now().toISOString();
    const key = `${sourceId}\0${sessionId}`;
    let session = this.sessions.get(key);
    if (!session) {
      session = { sessionId, sourceId, firstSeenAt: at, lastActivityAt: at, recallHits: 0, recallMisses: 0, recallErrors: 0 };
      this.sessions.set(key, session);
      if (this.sessions.size > MAX_WORK_PROOF_SESSIONS) this.evictOldest();
    }
    if (recall === "hit") session.recallHits += 1;
    else if (recall === "miss") session.recallMisses += 1;
    else session.recallErrors += 1;
    session.lastActivityAt = at;
    this.revision += 1;
    this.schedule();
  }

  snapshot(): WorkProofLedger {
    return {
      version: WORK_PROOF_VERSION,
      since: this.since,
      truncated: this.truncated,
      sessions: [...this.sessions.values()]
        .map((session) => ({ ...session }))
        .sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt)),
    };
  }

  /** Wait for every counter recorded so far to reach disk. A failed write is
   * reported to the caller and leaves the revision dirty for a retry. */
  flush(): Promise<void> {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    const revision = this.revision;
    if (this.writing !== undefined) return this.writing;
    if (revision <= this.writtenRevision) return Promise.resolve();
    // A single drain loop coalesces bursts and slow I/O: each iteration writes
    // the newest snapshot once, never one queued snapshot per observation.
    const drain = async (): Promise<void> => {
      while (this.revision > this.writtenRevision) {
        const target = this.revision;
        const ledger = this.snapshot();
        await writePreferences(this.path, ledger as unknown as Record<string, unknown>);
        this.writtenRevision = Math.max(this.writtenRevision, target);
        this.ledgerStateValue = "ok";
      }
    };
    const next = drain();
    this.writing = next;
    void next.finally(() => {
      if (this.writing === next) this.writing = undefined;
    }).catch(() => undefined);
    return next;
  }

  async dispose(): Promise<void> {
    if (this.disposed) {
      await this.writing;
      return;
    }
    this.disposed = true;
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    try {
      await this.flush();
    } catch (error) {
      this.onError?.(error);
    }
  }

  private evictOldest(): void {
    let oldest: WorkProofSession | undefined;
    for (const session of this.sessions.values()) {
      if (!oldest || session.lastActivityAt < oldest.lastActivityAt) oldest = session;
    }
    if (oldest) {
      this.sessions.delete(this.keyOf(oldest));
      this.truncated = true;
    }
  }

  private keyOf(session: Pick<WorkProofSession, "sourceId" | "sessionId">): string {
    return `${session.sourceId}\0${session.sessionId}`;
  }

  private schedule(): void {
    if (this.timer !== undefined) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.flush().catch((error) => this.onError?.(error));
    }, this.flushDelayMs);
    this.timer.unref?.();
  }
}
