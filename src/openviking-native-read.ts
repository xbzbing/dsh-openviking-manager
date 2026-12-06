import { isDeepStrictEqual } from "node:util";

export interface NativeReadAgent {
  session: { id: string; header: { cwd?: string; origin?: string } };
  status: string;
  ctx?: unknown;
}

type Payload = Record<string, unknown>;
export interface NativeReadHost {
  read(event: string, payload: Payload, extra?: unknown): Payload;
  emit(event: string, output: Payload, payload?: Payload): unknown;
  compress?(cfg: Payload, log: (...args: unknown[]) => void, ctx: Payload): unknown | Promise<unknown>;
}

export interface NativeReadOptions {
  host: NativeReadHost;
  originalRead: NativeReadHost["read"];
  recallDetailsForPrompt(fetchJSON: unknown, cfg: Payload, prompt: string, cwd: string,
    log: (...args: unknown[]) => void, options: { sessionId: unknown; runCompressor: unknown }): Promise<Payload>;
  resolveConfig(input: Payload, env: NodeJS.ProcessEnv, cwd: string): Payload;
  getInput(agent: NativeReadAgent): unknown | undefined;
  profileBlock(ctx: Payload): Promise<string>;
  makeAgentFetchJSON(cfg: Payload, cwd: string): { fetchJSON: unknown };
  archiveBlock?(ctx: Payload, maxBytes: number, owed?: boolean): Promise<string>;
  shouldBypassAgent(cfg: Payload, input: Payload): boolean;
}

export interface NativeReadRequest {
  /** Caller-proven task-query messages only. In particular, schedule source
   * alone cannot distinguish a claimed task from a next-step management notice. */
  messages?: readonly unknown[];
  source?: unknown;
  signal?: AbortSignal;
  isCurrent?: () => boolean;
}

export type NativeReadResult =
  | { kind: "ready"; message?: unknown }
  | { kind: "unavailable"; reason: "input-unavailable" | "unsupported-event" | "disposed" | "cancelled" | "read-failed" | "config-changed" | "disabled" };

interface Snapshot {
  input: Payload;
  cwd: string;
  cfg: Payload;
  profilePending: boolean;
  generation: number;
  failure?: Extract<NativeReadResult, { kind: "unavailable" }>["reason"];
  recall?: { prompt: string; block: string };
}

const MAX_CACHED_RECALL_BYTES = 256 * 1024;

function freezeInput(value: Payload): Payload {
  for (const child of Object.values(value)) {
    if (child && typeof child === "object") freezeInput(child as Payload);
  }
  return Object.freeze(value);
}

const object = (value: unknown): value is Payload => Boolean(value) && typeof value === "object" && !Array.isArray(value);

/** This is task text, not a synthetic human message. Preserve the actual batch
 * and its sources; never feed injected contexts or arbitrary payload fields to
 * the official native recall query. The caller must first filter the batch by
 * verified task provenance; a permitted source kind alone is not proof. */
function taskText(messages: readonly unknown[] = []): string {
  const parts: string[] = [];
  for (const message of messages) {
    if (!object(message) || message.role !== "user" || !object(message.source)) continue;
    if (!["user", "agent-message", "schedule"].includes(String(message.source.kind))) continue;
    if (!Array.isArray(message.content)) continue;
    const text = message.content.filter(block => object(block) && block.type === "text" && typeof block.text === "string")
      .map(block => block.text).join("\n").trim();
    if (text) parts.push(text);
  }
  return parts.join("\n\n").trim();
}

/** Internal, caller-verified official modules only; never a model-facing API.
 * This owns a first-read snapshot, NOT the official plugin's private configFor
 * cache. Input/env are frozen; file/workspace layers resolve once per agent.
 * Fiber changes destroy the reader. A cwd/input revision rejects the previous
 * completion and the next invocation resolves a fresh snapshot for that agent. */
