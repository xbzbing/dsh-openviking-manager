export const ACTIVITY_METRICS = [
  "sent", "queued", "recallHit", "recallCache", "recallMiss", "recallError", "commitCompact", "commitEnd", "skip",
  "modeChanged", "modeFailed", "configSaved", "configFailed", "reloadOk", "reloadFailed", "toolDenied",
] as const;
export type ActivityMetric = typeof ACTIVITY_METRICS[number];
export const ACTIVITY_REASONS = ["off", "readOnly", "disabled", "unconfigured", "bypass", "subagent", "other"] as const;
export type ActivityReason = typeof ACTIVITY_REASONS[number];
export const ACTIVITY_STAGES = ["start", "prompt", "capture", "compact", "end", "tool", "other"] as const;
export type ActivityStage = typeof ACTIVITY_STAGES[number];
export interface ActivityCapabilities { capture: boolean; recall: boolean; commit: boolean; skip: boolean }
export type ActivityGroup = keyof ActivityCapabilities;
export type ActivityCounts = Partial<Record<ActivityMetric, number>>;
export interface ActivityInput { metric: ActivityMetric; count: number; sessionId?: string; reason?: ActivityReason; stage?: ActivityStage }
export interface ActivityEvent extends ActivityInput { at: string }
export interface ActivityBucketRow { sessionId: string; lastAt: string; counts: ActivityCounts }
export interface ActivityDay {
  day: string;
  counts: ActivityCounts;
  sessions: ActivityBucketRow[];
  incomplete: ActivityGroup[];
  managementIncomplete?: boolean;
  truncated: boolean;
}
export interface ActivitySnapshot {
  since: string;
  slot: "stable" | "runtime";
  health: "ok" | "conflict" | "unreadable" | "writeError";
  capabilities: ActivityCapabilities;
  days: ActivityDay[];
  recent: ActivityEvent[];
}
export type ActivityRange = "today" | "7d";
export interface ActivityMetricValue { value: number | null; state: "complete" | "partial" | "unavailable" }
export interface ActivityView {
  generatedAt: string; since: string; range: ActivityRange; slot: ActivitySnapshot["slot"]; health: ActivitySnapshot["health"];
  capabilities: ActivityCapabilities;
  totals: Record<ActivityMetric | "sessions" | "commits", ActivityMetricValue>;
  sessions: Array<{ sessionId: string; title: string | null; lastAt: string; counts: ActivityCounts }>;
  recent: ActivityEvent[];
  sessionDetailsTruncated: boolean;
  page: number; pageSize: number; totalPages: number;
}
