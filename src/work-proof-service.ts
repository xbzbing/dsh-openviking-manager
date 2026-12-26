import type { ActivityRange, ActivitySnapshot, ActivityView } from "./activity-types.js";
import { buildWorkProofReport } from "./work-proof-report.js";
import { resolveWorkProofSessionTitles, type WorkProofTitleServices } from "./work-proof-titles.js";

export interface WorkProofOptions {
  store?: { snapshot(): ActivitySnapshot };
  now?: () => Date;
  timeoutMs?: number;
  titleServices?: () => WorkProofTitleServices;
}

export async function buildWorkProofView(
  options: WorkProofOptions, request: { page: number; range: ActivityRange; signal: AbortSignal },
): Promise<ActivityView> {
  const now = options.now?.() ?? new Date();
  let snapshot: ActivitySnapshot | undefined;
  try { snapshot = options.store?.snapshot(); } catch { /* A snapshot failure is never a confirmed zero. */ }
  const view = buildWorkProofReport(snapshot ?? {
    health: "unreadable", since: now.toISOString(), slot: "runtime", days: [], recent: [],
    capabilities: { capture: false, recall: false, commit: false, skip: false },
  }, now, request.range, request.page);
  if (!options.titleServices || !view.sessions.length || request.signal.aborted) return view;
  try {
    const titles = await resolveWorkProofSessionTitles(view.sessions.map(session => session.sessionId), options.titleServices(), {
      signal: request.signal, timeoutMs: options.timeoutMs ?? 2_000,
    });
    for (const session of view.sessions) session.title = titles.get(session.sessionId) ?? null;
  } catch { /* Titles are optional; keep all local counts. */ }
  return view;
}
