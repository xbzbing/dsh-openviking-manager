import { useEffect, useRef, useState } from "react";
import type { Translation } from "./i18n.js";

export interface WorkProofRowView {
  sessionId: string;
  sessionTitle: string | null;
  messages: number | null;
  commits: number | null;
  recalls: number;
  recallMisses: number;
  recallErrors: number;
  lastActivityAt: string | null;
}

export interface WorkProofView {
  generatedAt: string;
  since: string;
  ledger: { state: "ok" | "unreadable" };
  recall: { state: "ok" | "unavailable" };
  server: {
    state: "ok" | "not-configured" | "error";
    error?: string;
    truncated?: boolean;
    limit?: number;
    totalSessions?: number;
    failed?: number;
    fetchedAt?: string;
  };
  totals: {
    sessions: number;
    messages: number;
    commits: number;
    recalls: number;
    recallMisses: number;
    recallErrors: number;
  };
  sessions: WorkProofRowView[];
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isNullableCount(value: unknown): value is number | null {
  return value === null || isCount(value);
}

function isStampOrNull(value: unknown): value is string | null {
  return value === null || (typeof value === "string" && !Number.isNaN(Date.parse(value)));
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isRow(value: unknown): value is WorkProofRowView {
  return isObject(value)
    && typeof value.sessionId === "string" && value.sessionId !== ""
    && (value.sessionTitle === null || (typeof value.sessionTitle === "string" && value.sessionTitle.trim() !== ""))
    && isNullableCount(value.messages) && isNullableCount(value.commits)
    && isCount(value.recalls) && isCount(value.recallMisses) && isCount(value.recallErrors)
    && isStampOrNull(value.lastActivityAt);
}

/** The endpoint is part of the host page, but its response is still data:
 * validate the shape before rendering counts or dates from it. */
export function isWorkProofEnvelope(value: unknown): value is { ok: true; value: WorkProofView } {
  if (!isObject(value) || value.ok !== true || !isObject(value.value)) return false;
  const view = value.value;
  if (typeof view.generatedAt !== "string" || typeof view.since !== "string") return false;
  if (!isObject(view.ledger) || (view.ledger.state !== "ok" && view.ledger.state !== "unreadable")) return false;
  if (!isObject(view.recall) || (view.recall.state !== "ok" && view.recall.state !== "unavailable")) return false;
  if (!isObject(view.server) || !["ok", "not-configured", "error"].includes(String(view.server.state))) return false;
  if (!isObject(view.totals)) return false;
  for (const key of ["sessions", "messages", "commits", "recalls", "recallMisses", "recallErrors"]) {
    if (!isCount(view.totals[key])) return false;
  }
  return Array.isArray(view.sessions) && view.sessions.every(isRow);
}

export const WORK_PROOF_PAGE_SIZE = 10;

/** Server timestamps are UTC ISO strings; show them in the viewer's local time. */
export function formatWorkProofStamp(value: string | null): string {
  if (value === null) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  const pad = (part: number) => String(part).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export interface WorkProofCardProps {
  apiPrefix: string;
  fetchFn: typeof fetch;
  t: Translation;
}

export function WorkProofCard({ apiPrefix, fetchFn, t }: WorkProofCardProps) {
  const [view, setView] = useState<WorkProofView | undefined>(undefined);
  const [busy, setBusy] = useState(true);
  const [failed, setFailed] = useState(false);
  const [page, setPage] = useState(0);
  const lease = useRef<{ controller: AbortController; url: string } | undefined>(undefined);

  async function request(session: { controller: AbortController; url: string }): Promise<void> {
    try {
      const response = await fetchFn(session.url, { method: "GET", signal: session.controller.signal });
      const body = await response.json() as unknown;
      if (lease.current !== session || session.controller.signal.aborted) return;
      if (!response.ok || !isWorkProofEnvelope(body)) throw new Error("invalid work-proof response");
      setView(body.value);
      setFailed(false);
    } catch {
      if (lease.current === session && !session.controller.signal.aborted) setFailed(true);
    } finally {
      if (lease.current === session && !session.controller.signal.aborted) setBusy(false);
    }
  }

  useEffect(() => {
    const controller = new AbortController();
    const session = { controller, url: `${apiPrefix}/work-proof` };
    lease.current = session;
    setView(undefined);
    setFailed(false);
    setPage(0);
    setBusy(true);
    void request(session);
    return () => {
      controller.abort();
      if (lease.current === session) lease.current = undefined;
    };
    // `request` reads only its argument; a changed prefix or fetch gets a new lease.
  }, [apiPrefix, fetchFn]);

  function refresh(): void {
    const session = lease.current;
    if (!session || session.controller.signal.aborted || busy) return;
    setBusy(true);
    void request(session);
  }

  const serverOk = view?.server.state === "ok";
  const numberText = (value: number | null): string => (value === null ? "—" : String(value));
  const totalServer = (value: number): string => (serverOk ? String(value) : "—");
  const pageCount = Math.max(1, Math.ceil((view?.sessions.length ?? 0) / WORK_PROOF_PAGE_SIZE));
  const currentPage = Math.min(page, pageCount - 1);
  const pagedSessions = view?.sessions.slice(currentPage * WORK_PROOF_PAGE_SIZE, (currentPage + 1) * WORK_PROOF_PAGE_SIZE) ?? [];

  return <section className="ovm-card ovm-workProofCard" aria-label={t("workProofTitle")} aria-busy={busy}>
    <div className="ovm-workProofHead">
      <h2>{t("workProofTitle")}</h2>
      <button type="button" className="ovm-secondary" disabled={busy} onClick={refresh}>
        {busy ? t("workProofLoading") : t("workProofRefresh")}
      </button>
    </div>
    <p className="ovm-hint">{t("workProofIntro")}</p>
    {failed ? <p className="ovm-warning ovm-workProofWarning" aria-live="polite">{t("workProofError")}</p> : null}
    {view ? <>
      {view.server.state === "error" ? <p className="ovm-warning ovm-workProofWarning">{t("workProofServerError", { reason: view.server.error ?? "unknown" })}</p> : null}
      {view.server.state === "not-configured" ? <p className="ovm-warning ovm-workProofWarning">{t("workProofServerNotConfigured")}</p> : null}
      {view.ledger.state === "unreadable" ? <p className="ovm-warning ovm-workProofWarning">{t("workProofLedgerUnreadable")}</p> : null}
      {view.recall.state === "unavailable" ? <p className="ovm-warning ovm-workProofWarning">{t("workProofRecallUnavailable")}</p> : null}
      <dl className="ovm-workProofTotals">
        <div><dt>{t("workProofMessages")}</dt><dd>{totalServer(view.totals.messages)}</dd></div>
        <div><dt>{t("workProofCommits")}</dt><dd>{totalServer(view.totals.commits)}</dd></div>
        <div><dt>{t("workProofRecalls")}</dt><dd>{view.totals.recalls}</dd></div>
        <div><dt>{t("workProofSessions")}</dt><dd>{view.totals.sessions}</dd></div>
      </dl>
      {view.server.truncated && view.server.totalSessions !== undefined
        ? <p className="ovm-hint">{t("workProofTruncated", { limit: view.server.limit ?? view.totals.sessions, total: view.server.totalSessions })}</p>
        : null}
      {view.server.failed && view.server.state === "ok"
        ? <p className="ovm-hint">{t("workProofFailed", { count: view.server.failed })}</p>
        : null}
      {view.sessions.length === 0
        ? <p className="ovm-hint">{t("workProofEmpty")}</p>
        : <div className="ovm-workProofTableWrap">
          <table className="ovm-workProofTable">
            <caption>{t("workProofTitle")}</caption>
            <thead>
              <tr>
                <th scope="col">{t("workProofSession")}</th>
                <th scope="col">{t("workProofMessages")}</th>
                <th scope="col">{t("workProofCommits")}</th>
                <th scope="col">{t("workProofRecalls")}</th>
                <th scope="col">{t("workProofLastActivity")}</th>
              </tr>
            </thead>
            <tbody>
              {pagedSessions.map((row) => {
                const notes: string[] = [];
                if (row.recallMisses > 0) notes.push(t("workProofMisses", { count: row.recallMisses }));
                if (row.recallErrors > 0) notes.push(t("workProofErrors", { count: row.recallErrors }));
                return <tr key={row.sessionId}>
                  <th scope="row">{row.sessionTitle ?? t("workProofUntitled")}</th>
                  <td>{numberText(row.messages)}</td>
                  <td>{numberText(row.commits)}</td>
                  <td>{row.recalls}{notes.length > 0 ? <span className="ovm-workProofNote">{notes.join(" · ")}</span> : null}</td>
                  <td>{formatWorkProofStamp(row.lastActivityAt)}</td>
                </tr>;
              })}
            </tbody>
          </table>
        </div>}
      {view.sessions.length > 0 ? <nav className="ovm-workProofPagination" aria-label={t("workProofPagination")}>
        <button type="button" className="ovm-secondary" disabled={busy || currentPage === 0}
          onClick={() => setPage(Math.max(0, currentPage - 1))}>{t("workProofPrevious")}</button>
        <span>{t("workProofPage", { page: currentPage + 1, pages: pageCount, size: WORK_PROOF_PAGE_SIZE })}</span>
        <button type="button" className="ovm-secondary" disabled={busy || currentPage >= pageCount - 1}
          onClick={() => setPage(Math.min(pageCount - 1, currentPage + 1))}>{t("workProofNext")}</button>
      </nav> : null}
      <p className="ovm-hint">{t("workProofSources")}</p>
      <p className="ovm-hint">{t("workProofSince", { time: formatWorkProofStamp(view.since) })}</p>
      {view.server.fetchedAt !== undefined ? <p className="ovm-hint">{t("workProofServerTime", { time: formatWorkProofStamp(view.server.fetchedAt) })}</p> : null}
    </> : null}
  </section>;
}
