import { openVikingHeaders, type FetchLike, type OpenVikingConnection } from "./openviking-client.js";

export const DEFAULT_WORK_PROOF_LIMIT = 100;
export const MAX_WORK_PROOF_LIMIT = 500;
/** Ledger-known sessions are also fetched when they already fell out of the
 * recent server list; this bounds that extra work. */
const LEDGER_SESSION_ALLOWANCE = 100;
const DEFAULT_REQUEST_TIMEOUT_MS = 6_000;
const DEFAULT_TOTAL_TIMEOUT_MS = 12_000;
const DETAIL_CONCURRENCY = 12;
const ARCHIVE_TITLE_CONCURRENCY = 6;
const ARCHIVE_TITLE_REQUEST_TIMEOUT_MS = 4_000;
const ARCHIVE_TITLE_TOTAL_TIMEOUT_MS = 5_000;
const ARCHIVE_TITLE_TOKEN_BUDGET = 16_000;

/** A short, safe reason for an unavailable server snapshot. Never carries a
 * response body, URL credentials or the API key. */
export class WorkProofServerError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
    this.name = "WorkProofServerError";
  }
}

export interface WorkProofSessionSnapshot {
  sessionId: string;
  /** Server `total_message_count`; null when the server omits it. */
  messages: number | null;
  /** Server `commit_count`; null when the server omits it. */
  commits: number | null;
  lastActivityAt: string | null;
}

export interface WorkProofServerSnapshot {
  fetchedAt: string;
  /** Sessions listed by the server before the report applied its limit. */
  totalSessions: number;
  /** The server list had more sessions than this report considered. */
  truncated: boolean;
  /** Candidate sessions whose detail could not be read. */
  failed: number;
  sessions: WorkProofSessionSnapshot[];
}

export interface WorkProofFetchOptions {
  limit?: number;
  fetchFn?: FetchLike;
  requestTimeoutMs?: number;
  totalTimeoutMs?: number;
  now?: () => Date;
  extraSessionIds?: readonly string[];
}

export interface WorkProofArchiveTitleOptions {
  fetchFn?: FetchLike;
  requestTimeoutMs?: number;
  totalTimeoutMs?: number;
}

/** `null` and empty mean the default. Anything outside 1..500 is invalid. */
export function parseWorkProofLimit(raw: string | null): number | undefined {
  if (raw === null || raw.trim() === "") return DEFAULT_WORK_PROOF_LIMIT;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_WORK_PROOF_LIMIT) return undefined;
  return value;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function countOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function stampOrNull(value: unknown): string | null {
  return typeof value === "string" && value !== "" && !Number.isNaN(Date.parse(value)) ? value : null;
}

function sessionSnapshotOf(value: unknown, sessionId: string): WorkProofSessionSnapshot | undefined {
  if (!isObject(value)) return undefined;
  return {
    sessionId,
    messages: countOrNull(value.total_message_count),
    commits: countOrNull(value.commit_count),
    lastActivityAt: stampOrNull(value.last_message_at) ?? stampOrNull(value.updated_at) ?? stampOrNull(value.created_at),
  };
}

/** Read the archive overview's generated heading without trusting any other
 * part of the Markdown. The server owns the text; this only bounds its shape. */
export function archiveSessionTitle(overview: unknown): string | null {
  if (typeof overview !== "string") return null;
  const lines = overview.split(/\r?\n/);
  const heading = lines.findIndex((line) => /^##\s+Session Title\s*:?\s*$/.test(line));
  if (heading < 0) return null;
  let next = heading + 1;
  while (next < lines.length && lines[next]!.trim() === "") next += 1;
  if (next >= lines.length) return null;
  if (lines[next]!.trimStart().startsWith("#")) return null;
  const title = lines[next]!.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  if (title === "") return null;
  const characters = Array.from(title);
  return characters.length > 240 ? `${characters.slice(0, 239).join("")}…` : title;
}

/** OpenViking keeps a generated title in the latest archive overview for
 * sessions whose DSH transcript is not available in this process (for
 * example another DSH instance or an older profile). Only sessions without a
 * local DSH title are sent here; failures are silent because the name is
 * presentation and the counts must still render. */
export async function fetchWorkProofArchiveTitles(
  connection: OpenVikingConnection,
  sessionIds: readonly string[],
  options: WorkProofArchiveTitleOptions = {},
): Promise<Map<string, string>> {
  const titles = new Map<string, string>();
  const ids = [...new Set(sessionIds)].filter((id) => typeof id === "string" && id !== "" && id.length <= 512);
  if (ids.length === 0) return titles;
  const fetchFn = options.fetchFn ?? fetch;
  const base = connection.url.replace(/\/+$/, "");
  const headers = { accept: "application/json", ...openVikingHeaders(connection) };
  const requestTimeoutMs = options.requestTimeoutMs ?? ARCHIVE_TITLE_REQUEST_TIMEOUT_MS;
  const deadline = Date.now() + (options.totalTimeoutMs ?? ARCHIVE_TITLE_TOTAL_TIMEOUT_MS);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < ids.length) {
      const sessionId = ids[next++]!;
      const remaining = deadline - Date.now();
      if (remaining <= 0) return;
      try {
        const response = await fetchFn(
          `${base}/api/v1/sessions/${encodeURIComponent(sessionId)}/context?token_budget=${ARCHIVE_TITLE_TOKEN_BUDGET}`,
          {
            headers,
            // As with the snapshot, the key only goes to the configured origin.
            redirect: "error",
            signal: AbortSignal.timeout(Math.max(1, Math.min(requestTimeoutMs, remaining))),
          },
        );
        if (!response.ok) continue;
        const body = await response.json() as unknown;
        if (!isObject(body) || body.status === "error" || !isObject(body.result)) continue;
        const title = archiveSessionTitle(body.result.latest_archive_overview);
        if (title !== null) titles.set(sessionId, title);
      } catch {
        // Missing archives, a slow context read and malformed JSON all leave
        // just this session untitled.
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(ARCHIVE_TITLE_CONCURRENCY, ids.length) }, worker));
  return titles;
}

