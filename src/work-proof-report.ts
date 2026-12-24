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
  /** Recall outcomes observed by this manager since the ledger started. */
  recalls: number;
  recallMisses: number;
  recallErrors: number;
  lastActivityAt: string | null;
}

export interface WorkProofTotals {
  sessions: number;
  messages: number;
  commits: number;
  recalls: number;
  recallMisses: number;
  recallErrors: number;
}

export interface WorkProofReport {
  generatedAt: string;
  /** When the local recall ledger was first created. */
  since: string;
  ledger: { state: "ok" | "unreadable" };
  /** Whether the installed official flow exposes the recall observer. A miss
   * means recall counts are unavailable, not zero. */
  recall: { state: "ok" | "unavailable" };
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
  server: WorkProofServerReport;
}

const stampValue = (value: string | null): number => (value === null ? 0 : Date.parse(value) || 0);

function latestStamp(a: string | null, b: string | null): string | null {
  if (a === null) return b;
  if (b === null) return a;
  return stampValue(b) > stampValue(a) ? b : a;
}

/** Join the two evidence sources without inventing numbers: server metadata
 * owns message/commit totals, the local ledger owns recall outcomes. A row
 * appears when either side saw activity; zero-only sessions stay out. */
export function buildWorkProofReport(input: BuildWorkProofReportInput): WorkProofReport {
  const localById = new Map(input.ledger.sessions.map((session) => [session.sessionId, session]));
  const remoteById = new Map((input.snapshot?.sessions ?? []).map((session) => [session.sessionId, session]));
  const sessions: WorkProofRow[] = [];
  for (const sessionId of new Set([...localById.keys(), ...remoteById.keys()])) {
    const local = localById.get(sessionId);
    const remote = remoteById.get(sessionId);
    const recalls = local?.recallHits ?? 0;
    const recallMisses = local?.recallMisses ?? 0;
    const recallErrors = local?.recallErrors ?? 0;
    const messages = remote?.messages ?? null;
    const commits = remote?.commits ?? null;
    const active = (messages ?? 0) > 0 || (commits ?? 0) > 0 || recalls + recallMisses + recallErrors > 0;
    if (!active) continue;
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
  }
  sessions.sort((a, b) => {
    const byTime = stampValue(b.lastActivityAt) - stampValue(a.lastActivityAt);
    return byTime !== 0 ? byTime : a.sessionId.localeCompare(b.sessionId);
  });
  const totals = sessions.reduce<WorkProofTotals>((sum, row) => ({
    sessions: sum.sessions + 1,
    messages: sum.messages + (row.messages ?? 0),
    commits: sum.commits + (row.commits ?? 0),
    recalls: sum.recalls + row.recalls,
    recallMisses: sum.recallMisses + row.recallMisses,
    recallErrors: sum.recallErrors + row.recallErrors,
  }), { sessions: 0, messages: 0, commits: 0, recalls: 0, recallMisses: 0, recallErrors: 0 });

  return {
    generatedAt: input.generatedAt,
    since: input.ledger.since,
    ledger: { state: input.ledgerState ?? "ok" },
    recall: { state: input.recallState ?? "ok" },
    server: input.server,
    totals,
    sessions,
  };
}
