import {
  DEFAULT_RESTRICTED_SESSION_DEFAULTS, resolveMemoryAdmission,
  type MemoryAdmission, type MemoryMode, type RestrictedSessionDefaults,
} from "./session-admission.js";

export interface AdmissionSession {
  readonly id?: string;
  readonly header?: { readonly origin?: string; readonly parentSession?: string };
}

interface InputMessage {
  readonly id?: string;
  readonly source?: { readonly kind?: string };
}

interface SessionState {
  origin?: string;
  parent?: string;
  requested?: MemoryMode;
  automation: boolean;
  turn?: number;
  origins: Map<string, boolean>;
  queues: { "next-turn": string[]; "next-step": string[] };
  claimed: Set<string>;
  released?: boolean;
}

/** A session mode is already durable, but the runtime table could not be
 * re-read to prove it. Reporting this as a rejected save would hide the write;
 * callers keep their fail-closed latch and the message says so explicitly. */
export class SessionModeRuntimeUnconfirmedError extends Error {
  constructor(cause: unknown) {
    super(
      "Session mode was saved, but the runtime admission state could not be confirmed; "
      + "the manager keeps enforcing fail-closed off admission until the preferences file can be read again",
      { cause },
    );
    this.name = "SessionModeRuntimeUnconfirmedError";
  }
}

/** Re-read the durable mode table after a successful save. A read failure
 * leaves the runtime state unknown; it does not mean the save failed. */
export function reloadSessionModesAfterSave<T>(reload: () => T): T {
  try {
    return reload();
  } catch (error) {
    throw new SessionModeRuntimeUnconfirmedError(error);
  }
}

/** Only manager-owned derived state. The event log owns the source facts;
 * message identifiers are used to associate facts, never to guess a purpose. */
export class SessionAdmissionRegistry {
  private readonly states = new Map<string, SessionState>();
  private readonly steps = new Map<string, MemoryAdmission>();

  constructor(
    private readonly enabled: (id: string) => boolean = () => true,
    private readonly selected: (id: string) => MemoryMode | undefined = () => undefined,
    private readonly fallback: () => MemoryAdmission | undefined = () => undefined,
    private readonly restricted: () => RestrictedSessionDefaults = () => DEFAULT_RESTRICTED_SESSION_DEFAULTS,
    // Official 1.0.8 inherits the strictest policy along every parentSession,
    // including forks whose origin is not "subagent". When its policy service
    // is active the manager follows the same inheritance so the UI and the
    // enforced policy cannot disagree; older versions keep the subagent-only
    // lineage rule.
    private readonly inheritAcrossParentSessions: () => boolean = () => false,
  ) {}

  private state(id: string): SessionState {
    let value = this.states.get(id);
    if (!value) {
      value = { automation: false, origins: new Map(), queues: { "next-turn": [], "next-step": [] }, claimed: new Set() };
      this.states.set(id, value);
    }
    return value;
  }

  observeSession(session: AdmissionSession): void {
    if (!session.id) return;
    const state = this.state(session.id);
    state.released = false;
    if (session.header) {
      state.origin = session.header.origin;
      state.parent = session.header.parentSession;
    }
  }

  restoreSession(session: AdmissionSession, events: readonly { type?: string; data?: unknown }[]): void {
    this.observeSession(session);
    if (session.id) for (const event of events) this.observeEvent(session.id, event);
  }

  observeSplice(
    id: string, placement: unknown, inserted: readonly InputMessage[],
    mutation?: { start?: number; removedCount?: number; outcome?: string },
  ): void {
    // Source and original placement are producer-owned facts. A next-step
    // schedule notice is not a scheduled task.
    if (placement !== "next-turn" && placement !== "next-step") return;
    const state = this.state(id);
    const queue = state.queues[placement];
    const start = mutation?.start ?? queue.length;
    const removed = queue.splice(start, mutation?.removedCount ?? 0, ...inserted.flatMap(message => message.id ? [message.id] : []));
    for (const id of removed) {
      if (mutation?.outcome !== "canceled") {
        state.claimed.add(id);
        if (state.origins.get(id)) state.automation = true;
      }
    }
    for (const message of inserted) {
      if (!message.id) continue;
      state.claimed.delete(message.id);
      if (!state.origins.has(message.id)) state.origins.set(message.id, placement === "next-turn" && message.source?.kind === "schedule");
    }
    this.prune(state);
  }

  private prune(state: SessionState): void {
    const retained = new Set([...state.queues["next-turn"], ...state.queues["next-step"], ...state.claimed]);
    for (const id of state.origins.keys()) if (!retained.has(id)) state.origins.delete(id);
  }

  observeEvent(id: string, event: { type?: string; data?: unknown }): void {
    const state = this.state(id);
    const data = event.data as { target?: unknown; inserted?: InputMessage[]; start?: number; removedCount?: number; outcome?: string; turn?: number; id?: string; reason?: { kind?: string } } | undefined;
    if (event.type === "agent/inbox/spliced" && Array.isArray(data?.inserted)) {
      this.observeSplice(id, data.target, data.inserted, data);
    } else if (event.type === "turn/start" && typeof data?.turn === "number") {
      state.turn = data.turn;
      state.automation = false;
    } else if (event.type === "user/message" && data?.id && state.origins.get(data.id)) {
      state.automation = true;
    } else if (event.type === "turn/end") {
      if (data?.reason?.kind !== "interrupted") state.claimed.clear();
      this.prune(state);
    }
  }

