import { Fragment, useEffect, useState } from "react";
import type { ActivityEvent, ActivityGroup, ActivityRange, ActivityView } from "../activity-types.js";
import type { Translation, TranslationKey } from "./i18n.js";
import { formatStamp, isWorkProofEnvelope, labels, metricText, recentEntries, rowMetric } from "./activity-view.js";
import { MenuSelect } from "./menu-select.js";

const primary = ["sessions", "sent", "recallHit", "commits"] as const;
const secondary = ["queued", "recallCache", "recallMiss", "recallError", "commitCompact", "commitEnd", "skip"] as const;
const management = ["modeChanged", "modeFailed", "configSaved", "configFailed", "reloadOk", "reloadFailed", "toolDenied"] as const;
const reasons = { off: "activityOff", readOnly: "activityReadOnly", disabled: "activityDisabled", unconfigured: "activityUnconfigured", bypass: "activityBypass", subagent: "activitySubagent", other: "activityOther" } as const;
const stages = { start: "activityStageStart", prompt: "activityStagePrompt", capture: "activityStageCapture", compact: "activityStageCompact", end: "activityStageEnd", tool: "activityStageTool", other: "activityOther" } as const;
const groups = { capture: "activityCapture", recall: "activityRecall", commit: "activityCommit", skip: "activitySkipGroup" } as const satisfies Record<ActivityGroup, TranslationKey>;
const health = { ok: "activityHealthy", conflict: "activityConflict", unreadable: "activityUnreadable", writeError: "activityWriteError" } as const;

type ContentProps = { view: ActivityView; t: Translation };
function Summary({ view, t, keys, primaryStyle }: ContentProps & { keys: readonly (keyof ActivityView["totals"])[]; primaryStyle?: boolean }) {
  return <dl className={primaryStyle ? "ovm-workProofTotals" : "ovm-activityBreakdown"}>{keys.map(key =>
    <div key={key}><dt>{t(labels[key])}</dt><dd>{metricText(view.totals[key])}</dd></div>)}</dl>;
}

function EventText({ event, t }: { event: ActivityEvent; t: Translation }) {
  return <><time dateTime={event.at}>{formatStamp(event.at)}</time> <span>{t(labels[event.metric])}: {event.count}
    {event.stage ? ` · ${t(stages[event.stage])}` : ""}{event.reason ? ` · ${t(reasons[event.reason])}` : ""}</span></>;
}

function SessionDetails({ view, row, t }: ContentProps & { row: ActivityView["sessions"][number] }) {
  const skip = view.recent.find(event => event.sessionId === row.sessionId && event.metric === "skip");
  const error = view.recent.find(event => event.sessionId === row.sessionId && event.metric === "recallError");
  return <><dl className="ovm-activityBreakdown">{([...secondary, "toolDenied"] as const).map(key =>
    <div key={key}><dt>{t(labels[key])}</dt><dd>{rowMetric(view, row, key)}</dd></div>)}</dl>
    {skip ? <p className="ovm-hint">{t("activityLastSkip")}: <EventText event={skip} t={t} /></p> : null}
    {error ? <p className="ovm-hint">{t("activityLastError")}: <EventText event={error} t={t} /></p> : null}</>;
}

function Sessions({ view, t }: ContentProps) {
  const [expanded, setExpanded] = useState<string | null>(null);
  if (view.sessions.length === 0) return <p className="ovm-hint">{t("workProofEmpty")}</p>;
  return <div className="ovm-workProofTableWrap"><table className="ovm-workProofTable">
    <caption>{t("activityBySession")}</caption>
    <thead><tr>{["workProofSession", "workProofMessages", "workProofRecalls", "workProofCommits", "workProofLastActivity"].map(key =>
      <th key={key} scope="col">{t(key as TranslationKey)}</th>)}</tr></thead>
    <tbody>{view.sessions.map(row => {
      const open = expanded === row.sessionId;
      return <Fragment key={row.sessionId}><tr>
        <th scope="row"><button type="button" className="ovm-activitySession" aria-expanded={open}
          onClick={() => setExpanded(open ? null : row.sessionId)}><span aria-hidden="true">{open ? "▾" : "▸"}</span> {row.title ?? t("workProofUntitled")}</button></th>
        {(["sent", "recallHit", "commits"] as const).map(key => <td key={key}>{rowMetric(view, row, key)}</td>)}
        <td><time dateTime={row.lastAt}>{formatStamp(row.lastAt)}</time></td>
      </tr>{open ? <tr><td colSpan={5}><SessionDetails view={view} row={row} t={t} /></td></tr> : null}</Fragment>;
    })}</tbody>
  </table></div>;
}

function Coverage({ view, t }: ContentProps) {
  const missing = (Object.keys(groups) as ActivityGroup[]).filter(group => !view.capabilities[group]);
  return <div className="ovm-activityCoverage">
    <p className="ovm-hint">{t("workProofSince", { time: formatStamp(view.since) })} · {t("activitySampled", { time: formatStamp(view.generatedAt) })}</p>
    <p className={view.health === "ok" ? "ovm-hint" : "ovm-warning ovm-workProofWarning"}>{t(health[view.health])}</p>
    {view.slot === "runtime" ? <p className="ovm-hint">{t("activityRuntime")}</p> : null}
    {missing.length ? <p className="ovm-warning ovm-workProofWarning">{t("activityUnavailable", { groups: missing.map(group => t(groups[group])).join(" / ") })}</p> : null}
    {view.sessionDetailsTruncated ? <p className="ovm-hint">{t("activityTruncated")}</p> : null}
    {Object.values(view.totals).some(metric => metric.state !== "complete") || view.sessionDetailsTruncated ? <p className="ovm-hint">{t("workProofPartial")}</p> : null}
  </div>;
}

