/** Read display names for the report from the host's session services. The
 * official memory plugin keys OpenViking sessions as `dsh-<DSH session id>`.
 * Titles are optional display data: a host without the services or a session
 * without a title yields no entry, never an ID masquerading as a name. */

interface SessionQueryLike {
  listSessions?: () => Promise<unknown>;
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

/** OpenViking prefixes DSH IDs with `dsh-`; only those sessions can resolve
 * a DSH title. The reverse mapping is intentionally conservative: normalized
 * IDs with escape suffixes are not guessed, they simply show as untitled. */
export function workProofDshSessionId(sessionId: string): string | undefined {
  if (!sessionId.startsWith("dsh-")) return undefined;
  const id = sessionId.slice("dsh-".length);
  return id === "" ? undefined : id;
}

function titleFromSnapshot(snapshot: unknown): string | null {
  if (!isObject(snapshot) || snapshot.error !== undefined || !isObject(snapshot.values)) return null;
  const value = snapshot.values.title;
  if (typeof value !== "string") return null;
  const title = value.trim();
  return title === "" ? null : title;
}

/** Resolve whichever requested sessions have a client-visible DSH title.
 * Cold sessions use the zero-I/O projection cache; live sessions read their
 * current projection. Any service failure leaves only the affected title
 * missing, so counts and other titles still render. */
export async function resolveWorkProofSessionTitles(
  sessionIds: readonly string[],
  services: WorkProofTitleServices,
): Promise<Map<string, string>> {
  const titles = new Map<string, string>();
  const listSessions = services.sessionQuery?.listSessions;
  if (typeof listSessions !== "function") return titles;

  const wanted = new Map<string, string>();
  for (const sessionId of sessionIds) {
    const dshId = workProofDshSessionId(sessionId);
    if (dshId !== undefined) wanted.set(dshId, sessionId);
  }
  if (wanted.size === 0) return titles;

  let listed: unknown;
  try {
    listed = await listSessions.call(services.sessionQuery);
  } catch {
    return titles;
  }
  if (!Array.isArray(listed)) return titles;

  const projections = services.sessionProjections;
  for (const record of listed) {
    if (!isObject(record) || !isObject(record.header)) continue;
    const header = record.header;
    if (typeof header.id !== "string") continue;
    const sessionId = wanted.get(header.id);
    if (sessionId === undefined) continue;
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