/** Read the per-session facts the server owns: captured message count and
 * commit count. Recall is not exposed per session by the server, so it comes
 * from the local observer ledger instead. The request budget is shared by the
 * list and every detail call; a slow server degrades to a partial snapshot. */
export async function fetchWorkProofSnapshot(
  connection: OpenVikingConnection,
  options: WorkProofFetchOptions = {},
): Promise<WorkProofServerSnapshot> {
  const fetchFn = options.fetchFn ?? fetch;
  const now = options.now ?? (() => new Date());
  const limit = options.limit ?? DEFAULT_WORK_PROOF_LIMIT;
  const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const deadline = Date.now() + (options.totalTimeoutMs ?? DEFAULT_TOTAL_TIMEOUT_MS);
  const base = connection.url.replace(/\/+$/, "");
  const headers = { accept: "application/json", ...openVikingHeaders(connection) };

  const getJson = async (path: string): Promise<unknown> => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new WorkProofServerError("budget-exhausted");
    let response: Response;
    try {
      response = await fetchFn(`${base}${path}`, {
        headers,
        // The configured origin is the only one that may receive the key.
        redirect: "error",
        signal: AbortSignal.timeout(Math.max(1, Math.min(requestTimeoutMs, remaining))),
      });
    } catch {
      throw new WorkProofServerError("unreachable");
    }
    if (!response.ok) throw new WorkProofServerError(`http-${response.status}`, response.status);
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new WorkProofServerError("invalid-response");
    }
    if (!isObject(body) || body.status === "error") throw new WorkProofServerError("invalid-response");
    return body.result;
  };

  const list = await getJson("/api/v1/sessions");
  if (!Array.isArray(list)) throw new WorkProofServerError("invalid-response");
  const listed = list
    .map((entry) => {
      if (!isObject(entry) || typeof entry.session_id !== "string") return undefined;
      const id = entry.session_id;
      if (id === "" || id.length > 512) return undefined;
      return { id, modTime: typeof entry.mod_time === "string" ? entry.mod_time : "" };
    })
    .filter((entry): entry is { id: string; modTime: string } => entry !== undefined);
  // The server sorts by mod_time desc; sorting here keeps that guarantee local.
  listed.sort((a, b) => b.modTime.localeCompare(a.modTime));

  const candidateIds = listed.slice(0, limit).map((entry) => entry.id);
  const seen = new Set(candidateIds);
  for (const id of options.extraSessionIds ?? []) {
    if (candidateIds.length >= limit + LEDGER_SESSION_ALLOWANCE) break;
    if (typeof id !== "string" || id === "" || id.length > 512 || seen.has(id)) continue;
    candidateIds.push(id);
    seen.add(id);
  }

  const sessions: WorkProofSessionSnapshot[] = [];
  let failed = 0;
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < candidateIds.length) {
      const sessionId = candidateIds[next++]!;
      try {
        const result = await getJson(`/api/v1/sessions/${encodeURIComponent(sessionId)}`);
        const snapshot = sessionSnapshotOf(result, sessionId);
        if (snapshot) sessions.push(snapshot);
        else failed += 1;
      } catch (error) {
        // A ledger-known session may have been deleted or expired; a 404 is
        // absence, not a failed read of an existing session.
        if (!(error instanceof WorkProofServerError && error.status === 404)) failed += 1;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(DETAIL_CONCURRENCY, candidateIds.length) }, worker));

  return {
    fetchedAt: now().toISOString(),
    totalSessions: listed.length,
    truncated: listed.length > limit,
    failed,
    sessions,
  };
}