const RECENT_LIMIT = 6;

function Recent({ view, t }: ContentProps) {
  const [expanded, setExpanded] = useState(false);
  const pageTitles = new Map(view.sessions.map(row => [row.sessionId, row.title]));
  const rows = recentEntries(view.recent);
  const hidden = Math.max(0, rows.length - RECENT_LIMIT);
  const visible = expanded ? rows : rows.slice(0, RECENT_LIMIT);
  return <>
    <h3>{t("activityRecent")}</h3>
    <p className="ovm-hint">{t("activityRecentHint")}</p>
    {rows.length ? <>
      <ul className="ovm-activityRecent" aria-label={t("activityRecent")}>{visible.map((event, index) =>
        <li key={`${event.at}:${event.metric}:${event.sessionId ?? ""}:${index}`}><EventText event={event} t={t} />
          {event.sessionId && pageTitles.has(event.sessionId) ? <span>{pageTitles.get(event.sessionId) ?? t("workProofUntitled")}</span> : null}</li>)}</ul>
      {hidden > 0 ? <button type="button" className="ovm-activityMore" aria-expanded={expanded}
        onClick={() => setExpanded(value => !value)}>{expanded ? t("activityRecentCollapse") : t("activityRecentShowAll", { count: hidden })}</button> : null}
    </> : <p className="ovm-hint">{t("activityNoRecent")}</p>}
  </>;
}

export interface WorkProofCardProps { apiPrefix: string; fetchFn: typeof fetch; t: Translation }

export function WorkProofCard({ apiPrefix, fetchFn, t }: WorkProofCardProps) {
  const [query, setQuery] = useState<{ range: ActivityRange; page: number }>({ range: "today", page: 1 });
  const [loaded, setLoaded] = useState<{ prefix: string; fetchFn: typeof fetch; view: ActivityView }>();
  const view = loaded?.prefix === apiPrefix && loaded.fetchFn === fetchFn && loaded.view.range === query.range ? loaded.view : undefined;
  const [busy, setBusy] = useState(true);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    setBusy(true);
    setFailed(false);
    void (async () => {
      try {
        const response = await fetchFn(`${apiPrefix}/work-proof?range=${query.range}&page=${query.page}`, { signal: controller.signal, method: "GET" });
        const data: unknown = await response.json();
        if (!response.ok || !isWorkProofEnvelope(data) || data.value.range !== query.range) throw new Error("invalid activity response");
        if (!controller.signal.aborted) setLoaded({ prefix: apiPrefix, fetchFn, view: data.value });
      } catch { if (!controller.signal.aborted) setFailed(true); }
      finally { if (!controller.signal.aborted) setBusy(false); }
    })();
    return () => controller.abort();
  }, [apiPrefix, fetchFn, query]);

  return <section className="ovm-card ovm-workProofCard" aria-label={t("workProofTitle")} aria-busy={busy}>
    <div className="ovm-workProofHead"><h2>{t("workProofTitle")}</h2><div className="ovm-activityControls">
      <div className="ovm-activityRange"><label htmlFor="ovm-activity-range">{t("activityPeriod")}</label>
        <MenuSelect
          id="ovm-activity-range"
          className="ovm-activityRangeSelect"
          label={t("activityPeriod")}
          value={query.range}
          options={[{ value: "today", label: t("activityToday") }, { value: "7d", label: t("activityWeek") }]}
          onChange={(value) => setQuery({ range: value === "7d" ? "7d" : "today", page: 1 })}
        /></div>
      <button type="button" className="ovm-secondary" disabled={busy} onClick={() => setQuery({ ...query, page: failed ? query.page : view?.page ?? query.page })}>
        {busy ? t("workProofLoading") : t("workProofRefresh")}</button></div></div>
    <p className="ovm-hint">{t("workProofIntro")}</p>
    {failed ? <p className="ovm-warning ovm-workProofWarning" aria-live="polite">{t("workProofError")}</p> : null}
    {view ? <>
      <Summary view={view} t={t} keys={primary} primaryStyle />
      <Coverage view={view} t={t} />
      <details className="ovm-activityDetails"><summary>{t("activityBreakdown")}</summary>
        <p className="ovm-hint">{t("activityBoundaries")}</p><Summary view={view} t={t} keys={secondary} /></details>
      <h3>{t("activityBySession")}</h3><Sessions t={t} view={view} />
      {view.totalPages > 1 ? <nav className="ovm-workProofPagination" aria-label={t("workProofPagination")}>
        <button type="button" aria-disabled={busy || view.page <= 1} onClick={() => { if (!busy && view.page > 1) setQuery({ ...query, page: view.page - 1 }); }}>{t("workProofPrevious")}</button>
        <span aria-live="polite">{t("workProofPage", { page: view.page, pages: view.totalPages, size: view.pageSize })}</span>
        <button type="button" aria-disabled={busy || view.page >= view.totalPages} onClick={() => { if (!busy && view.page < view.totalPages) setQuery({ ...query, page: view.page + 1 }); }}>{t("workProofNext")}</button>
      </nav> : null}
      <details className="ovm-activityDetails" aria-label={t("activityManagement")}><summary>{t("activityManagement")}</summary>
        <Summary view={view} t={t} keys={management} /></details>
      <Recent t={t} view={view} />
    </> : null}
  </section>;
}