  beginStep(id: string, messages: readonly InputMessage[] = [], turn?: number): MemoryAdmission {
    const state = this.state(id);
    const task = messages.some(message => Boolean(message.id && state.origins.get(message.id)));
    // Only a new turn can lift the task restriction. A notice or steer inside
    // that turn must not make later assistant/tool captures writable.
    if (turn !== undefined) {
      state.automation = state.turn === turn ? state.automation || task : task;
      state.turn = turn;
    } else if (messages.length) state.automation = task;
    const decision = this.live(id);
    this.steps.set(id, decision);
    return decision;
  }

  live(id: string, subagent = false): MemoryAdmission {
    return this.resolve(id, subagent);
  }

  private resolve(id: string, subagent: boolean): MemoryAdmission {
    const state = this.states.get(id);
    const policy = resolveMemoryAdmission({
      enabled: this.enabled(id),
      requestedMode: state?.requested ?? this.selected(id),
      origin: subagent ? "subagent" : state?.origin,
      parentMode: this.parentIsOff(id, subagent) ? "off" : undefined,
      inheritParentOff: this.inheritAcrossParentSessions(),
      automation: state?.automation,
    }, this.restricted());
    const fallback = this.fallback();
    return fallback && policy.mode !== "off" ? fallback : policy;
  }

  private parentIsOff(id: string, subagent: boolean): boolean {
    const visited = new Set<string>();
    let current = this.states.get(id);
    let currentId = id;
    const official = this.inheritAcrossParentSessions();
    const defaults = official ? this.restricted() : undefined;
    const inherits = () => subagent || current?.origin === "subagent" || official;
    while (current && inherits() && current.parent) {
      if (visited.has(currentId)) return true;
      visited.add(currentId);
      const parent = current.parent;
      const parentState = this.states.get(parent);
      if (official) {
        const own = resolveMemoryAdmission({
          enabled: this.enabled(parent),
          requestedMode: parentState?.requested ?? this.selected(parent),
          origin: parentState?.origin,
          automation: parentState?.automation,
        }, defaults);
        // Explicit user/lineage off is live immediately. Defaults only count
        // when the ancestor's live and current-step decisions agree, matching
        // the official resolver's conservative snapshot handling.
        if (own.reason === "user" || own.reason === "parent-task") return true;
        const step = this.steps.get(parent);
        if (own.mode === "off" && (!step || step.mode === "off")) return true;
      } else if (!this.enabled(parent) || (parentState?.requested ?? this.selected(parent)) === "off") return true;
      currentId = parent;
      current = parentState;
      subagent = false;
    }
    return false;
  }

  forEvent(id: string, event: string, subagent = false): MemoryAdmission {
    const live = this.live(id, subagent);
    if (event === "agent/created" || event === "session/dispose") return live;
    const step = this.steps.get(id);
    // The authoritative flow payload can identify a subagent after the step was
    // computed from a session header that did not say so. A parent's off (also
    // inherited by forks under the official 1.0.8 policy service) must likewise
    // tighten an already-admitted step because the official store propagates
    // it independently of this manager's snapshot. Tighten toward off and never
    // the other way: a snapshot taken without that fact must not outvote a user
    // who closed subagents or a parent, while a live answer must not reopen a
    // closed step either.
    // `live.reason` is a first-cause category: an explicit off on the fork
    // itself reports "user" even when a parent is also off, so asking whether
    // the parent chain is closed must be independent of that reason.
    const closedParent = this.parentIsOff(id, subagent || this.states.get(id)?.origin === "subagent");
    const lateSubagent = subagent && this.states.get(id)?.origin !== "subagent";
    const lateDefaultOff = lateSubagent && this.restricted().subagent === "off"
      && (this.states.get(id)?.requested ?? this.selected(id)) !== "off" && this.enabled(id);
    const tightenedByLineage = closedParent || lateDefaultOff;
    if (step && tightenedByLineage && step.mode !== "off" && live.mode === "off") return live;
    return step ?? live;
  }

  setMode(id: string, mode: MemoryMode): void {
    this.state(id).requested = mode;
  }

  endStep(id: string): void { this.steps.delete(id); }
  private hasLiveChild(id: string, visited = new Set<string>()): boolean {
    if (visited.has(id)) return false;
    visited.add(id);
    const inherits = this.inheritAcrossParentSessions();
    for (const [childId, child] of this.states) {
      if (child.parent !== id) continue;
      if ((child.origin === "subagent" || inherits) && (!child.released || this.hasLiveChild(childId, visited))) return true;
    }
    return false;
  }

  forget(id: string): void {
    this.steps.delete(id);
    const state = this.states.get(id);
    if (state) {
      state.released = true;
      state.origins.clear();
      state.claimed.clear();
      state.queues = { "next-step": [], "next-turn": [] };
      state.automation = false;
    }
    // Keep only the tiny lineage/explicit mode needed by live descendants;
    // release even malformed cycles once no active descendant remains.
    for (const [key, value] of this.states) if (value.released && !this.hasLiveChild(key)) this.states.delete(key);
  }
  get retainedSessionCount(): number { return this.states.size; }
  clear(): void { this.steps.clear(); this.states.clear(); }
}
