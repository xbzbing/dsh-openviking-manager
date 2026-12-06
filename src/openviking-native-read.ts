import { randomUUID } from "node:crypto";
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
}

export interface NativeReadOptions {
  host: NativeReadHost;
  originalRead: NativeReadHost["read"];
  runStage(host: NativeReadHost, event: string, payload: Payload, options: { cfg: Payload }): Promise<Payload>;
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
  marker: string;
  profilePending: boolean;
  generation: number;
}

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
 * The caller must destroy this reader on fiber reload/identity change and
 * expose reload-pending when external configuration revisions differ. */
export function createNativeOpenVikingReader(options: NativeReadOptions) {
  let disposed = false;
  const snapshots = new WeakMap<NativeReadAgent, Snapshot>();
  const env = Object.freeze({ ...process.env });
  const readBase = options.originalRead.bind(options.host);
  const lifetime = new AbortController();
  const unavailable = (reason: Extract<NativeReadResult, { kind: "unavailable" }>["reason"]): NativeReadResult => ({ kind: "unavailable", reason });
  return {
    async read(event: string, agent: NativeReadAgent, request: NativeReadRequest = {}): Promise<NativeReadResult> {
      if (disposed) return unavailable("disposed");
      if (event !== "agent/created" && event !== "agent/pre-step") return unavailable("unsupported-event");
      if (request.signal?.aborted || request.isCurrent?.() === false) return unavailable("cancelled");
      let state: Snapshot;
      try {
        const input = options.getInput(agent);
        if (!object(input)) return unavailable("input-unavailable");
        const cwd = agent.session.header.cwd || process.cwd();
        const cached = snapshots.get(agent);
        if (cached && (cached.cwd !== cwd || !isDeepStrictEqual(input, cached.input))) return unavailable("config-changed");
        if (cached) state = cached;
        else {
          const frozen = freezeInput(structuredClone(input));
          const cfg = options.resolveConfig(frozen, env, cwd);
          if (!object(cfg)) return unavailable("input-unavailable");
          // Never mutate a resolver result (or anything on the global host).
          state = { input: frozen, cwd, cfg: Object.freeze({ ...cfg, autoCapture: false, syncTurns: false }), marker: randomUUID(), profilePending: true, generation: 0 };
          snapshots.set(agent, state);
        }
      } catch { return unavailable("input-unavailable"); }
      const prompt = event === "agent/pre-step" ? taskText(request.messages) || undefined : undefined;
      if (event === "agent/pre-step" && !prompt && !state.profilePending) return { kind: "ready" };
      const generation = ++state.generation;
      const marker = state.marker;
      const refreshProfile = state.profilePending;
      const eventId = randomUUID();
      const stageEvent = event === "agent/pre-step" && !prompt ? "agent/created" : event;
      const payload: Payload = {
        session_id: agent.session.id, cwd: state.cwd, subagent: agent.session.header.origin === "subagent",
        resumed: request.source, idle: agent.status === "idle", prompt, messages: request.messages, agent, signal: request.signal,
      };
      const host: NativeReadHost = { ...options.host, read: (name, data, extra) => {
        const read = readBase(name, data, extra);
        // Internal native context only; actual payload/message sources survive.
        if (name === "agent/created" && ((event === "agent/pre-step" && state.profilePending) || request.source === "compact")) return { ...read, resumed: "compact" };
        // A unique native invocation id prevents a discarded same-query read
        // from being suppressed before profileStale can consume its revision.
        // A delivered pure profile needs no forced refresh on the first task.
        // Preserve official read metadata until invalidation/failure/discard
        // makes the manager's opaque revision pending again.
        return name === "agent/pre-step" ? { ...read, ...(refreshProfile ? { compaction: marker } : {}), eventId } : read;
      } };
      // Cancellation stops delivery, not the already issued read or native
      // hook-state writes. A fresh opaque revision repairs a discarded profile.
      const stale = (): NativeReadResult | undefined => {
        if (disposed) return unavailable("disposed");
        if (request.signal?.aborted || generation !== state.generation || request.isCurrent?.() === false) return unavailable("cancelled");
        try {
          if ((agent.session.header.cwd || process.cwd()) !== state.cwd
            || !isDeepStrictEqual(options.getInput(agent), state.input)) return unavailable("config-changed");
        } catch { return unavailable("input-unavailable"); }
        return undefined;
      };
      const signal = request.signal ? AbortSignal.any([request.signal, lifetime.signal]) : lifetime.signal;
      let onAbort: () => void = () => {};
      const interrupted = new Promise<NativeReadResult>(resolve => {
        onAbort = () => { state.marker = randomUUID(); state.profilePending = true; resolve(unavailable(disposed ? "disposed" : "cancelled")); };
        signal.addEventListener("abort", onAbort, { once: true });
      });
      const pending = (async (): Promise<NativeReadResult> => {
        try {
          let profile: string | undefined;
          let output: Payload;
          if (stageEvent === "agent/created") {
            const read = host.read(stageEvent, payload);
            // The pure helper must retain the runStage admission boundary.
            // Bypass matching/normalization stays in the official module.
            if (read.skip || state.cfg.enabled === false || state.cfg.configured === false
              || (read.child && state.cfg.skipSubagentSessions)
              || (payload.subagent && state.cfg.skipSubagentSessions)
              || options.shouldBypassAgent(state.cfg, { session_id: read.sessionId || payload.session_id, cwd: state.cwd })) return unavailable("disabled");
            if (event === "agent/created" && read.defer) return { kind: "ready" };
            const ctx: Payload = {
              host, event: stageEvent, stage: "start", payload, read, cfg: state.cfg, cwd: state.cwd,
              sessionId: read.session || read.sessionId,
              fetchJSON: options.makeAgentFetchJSON(state.cfg, state.cwd).fetchJSON,
              log: () => {}, logError: () => {},
            };
            // The official pure profile path has no shared pending replay and
            // gives direct success evidence, unlike a mixed archive/recall
            // message. Never parse untrusted context to infer profile success.
            profile = await options.profileBlock(ctx);
            let archive = "";
            if (state.cfg.resumeArchiveInject) {
              if (!options.archiveBlock) return unavailable("read-failed");
              archive = await options.archiveBlock(ctx, Math.floor((Number(state.cfg.sessionStartMaxBytes) || 0) / 2));
            }
            output = { context: [profile, archive].filter(Boolean).join("\n\n") };
          } else output = await options.runStage(host, stageEvent, payload, { cfg: state.cfg });
          const rejection = stale();
          if (rejection) { state.marker = randomUUID(); state.profilePending = true; return rejection; }
          const message = options.host.emit(event, output, payload);
          // Neither a recall nor an archive message acknowledges a profile.
          if (message != null && profile) state.profilePending = false;
          return message == null ? { kind: "ready" } : { kind: "ready", message };
        } catch {
          state.marker = randomUUID();
          state.profilePending = true;
          return stale() || unavailable("read-failed");
        }
      })();
      try { return await Promise.race([pending, interrupted]); }
      finally { signal.removeEventListener("abort", onAbort); }
    },
    invalidateProfile(agent: NativeReadAgent): void {
      const state = snapshots.get(agent);
      if (state) { state.marker = randomUUID(); state.profilePending = true; state.generation += 1; }
    },
    dispose(): void { disposed = true; lifetime.abort(); },
  };
}
