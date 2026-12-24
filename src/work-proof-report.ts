import type { WorkProofLedger } from "./work-proof-store.js";
import type { WorkProofServerSnapshot } from "./work-proof-server.js";

export type WorkProofServerState = "ok" | "not-configured" | "error";

export interface WorkProofServerReport {
  state: WorkProofServerState;
  /** Short safe reason: unreachable, budget-exhausted, http-401, invalid-response. */
  error?: string;
  truncated?: boolean;
  /** The recent-session window requested from the server list. */
  limit?: number;
  /** Sessions the server listed before the report applied its limit. */
  totalSessions?: number;
  /** Candidates whose detail could not be read. */
  failed?: number;
  /** Other clients' sessions on the same account, excluded from this report. */
  ignoredSessions?: number;
  fetchedAt?: string;
}

export interface WorkProofRow {
  sessionId: string;
  /** DSH's client-visible session title; null when the host has none. */
  sessionTitle: string | null;
  /** Server cumulative captured-message count; null when not read. */
  messages: number | null;
  /** Server cumulative commit count; null when not read. */
  commits: number | null;
  /** Generated recall contexts recorded locally; null when the ledger is unreadable. */
  recalls: number | null;
  recallMisses: number | null;
  recallErrors: number | null;
  lastActivityAt: string | null;
}

export type WorkProofTotalState = "complete" | "partial" | "unavailable";

export interface WorkProofMetricTotal {
  state: WorkProofTotalState;
  /** Known lower bound, or null when no value is known. */
  value: number | null;
}

export interface WorkProofTotals {
  sessions: WorkProofMetricTotal;
  messages: WorkProofMetricTotal;
  commits: WorkProofMetricTotal;
  recalls: WorkProofMetricTotal;
  recallMisses: WorkProofMetricTotal;
  recallErrors: WorkProofMetricTotal;
}

export interface WorkProofReport {
  generatedAt: string;
  /** When the local recall ledger was first created. */
  since: string;
  ledger: { state: "ok" | "unreadable"; truncated: boolean };
  /** Whether the installed official flow currently exposes the observer. A
   * miss means recorded values are incomplete, not a confirmed zero. */
  recall: { state: "ok" | "unavailable" };
  /** Local rows belong to this connection, or are unscoped because no
   * connection is configured. Rows from other sources never join server data. */
  scope: { kind: "current" | "unscoped"; excludedSessions: number };
  server: WorkProofServerReport;
  totals: WorkProofTotals;
  sessions: WorkProofRow[];
}

export interface BuildWorkProofReportInput {
  generatedAt: string;
  ledger: WorkProofLedger;
  ledgerState?: WorkProofReport["ledger"]["state"];
  recallState?: WorkProofReport["recall"]["state"];
  snapshot?: WorkProofServerSnapshot;
  sessionTitles?: ReadonlyMap<string, string>;
  sourceId?: string;
  server: WorkProofServerReport;
}

const stampValue = (value: string | null): number => (value === null ? 0 : Date.parse(value) || 0);

function latestStamp(a: string | null, b: string | null): string | null {
  if (a === null) return b;
  if (b === null) return a;
  return stampValue(b) > stampValue(a) ? b : a;
}

const totalOf = (state: WorkProofTotalState, value: number | null): WorkProofMetricTotal => ({ state, value });

function serverTotal(
  server: WorkProofServerReport,
  snapshot: WorkProofServerSnapshot | undefined,
  field: "messages" | "commits",
): WorkProofMetricTotal {
  if (server.state !== "ok" || snapshot === undefined) return totalOf("unavailable", null);
  let known = 0;
  let knownRows = 0;
  let unknownRows = 0;
  for (const session of snapshot.sessions) {
    const value = session[field];
    if (value === null) unknownRows += 1;
    else {
      known += value;
      knownRows += 1;
    }
  }
  const incomplete = unknownRows > 0 || snapshot.failed > 0 || snapshot.truncated;
  if (knownRows === 0 && (unknownRows > 0 || snapshot.failed > 0)) return totalOf("unavailable", null);
  if (incomplete) return totalOf("partial", known);
  return totalOf("complete", known);
}

