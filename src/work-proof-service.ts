import { loadOvcliConnection } from "./ovcli-config.js";
import type { OpenVikingConnection } from "./openviking-client.js";
import {
  emptyWorkProofLedger,
  parseWorkProofLedger,
  type WorkProofLedger,
  type WorkProofStore,
} from "./work-proof-store.js";
import { readPreferences } from "./preferences-file.js";
import {
  fetchWorkProofArchiveTitles,
  fetchWorkProofSnapshot,
  WorkProofServerError,
  type WorkProofServerSnapshot,
} from "./work-proof-server.js";
import {
  buildWorkProofReport,
  type WorkProofReport,
  type WorkProofServerReport,
} from "./work-proof-report.js";
import { workProofSourceIdOfConnection } from "./work-proof-source.js";
import { resolveWorkProofSessionTitles, type WorkProofTitleServices } from "./work-proof-titles.js";

export const WORK_PROOF_PAGE_SIZE = 10;
const DEFAULT_TIMEOUT_MS = 15_000;

export interface WorkProofServiceOptions {
  ovcliPath: string;
  workProofPath: string;
  timeoutMs?: number;
  now?: () => Date;
  store?: Pick<WorkProofStore, "snapshot" | "ledgerState">;
  recallAvailable?: boolean | (() => boolean);
  titleServices?: () => WorkProofTitleServices;
  /** Actual official-flow connection (env/ov.conf/host input included). Falls
   * back to ovcli.conf only when no live or resolvable official config exists. */
  connection?: () => OpenVikingConnection | undefined | Promise<OpenVikingConnection | undefined>;
}

export interface WorkProofServiceRequest {
  limit: number;
  page: number;
  signal?: AbortSignal;
}

export type WorkProofView = WorkProofReport & {
  page: number;
  pageSize: number;
  totalPages: number;
};

/** Build one read-only report page. Titles and archive lookups are only for
 * that page; the request-wide signal bounds every outbound and host lookup. */
export async function buildWorkProofView(
  options: WorkProofServiceOptions,
  request: WorkProofServiceRequest,
): Promise<WorkProofView> {
  const now = options.now ?? (() => new Date());
  const generatedAt = now().toISOString();
  const timeoutMs = Math.max(100, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const deadline = Date.now() + timeoutMs;
  const signal = request.signal === undefined
    ? AbortSignal.timeout(timeoutMs)
    : AbortSignal.any([request.signal, AbortSignal.timeout(timeoutMs)]);

  let ledger: WorkProofLedger;
  let ledgerState: WorkProofReport["ledger"]["state"] = "ok";
  try {
    if (options.store) {
      ledger = options.store.snapshot();
      ledgerState = options.store.ledgerState;
    } else {
      ledger = parseWorkProofLedger(await readPreferences(options.workProofPath), generatedAt);
    }
  } catch {
    ledger = emptyWorkProofLedger(generatedAt);
    ledgerState = "unreadable";
  }

  let snapshot: WorkProofServerSnapshot | undefined;
  let connection: OpenVikingConnection | undefined;
  let sourceId: string | undefined;
  let server: WorkProofServerReport = { state: "not-configured" };
  try {
    let provided: OpenVikingConnection | undefined;
    if (options.connection) {
      try { provided = await options.connection(); } catch { provided = undefined; }
    }
    const current = provided === undefined
      ? await loadOvcliConnection(options.ovcliPath)
      : { kind: "ready" as const, connection: provided };
    if (current.kind === "ready") {
      // The source is known before any network call. A transient server error
      // must not widen the report to unrelated local sources.
      connection = current.connection;
      sourceId = workProofSourceIdOfConnection(connection);
      const snapshotBudget = Math.max(100, timeoutMs - Math.min(2_500, Math.max(100, Math.floor(timeoutMs / 4))));
      try {
        snapshot = await fetchWorkProofSnapshot(current.connection, {
          limit: request.limit,
          totalTimeoutMs: Math.min(snapshotBudget, Math.max(1, deadline - Date.now())),
          signal,
          extraSessionIds: ledger.sessions
            .filter((session) => session.sourceId === sourceId && session.sessionId.startsWith("dsh-"))
            .map((session) => session.sessionId),
        });
        server = {
          state: "ok",
          truncated: snapshot.truncated,
          limit: request.limit,
          totalSessions: snapshot.totalSessions,
          failed: snapshot.failed,
          ignoredSessions: snapshot.ignoredSessions,
          fetchedAt: snapshot.fetchedAt,
        };
      } catch (error) {
        server = {
          state: "error",
          error: error instanceof WorkProofServerError ? error.message : "unreachable",
        };
      }
    }
  } catch {
    server = { state: "error", error: "config-unreadable" };
  }

  const preliminary = buildWorkProofReport({
    generatedAt,
    ledger,
    ledgerState,
    sourceId,
    snapshot,
    server,
  });
  const pageSize = WORK_PROOF_PAGE_SIZE;
  const totalPages = Math.max(1, Math.ceil(preliminary.sessions.length / pageSize));
  const page = Math.min(Math.max(1, request.page), totalPages);
  const pageRows = preliminary.sessions.slice((page - 1) * pageSize, page * pageSize);

  let titles = new Map<string, string>();
  if (options.titleServices && pageRows.length > 0 && !signal.aborted && Date.now() < deadline) {
    try {
      titles = await resolveWorkProofSessionTitles(pageRows.map((row) => row.sessionId), options.titleServices(), {
        signal,
        timeoutMs: Math.max(1, Math.min(2_000, deadline - Date.now())),
      });
    } catch {
      // Presentation only; counts remain available.
    }
  }

  const missing = pageRows.filter((row) => !titles.has(row.sessionId)).map((row) => row.sessionId);
  if (connection && options.titleServices && missing.length > 0 && !signal.aborted) {
    const remaining = deadline - Date.now();
    if (remaining > 0) {
      try {
        const archived = await fetchWorkProofArchiveTitles(connection, missing, {
          signal,
          totalTimeoutMs: remaining,
        });
        for (const [sessionId, title] of archived) titles.set(sessionId, title);
      } catch {
        // Archive names are a fallback; counts and local titles still render.
      }
    }
  }

  let recallAvailable = true;
  try {
    const configured = options.recallAvailable;
    recallAvailable = typeof configured === "function" ? configured() === true : configured !== false;
  } catch {
    recallAvailable = false;
  }
  const report = buildWorkProofReport({
    generatedAt,
    ledger,
    ledgerState,
    recallState: recallAvailable ? "ok" : "unavailable",
    sourceId,
    snapshot,
    sessionTitles: titles,
    server,
  });
  return {
    ...report,
    sessions: report.sessions.slice((page - 1) * pageSize, page * pageSize),
    page,
    pageSize,
    totalPages,
  };
}
