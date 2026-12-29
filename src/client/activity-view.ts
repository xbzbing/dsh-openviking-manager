import {
  ACTIVITY_METRICS, ACTIVITY_REASONS, ACTIVITY_STAGES,
  type ActivityEvent, type ActivityMetricValue, type ActivityView,
} from "../activity-types.js";
import type { TranslationKey } from "./i18n.js";

export const labels = {
  sessions: "workProofSessions", sent: "workProofMessages", recallHit: "workProofRecalls", commits: "workProofCommits",
  queued: "activityQueued", recallCache: "activityCache", recallMiss: "activityMiss", recallError: "activityRecallError",
  commitCompact: "activityCompact", commitEnd: "activityEnd", skip: "activitySkip", toolDenied: "activityDenied",
  modeChanged: "activityModeChanged", modeFailed: "activityModeFailed", configSaved: "activityConfigSaved",
  configFailed: "activityConfigFailed", reloadOk: "activityReloadOk", reloadFailed: "activityReloadFailed",
} as const satisfies Record<keyof ActivityView["totals"], TranslationKey>;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isCount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const isStamp = (value: unknown): value is string => typeof value === "string" && Number.isFinite(Date.parse(value));
const isMember = (set: readonly string[], value: unknown) => typeof value === "string" && set.includes(value);
const isId = (value: unknown) => typeof value === "string" && value.length > 0 && value.length <= 512;

function isMetric(value: unknown): value is ActivityMetricValue {
  return isRecord(value) && (value.state === "unavailable" ? value.value === null
    : (value.state === "partial" || value.state === "complete") && isCount(value.value));
}

export function isWorkProofEnvelope(data: unknown): data is { ok: true; value: ActivityView } {
  if (!isRecord(data) || data.ok !== true || !isRecord(data.value)) return false;
  const view = data.value;
  if (!isStamp(view.generatedAt) || !isStamp(view.since) || !isMember(["today", "7d"], view.range)
    || !isMember(["stable", "runtime"], view.slot) || !isMember(["ok", "conflict", "unreadable", "writeError"], view.health)
    || typeof view.sessionDetailsTruncated !== "boolean" || !isRecord(view.capabilities) || !isRecord(view.totals)) return false;
  const { capabilities, totals } = view;
  if (!["capture", "recall", "commit", "skip"].every(key => typeof capabilities[key] === "boolean")
    || !Object.keys(labels).every(key => isMetric(totals[key]))) return false;
  if (!isCount(view.page) || !isCount(view.totalPages) || !isCount(view.pageSize) || view.pageSize < 1 || view.page < 1 || view.page > view.totalPages) return false;
  return Array.isArray(view.sessions) && view.sessions.length <= view.pageSize && view.sessions.every(row => isRecord(row)
    && isId(row.sessionId) && (row.title === null || (typeof row.title === "string" && row.title.trim() !== ""))
    && isStamp(row.lastAt) && isRecord(row.counts) && Object.entries(row.counts).every(([key, count]) => isMember(ACTIVITY_METRICS, key) && isCount(count)))
    && Array.isArray(view.recent) && view.recent.every(event => isRecord(event) && isStamp(event.at) && isMember(ACTIVITY_METRICS, event.metric)
      && isCount(event.count) && (event.sessionId === undefined || isId(event.sessionId))
      && (event.reason === undefined || isMember(ACTIVITY_REASONS, event.reason)) && (event.stage === undefined || isMember(ACTIVITY_STAGES, event.stage)));
}

export const metricText = ({ value, state }: ActivityMetricValue): string => value === null || state === "unavailable" ? "—" : `${state === "partial" ? "≥" : ""}${value}`;

export function rowMetric(view: ActivityView, row: ActivityView["sessions"][number], key: Exclude<keyof ActivityView["totals"], "sessions">): string {
  const count = key === "commits" ? (row.counts.commitCompact ?? 0) + (row.counts.commitEnd ?? 0) : row.counts[key] ?? 0;
  if (!view.sessionDetailsTruncated && view.totals[key].state === "complete") return String(count);
  return count > 0 ? `≥${count}` : "—";
}

export function formatStamp(value: string): string {
  const date = new Date(value);
  const pad = (part: number) => String(part).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** Recent events are an append-only feed of single observations, so a normal
 * conversation can fill it with one "message sent" row per turn. Fold events
 * that a reader cannot tell apart at the displayed minute precision into one
 * row with the summed count, keeping the newest-first order of first sight. */
export function recentEntries(events: readonly ActivityEvent[]): ActivityEvent[] {
  const rows = new Map<string, ActivityEvent>();
  for (const event of events) {
    const key = [formatStamp(event.at), event.metric, event.sessionId ?? "", event.stage ?? "", event.reason ?? ""].join("\u0000");
    const current = rows.get(key);
    rows.set(key, current === undefined ? event : { ...current, count: current.count + event.count });
  }
  return [...rows.values()];
}
