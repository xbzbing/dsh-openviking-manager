import {
  ACTIVITY_METRICS, type ActivityCounts, type ActivityGroup, type ActivityMetric, type ActivityMetricValue,
  type ActivityRange, type ActivitySnapshot, type ActivityView,
} from "./activity-types.js";

export const WORK_PROOF_PAGE_SIZE = 10;

const flowGroups: Partial<Record<ActivityMetric, ActivityGroup>> = {
  sent: "capture", queued: "capture", recallHit: "recall", recallCache: "recall", recallMiss: "recall",
  recallError: "recall", commitCompact: "commit", commitEnd: "commit", skip: "skip",
};

function localDate(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function metric(value: number, complete: boolean): ActivityMetricValue {
  if (complete) return { state: "complete", value };
  return value > 0 ? { state: "partial", value } : { state: "unavailable", value: null };
}

function addCounts(target: ActivityCounts, counts: ActivityCounts): void {
  for (const key of ACTIVITY_METRICS) {
    const value = counts[key];
    if (value !== undefined) target[key] = (target[key] ?? 0) + value;
  }
}

export function buildWorkProofReport(snapshot: ActivitySnapshot, now: Date, range: ActivityRange, requestedPage: number): ActivityView {
  const end = localDate(now);
  const start = range === "today" ? end : localDate(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 6));
  const days = snapshot.days.filter(({ day }) => day >= start && day <= end);
  const counts: ActivityCounts = {};
  const rows = new Map<string, ActivityView["sessions"][number]>();
  const incomplete = new Set(days.flatMap(day => day.incomplete));
  const managementComplete = !days.some(day => day.managementIncomplete);
  const sessionDetailsTruncated = days.some(day => day.truncated);
  for (const day of days) {
    addCounts(counts, day.counts);
    for (const { sessionId, lastAt, counts: contribution } of day.sessions) {
      const row = rows.get(sessionId) ?? { sessionId, lastAt, title: null, counts: {} };
      addCounts(row.counts, contribution);
      if (row.lastAt < lastAt) row.lastAt = lastAt;
      rows.set(sessionId, row);
    }
  }
  const healthy = snapshot.health === "ok";
  const groupComplete = (group?: ActivityGroup): boolean => healthy &&
    (group === undefined ? managementComplete : (snapshot.capabilities[group] && !incomplete.has(group)));
  const totals = Object.fromEntries(ACTIVITY_METRICS.map(key => [key, metric(counts[key] ?? 0, groupComplete(flowGroups[key]))])) as ActivityView["totals"];
  totals.commits = metric((counts.commitCompact ?? 0) + (counts.commitEnd ?? 0), groupComplete("commit"));
  totals.sessions = metric(rows.size, healthy && managementComplete && !sessionDetailsTruncated && !incomplete.size && Object.values(snapshot.capabilities).every(Boolean));
  const sessions = [...rows.values()].sort((a, b) => b.lastAt.localeCompare(a.lastAt) || a.sessionId.localeCompare(b.sessionId));
  const pageSize = WORK_PROOF_PAGE_SIZE;
  const totalPages = Math.max(1, Math.ceil(sessions.length / pageSize));
  const page = Math.min(requestedPage, totalPages);
  const recent = snapshot.recent.filter(event => {
    const day = localDate(new Date(event.at));
    return day >= start && day <= end;
  }).sort((a, b) => b.at.localeCompare(a.at));
  return {
    range, generatedAt: now.toISOString(), since: snapshot.since, slot: snapshot.slot, health: snapshot.health,
    capabilities: snapshot.capabilities, totals, sessions: sessions.slice((page - 1) * pageSize, page * pageSize),
    recent, sessionDetailsTruncated, page, pageSize, totalPages,
  };
}
