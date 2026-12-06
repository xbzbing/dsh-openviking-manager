/** Client-side projection: keep file drafts separate from effective overrides. */
export const COMMIT_KEYS = ["commitTokenThreshold", "commitIdleSeconds", "autoCommitOnCompact"] as const;
export type CommitKey = typeof COMMIT_KEYS[number];
export type CommitDraft = Record<CommitKey, string>;
export interface CommitValues { commitTokenThreshold: number | null; commitIdleSeconds: number | null; autoCommitOnCompact: boolean | null; }
export interface CommitKnob {
  value: number | boolean;
  default: number | boolean;
  source: "env" | "workspace" | "plugin.dsh" | "plugin" | "ov.conf" | "host" | "default";
  configured: boolean;
  envVar: string;
  envOverride: string;
  workspaceLayer: string;
  fileValue: number | boolean | null;
}
export type CommitView = { kind: "ready"; revision: string; restartPending: boolean; runtimeState?: "unknown" | "pending" | "confirmed-plan"; knobs: Record<CommitKey, CommitKnob> }
  | { kind: "unavailable"; revision: string; reason: string };
export interface CommitSave { changed: boolean; revision: string; }
export interface CommitRestart { restarted: boolean; count: number; }
export type SavedCommitView = Extract<CommitView, { kind: "ready" }> & { save: CommitSave; restart: CommitRestart };
export type SavedUnavailableCommitView = Extract<CommitView, { kind: "unavailable" }> & {
  restartPending: true; runtimeState: "unknown"; save: CommitSave; restart: CommitRestart;
};
export type SavedCommitResult = SavedCommitView | SavedUnavailableCommitView;
export const EMPTY_COMMIT_DRAFT: CommitDraft = { commitTokenThreshold: "", commitIdleSeconds: "", autoCommitOnCompact: "" };
export const SUGGESTED_COMMIT_DRAFT: CommitDraft = { commitTokenThreshold: "250000", commitIdleSeconds: "0", autoCommitOnCompact: "false" };
export const COMMIT_ENV = {
  commitTokenThreshold: "OPENVIKING_COMMIT_TOKEN_THRESHOLD",
  commitIdleSeconds: "OPENVIKING_COMMIT_IDLE_SECONDS",
  autoCommitOnCompact: "OPENVIKING_AUTO_COMMIT_ON_COMPACT",
};

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
function validScalar(key: CommitKey, value: unknown): value is number | boolean {
  return key === "autoCommitOnCompact" ? typeof value === "boolean"
    : typeof value === "number" && Number.isInteger(value)
      && value >= (key === "commitTokenThreshold" ? 1000 : 0)
      && value <= (key === "commitTokenThreshold" ? 1000000 : 604800);
}
function validRevision(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}
function validKnob(key: CommitKey, value: unknown): boolean {
  const knob = record(value);
  return !!knob && validScalar(key, knob.value) && validScalar(key, knob.default)
    && (knob.fileValue === null || validScalar(key, knob.fileValue))
    && typeof knob.source === "string" && ["env", "workspace", "plugin.dsh", "plugin", "ov.conf", "host", "default"].includes(knob.source)
    && typeof knob.configured === "boolean" && knob.envVar === COMMIT_ENV[key]
    && knob.envOverride === (knob.source === "env" ? String(knob.value) : "")
    && typeof knob.workspaceLayer === "string" && knob.workspaceLayer.length <= 2048;
}
function parseView(value: unknown): CommitView {
  const view = record(value);
  if (!view || !validRevision(view.revision)) throw new CommitRequestError("generic");
  if (view.kind === "unavailable" && typeof view.reason === "string") return view as unknown as CommitView;
  const knobs = record(view.knobs);
  if (view.kind !== "ready" || typeof view.restartPending !== "boolean" || !knobs
    || (view.runtimeState !== undefined && (typeof view.runtimeState !== "string" || !["unknown", "pending", "confirmed-plan"].includes(view.runtimeState)))
    || !COMMIT_KEYS.every((key) => validKnob(key, knobs[key]))) throw new CommitRequestError("generic");
  return view as unknown as CommitView;
}
export class CommitRequestError extends Error {
  constructor(readonly code: "generic" | "conflict" | "unavailable" | "invalid") { super("Commit settings request failed"); }
}
/** Never turn an arbitrary server error, reason, or thrown message into UI copy. */
export async function requestCommit(fetchFn: typeof fetch, url: string, signal: AbortSignal, patch?: { revision: string; values: CommitValues }): Promise<CommitView | SavedCommitResult> {
  const response = await fetchFn(url, { method: patch ? "PUT" : "GET", signal,
    mode: "same-origin", credentials: "same-origin", redirect: "error", cache: "no-store",
    ...(patch ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(patch) } : {}),
  });
  const envelope = record(await response.json());
  if (!envelope || typeof envelope.ok !== "boolean" || (!response.ok && envelope.ok !== false)) throw new CommitRequestError("generic");
  if (!response.ok || envelope?.ok !== true) {
    const code = response.status === 409 && envelope?.code === "config-revision-conflict" ? "conflict"
      : response.status === 409 && envelope?.code === "commit-tuning-unavailable" ? "unavailable"
        : response.status === 400 ? "invalid" : "generic";
    throw new CommitRequestError(code);
  }
  const view = parseView(envelope.value);
  if (!patch) return view;
  const save = record(record(envelope.value)?.save);
  const restart = record(record(envelope.value)?.restart);
  if (!save || typeof save.changed !== "boolean" || save.revision !== view.revision
    || !restart || typeof restart.restarted !== "boolean" || !Number.isSafeInteger(restart.count)
    || Number(restart.count) < 0 || (restart.restarted && Number(restart.count) < 1)
    || (!save.changed && (restart.restarted || restart.count !== 0))) throw new CommitRequestError("generic");
  const raw = record(envelope.value);
  if (view.kind === "unavailable" && (!raw || raw.restartPending !== true || raw.runtimeState !== "unknown")) throw new CommitRequestError("generic");
  return view as SavedCommitResult;
}
export function commitUrl(apiPrefix: string, cwd?: string): string {
  const url = new URL(`${apiPrefix}/commit-tuning`, window.location.href);
  if (url.origin !== window.location.origin || url.username || url.password || url.hash) throw new CommitRequestError("generic");
  if (cwd !== undefined) url.searchParams.set("cwd", cwd);
  return url.href;
}
export function fileDraft(view: Extract<CommitView, { kind: "ready" }>): CommitDraft {
  return Object.fromEntries(COMMIT_KEYS.map((key) => [key, view.knobs[key].fileValue === null ? "" : String(view.knobs[key].fileValue)])) as CommitDraft;
}
function draftValue(key: CommitKey, raw: string): number | boolean | null | undefined {
  if (raw === "") return null;
  const value = key === "autoCommitOnCompact" ? raw === "true" ? true : raw === "false" ? false : undefined
    : /^\d+$/.test(raw) ? Number(raw) : undefined;
  return validScalar(key, value) ? value : undefined;
}
export function invalidDraftKeys(draft: CommitDraft): CommitKey[] {
  return COMMIT_KEYS.filter(key => draftValue(key, draft[key]) === undefined);
}
export function draftValues(draft: CommitDraft): CommitValues | null {
  const values: Record<string, number | boolean | null> = {};
  for (const key of COMMIT_KEYS) {
    const value = draftValue(key, draft[key]);
    if (value === undefined) return null;
    values[key] = value;
  }
  return values as unknown as CommitValues;
}