export function createNativeOpenVikingReader(options: NativeReadOptions) {
  let disposed = false;
  const snapshots = new WeakMap<NativeReadAgent, Snapshot>();
  const env = Object.freeze({ ...process.env });
  const readBase = options.originalRead.bind(options.host);
  const lifetime = new AbortController();
  const unavailable = (reason: Extract<NativeReadResult, { kind: "unavailable" }>["reason"]): NativeReadResult => ({ kind: "unavailable", reason });
  const currentInput = (agent: NativeReadAgent) => {
    const input = options.getInput(agent);
    return object(input) ? input : undefined;
  };
  const changed = (agent: NativeReadAgent, state: Snapshot, input: Payload | undefined) =>
    state.cwd !== (agent.session.header.cwd || process.cwd()) || !isDeepStrictEqual(input, state.input);
  const disabled = (cfg: Payload, read: Payload, payload: Payload) => read.skip || cfg.enabled === false || cfg.configured === false
    || ((read.child || payload.subagent) && cfg.skipSubagentSessions)
    || options.shouldBypassAgent(cfg, { session_id: read.sessionId || payload.session_id, cwd: payload.cwd });
  return {
    /** Pure capability inspection: never resolve files or issue a read on GET. */
    status(agent: NativeReadAgent): NativeReadResult {
      if (disposed) return unavailable("disposed");
      try {
        const input = currentInput(agent);
        if (!input) return unavailable("input-unavailable");
        const state = snapshots.get(agent);
        if (!state) return { kind: "ready" };
        if (changed(agent, state, input)) return unavailable("config-changed");
        return state.failure ? unavailable(state.failure) : { kind: "ready" };
      } catch { return unavailable("input-unavailable"); }
    },
    async read(event: string, agent: NativeReadAgent, request: NativeReadRequest = {}): Promise<NativeReadResult> {
      if (disposed) return unavailable("disposed");
      if (event !== "agent/created" && event !== "agent/pre-step") return unavailable("unsupported-event");
      if (request.signal?.aborted || request.isCurrent?.() === false) return unavailable("cancelled");
      let state: Snapshot;
      try {
        const input = currentInput(agent);
        if (!input) return unavailable("input-unavailable");
        const cwd = agent.session.header.cwd || process.cwd();
        const cached = snapshots.get(agent);
        if (cached && !changed(agent, cached, input)) state = cached;
        else {
          if (cached) cached.generation += 1;
          const frozen = freezeInput(structuredClone(input));
          const cfg = options.resolveConfig(frozen, env, cwd);
          if (!object(cfg)) return unavailable("input-unavailable");
          // Never mutate a resolver result (or anything on the global host).
          state = { input: frozen, cwd, cfg: Object.freeze({ ...cfg, autoCapture: false, syncTurns: false }), profilePending: true, generation: 0 };
          snapshots.set(agent, state);
        }
      } catch { return unavailable("input-unavailable"); }
      const prompt = event === "agent/pre-step" ? taskText(request.messages) || undefined : undefined;
      if (prompt && state.recall?.prompt !== prompt) state.recall = undefined;
      if (event === "agent/pre-step" && !prompt && !state.profilePending) return { kind: "ready" };
      const generation = ++state.generation;
      const refreshProfile = state.profilePending;
      const ownsSnapshot = () => snapshots.get(agent) === state && generation === state.generation;
      const payload: Payload = {
        session_id: agent.session.id, cwd: state.cwd, subagent: agent.session.header.origin === "subagent",
        resumed: request.source, idle: agent.status === "idle", prompt, messages: request.messages, agent, signal: request.signal,
      };
      const host: NativeReadHost = { ...options.host, read: readBase };
      // Cancellation stops delivery, not already issued reads. The pending
      // profile is acknowledged only by its pure helper's delivered result.
      const stale = (): NativeReadResult | undefined => {
        if (disposed) return unavailable("disposed");
        if (request.signal?.aborted || generation !== state.generation || request.isCurrent?.() === false) return unavailable("cancelled");
        try {
          if (snapshots.get(agent) !== state || changed(agent, state, currentInput(agent))) return unavailable("config-changed");
        } catch { return unavailable("input-unavailable"); }
        return undefined;
      };
      const rejected = () => {
        const result = stale();
        if (result && ownsSnapshot()) state.profilePending = true;
        return result;
      };
      const signal = request.signal ? AbortSignal.any([request.signal, lifetime.signal]) : lifetime.signal;
      let onAbort: () => void = () => {};
      const interrupted = new Promise<NativeReadResult>(resolve => {
        onAbort = () => { if (ownsSnapshot()) state.profilePending = true; resolve(unavailable(disposed ? "disposed" : "cancelled")); };
        signal.addEventListener("abort", onAbort, { once: true });
      });
      const pending = (async (): Promise<NativeReadResult> => {
        try {
          const read = host.read(event, payload);
          if (disabled(state.cfg, read, payload)) { state.failure = "disabled"; return unavailable("disabled"); }
          if (event === "agent/created" && read.defer) return { kind: "ready" };
          const log = () => {};
          const ctx: Payload = {
            host, event, stage: event === "agent/created" ? "start" : "prompt", payload, read, cfg: state.cfg, cwd: state.cwd,
            sessionId: read.session || read.sessionId,
            fetchJSON: options.makeAgentFetchJSON(state.cfg, state.cwd).fetchJSON,
            log, logError: log,
          };
          const profile = refreshProfile ? await options.profileBlock(ctx) : "";
          let rejection = rejected();
          if (rejection) return rejection;
          let archive = "";
          if (refreshProfile && state.cfg.resumeArchiveInject) {
            if (!options.archiveBlock) { state.failure = "read-failed"; return unavailable("read-failed"); }
            archive = await options.archiveBlock(ctx, Math.floor((Number(state.cfg.sessionStartMaxBytes) || 0) / 2), event === "agent/pre-step");
            rejection = rejected();
            if (rejection) return rejection;
          }
          let recall: Payload | undefined;
          if (prompt && state.recall?.prompt === prompt) recall = { block: state.recall.block };
          else if (prompt) {
            const runCompressor = await host.compress?.(state.cfg, log, ctx);
            rejection = rejected();
            if (rejection) return rejection;
            recall = await options.recallDetailsForPrompt(ctx.fetchJSON, state.cfg, prompt, state.cwd, log, { sessionId: ctx.sessionId, runCompressor });
          }
          const output = { context: [profile, archive, recall?.block].filter(Boolean).join("\n\n") };
          rejection = rejected();
          if (rejection) return rejection;
          const message = options.host.emit(event, output, payload);
          // Neither a recall nor an archive message acknowledges a profile.
          if (message != null && profile) state.profilePending = false;
          // Preserve native same-query reuse, but retain only one delivered
          // result within a fixed byte budget. No official cache is consumed.
          if (message != null && prompt && typeof recall?.block === "string" && recall.block) {
            state.recall = Buffer.byteLength(prompt) + Buffer.byteLength(recall.block) <= MAX_CACHED_RECALL_BYTES
              ? { prompt, block: recall.block } : undefined;
          }
          state.failure = undefined;
          return message == null ? { kind: "ready" } : { kind: "ready", message };
        } catch {
          if (ownsSnapshot()) { state.profilePending = true; state.failure = "read-failed"; }
          return stale() || unavailable("read-failed");
        }
      })();
      try { return await Promise.race([pending, interrupted]); }
      finally { signal.removeEventListener("abort", onAbort); }
    },
    invalidateProfile(agent: NativeReadAgent): void {
      const state = snapshots.get(agent);
      if (state) { state.profilePending = true; state.generation += 1; }
    },
    dispose(): void { disposed = true; lifetime.abort(); },
  };
}