/** Join the two evidence sources without inventing numbers: server metadata
 * owns message/commit totals, the local ledger owns generated-recall counts.
 * Unknown values stay null; only a confirmed zero-only session is omitted. */
export function buildWorkProofReport(input: BuildWorkProofReportInput): WorkProofReport {
  const scoped = input.sourceId === undefined
    ? input.ledger.sessions
    : input.ledger.sessions.filter((session) => session.sourceId === input.sourceId);
  const excludedSessions = input.ledger.sessions.length - scoped.length;
  const localById = new Map(scoped.map((session) => [session.sessionId, session]));
  const remoteById = new Map((input.snapshot?.sessions ?? []).map((session) => [session.sessionId, session]));
  const sessions: WorkProofRow[] = [];
  const readable = input.ledgerState !== "unreadable";
  const add = (sessionId: string, local: ReturnType<typeof localById.get>, remote: ReturnType<typeof remoteById.get>): void => {
    const recalls = readable ? local?.recallHits ?? 0 : null;
    const recallMisses = readable ? local?.recallMisses ?? 0 : null;
    const recallErrors = readable ? local?.recallErrors ?? 0 : null;
    const messages = remote?.messages ?? null;
    const commits = remote?.commits ?? null;
    const knownPositive = (messages ?? 0) > 0 || (commits ?? 0) > 0;
    const localPositive = readable && local !== undefined
      && (local.recallHits + local.recallMisses + local.recallErrors) > 0;
    const unknown = remote !== undefined && (messages === null || commits === null);
    if (!knownPositive && !localPositive && !unknown) return;
    sessions.push({
      sessionId,
      sessionTitle: input.sessionTitles?.get(sessionId) ?? null,
      messages,
      commits,
      recalls,
      recallMisses,
      recallErrors,
      lastActivityAt: latestStamp(remote?.lastActivityAt ?? null, local?.lastActivityAt ?? null),
    });
  };
  const joined = new Set<string>();
  for (const sessionId of remoteById.keys()) {
    add(sessionId, localById.get(sessionId), remoteById.get(sessionId));
    joined.add(sessionId);
  }
  for (const local of scoped) {
    if (!joined.has(local.sessionId)) add(local.sessionId, local, undefined);
  }
  sessions.sort((a, b) => {
    const byTime = stampValue(b.lastActivityAt) - stampValue(a.lastActivityAt);
    return byTime !== 0 ? byTime : a.sessionId.localeCompare(b.sessionId);
  });
  const recallTotal = (field: "recallHits" | "recallMisses" | "recallErrors"): WorkProofMetricTotal => {
    if (!readable) return totalOf("unavailable", null);
    const value = scoped.reduce((sum, session) => sum + session[field], 0);
    const incomplete = input.recallState !== "ok" || input.ledger.truncated;
    if (incomplete) {
      if (input.recallState !== "ok" && value === 0) return totalOf("unavailable", null);
      return totalOf("partial", value);
    }
    return totalOf("complete", value);
  };
  const totals: WorkProofTotals = {
    sessions: (() => {
      const uncertain = !readable || input.server.state === "error"
        || (input.server.state === "ok" && ((input.snapshot?.failed ?? 0) > 0 || input.snapshot?.truncated === true));
      if (!uncertain) return totalOf("complete", sessions.length);
      return sessions.length > 0 ? totalOf("partial", sessions.length) : totalOf("unavailable", null);
    })(),
    messages: serverTotal(input.server, input.snapshot, "messages"),
    commits: serverTotal(input.server, input.snapshot, "commits"),
    recalls: recallTotal("recallHits"),
    recallMisses: recallTotal("recallMisses"),
    recallErrors: recallTotal("recallErrors"),
  };

  return {
    generatedAt: input.generatedAt,
    since: input.ledger.since,
    ledger: { state: input.ledgerState ?? "ok", truncated: input.ledger.truncated },
    recall: { state: input.recallState ?? "ok" },
    scope: { kind: input.sourceId === undefined ? "unscoped" : "current", excludedSessions },
    server: input.server,
    totals,
    sessions,
  };
}
