/** Read display names for native DSH session ids from local host services.
 * Titles are optional display data: a host without the services or a session
 * without a title yields no entry, never an ID masquerading as a name. */

interface SessionQueryLike {
  listSessions?: (signal?: AbortSignal) => Promise<unknown>;
  readTitleSnapshots?: (sessionIds: readonly string[], signal?: AbortSignal) => Promise<unknown>;
}

interface SessionProjectionsLike {
  getProjections?: (session: unknown, keys: readonly string[]) => unknown;
  getProjectionsFromCache?: (
    header: unknown,
    keys: readonly string[],
    options?: { acceptLowerFormatVersion?: boolean },
  ) => unknown;
}

interface SessionsLike {
  get?: (sessionId: string) => unknown;
}

export interface WorkProofTitleServices {
  sessionQuery?: SessionQueryLike;
  sessionProjections?: SessionProjectionsLike;
  sessions?: SessionsLike;
}

interface ReflectingHost {
  reflect?: { get?: (name: string, strict?: boolean) => unknown };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function titleFromSnapshot(snapshot: unknown): string | null {
  if (!isObject(snapshot) || snapshot.error !== undefined || !isObject(snapshot.values)) return null;
  const value = snapshot.values.title;
  if (typeof value !== "string") return null;
  const title = value.trim();
  return title === "" ? null : title;
}

function titleFromSnapshotText(snapshot: unknown): string | null {
  if (!isObject(snapshot) || typeof snapshot.title !== "string") return null;
  const title = snapshot.title.trim();
  return title === "" ? null : title;
}

function abortError(): Error {
  return new Error("work-proof title lookup timed out or was cancelled");
}

function withinSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    void promise.catch(() => undefined);
    return Promise.reject(abortError());
  }
  return new Promise<T>((resolve, reject) => {
    const abort = (): void => reject(abortError());
    signal.addEventListener("abort", abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

/** Resolve whichever requested sessions have a client-visible DSH title.
 * Cold sessions use the zero-I/O projection cache; live sessions read their
 * current projection. Any service failure leaves only the affected title
 * missing, so counts and other titles still render. */
export async function resolveWorkProofSessionTitles(
  sessionIds: readonly string[],
  services: WorkProofTitleServices,
  options: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<Map<string, string>> {
  const titles = new Map<string, string>();
  const listSessions = services.sessionQuery?.listSessions;
  if (typeof listSessions !== "function") return titles;
  const timeout = AbortSignal.timeout(Math.max(1, options.timeoutMs ?? 2_000));
  const signal = options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout]);
  if (signal.aborted) return titles;

  const wanted = new Set(sessionIds);
  if (wanted.size === 0) return titles;

  let listed: unknown;
  try {
    listed = await withinSignal(Promise.resolve(listSessions.call(services.sessionQuery, signal)), signal);
  } catch {
    return titles;
  }
  if (!Array.isArray(listed)) return titles;

  const projections = services.sessionProjections;
  for (const record of listed) {
    if (!isObject(record) || !isObject(record.header)) continue;
    const header = record.header;
    if (typeof header.id !== "string") continue;
    const sessionId = header.id;
    if (!wanted.has(sessionId)) continue;
    try {
      let snapshot: unknown;
      const live = services.sessions?.get?.(header.id);
      if (live !== undefined && typeof projections?.getProjections === "function") {
        snapshot = projections.getProjections(live, ["title"]);
      }
      let title = titleFromSnapshot(snapshot);
      if (title === null && typeof projections?.getProjectionsFromCache === "function") {
        snapshot = projections.getProjectionsFromCache(header, ["title"], { acceptLowerFormatVersion: true });
        title = titleFromSnapshot(snapshot);
      }
      if (title !== null) titles.set(sessionId, title);
    } catch {
      // One broken title projection must not discard other names or counts.
    }
  }
  // A cold cache miss is not proof that the session has no title. Newer hosts
  // expose an authoritative, bounded title read over the logical session log.
  const missing = [...wanted].filter(sessionId => !titles.has(sessionId));
  const readTitles = services.sessionQuery?.readTitleSnapshots;
  if (missing.length > 0 && typeof readTitles === "function" && !signal.aborted) {
    try {
      const results = await withinSignal(
        Promise.resolve(readTitles.call(services.sessionQuery, missing, signal)),
        signal,
      );
      if (Array.isArray(results)) {
        const requested = new Set(missing);
        for (const result of results) {
          if (!isObject(result) || result.status !== "fulfilled" || typeof result.sessionId !== "string") continue;
          const sessionId = result.sessionId;
          if (!requested.has(sessionId) || !isObject(result.value)) continue;
          const title = titleFromSnapshotText(result.value.title);
          if (title !== null) titles.set(sessionId, title);
        }
      }
    } catch {
      // The name stays unknown; never fetch an OpenViking archive.
    }
  }
  return titles;
}

/** Optional Cordis reflection lookup: none of these services is a hard
 * dependency, and older hosts simply leave their names untitled. */
export function workProofTitleServicesOf(host: ReflectingHost): WorkProofTitleServices {
  const reflected = <T>(name: string): T | undefined => {
    try {
      return host.reflect?.get?.(name, false) as T | undefined;
    } catch {
      return undefined;
    }
  };
  return {
    sessionQuery: reflected<SessionQueryLike>("sessionQuery"),
    sessionProjections: reflected<SessionProjectionsLike>("sessionProjections"),
    sessions: reflected<SessionsLike>("sessions"),
  };
}
