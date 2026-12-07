import type { Context } from "@deepseek-ai/cordis";
import type { WebRoute } from "@deepseek-ai/dsh-host-webserver";
import { makeManagerRoutes } from "./manager-api.js";
import {
  beginOpenVikingStep,
  endOpenVikingStep,
  isOpenVikingEnabledForActiveStep,
  isSessionOpenVikingEnabled,
  normalizeSessionId,
} from "./session-toggle.js";
import { stripOpenVikingInjectedMessages } from "./ov-prestep.js";
import { openVikingToolDenialReason } from "./ov-tool-guard.js";
import { installOpenVikingSessionGate, resolvedOpenVikingAdapter } from "./openviking-gate.js";
import { restartOfficialOpenViking, type RegistryLike } from "./openviking-restart.js";
import { registerSessionGateStatus } from "./session-gate-status.js";
import {
  McpToolRestriction,
  type McpToolAgent,
} from "./mcp-tool-restriction.js";
import type { McpToolsMode } from "./mcp-tool-policy.js";
import { loadUiPreferencesSync, resolveUiPreferencesPath } from "./ui-preferences.js";
import { SessionAdmissionRegistry, reloadSessionModesAfterSave, type AdmissionSession } from "./session-admission-state.js";
import type { FlowPolicy } from "./openviking-flow-gate.js";
import { createNativeOpenVikingReader, type NativeReadAgent } from "./openviking-native-read.js";
import { nativeReadBindings } from "./openviking-read-bindings.js";
import { officialConfigBinding } from "./openviking-config-bindings.js";
import { readOnlyOpenVikingToolDenial } from "./ov-read-tool-policy.js";
import { loadSessionModesSync, saveSessionMode } from "./session-mode-preferences.js";
import type { MemoryAdmission, MemoryMode } from "./session-admission.js";

export const name = "openviking-manager";
export const inject = ["webServer", "tools"];

type Decision = {
  kind: "enter" | "reject";
  messages: Array<{ id?: string; source?: { kind?: string; plugin?: string } }>;
};
type AgentLike = {
  id?: string;
  status?: string;
  inject?(message: unknown): void;
  session?: AdmissionSession & { ownEvents?(): Array<{ type?: string; data?: unknown }> };
  ctx?: { tools?: { restrict?(filter: { deny: readonly string[] }): () => void } };
};
type PublicFiber = { state?: number; config?: unknown; runtime?: unknown };
type HostContext = {
  registry?: RegistryLike;
  effect(setup: () => void | (() => void), label: string): void;
  on(
    event: "agent/pre-step",
    listener: (payload: { agent: AgentLike; messages?: Decision["messages"]; turn: number; step: number; signal?: AbortSignal }, next: () => Promise<Decision>) => Promise<Decision>,
    options: { prepend: true },
  ): () => void;
  on(
    event: "session/event",
    listener: (session: AdmissionSession, event: { type?: string; data?: unknown }) => void,
  ): () => void;
  on(event: "agent/created", listener: (payload: { agent: AgentLike; source?: string; signal?: AbortSignal }) => void | Promise<void>, options?: { prepend: true }): () => void;
  on(event: "session/created", listener: (session: AdmissionSession) => void): () => void;
  on(event: "session/disposed", listener: (session: AdmissionSession) => void): () => void;
  on(event: "internal/status", listener: (fiber: PublicFiber, oldState: number) => void): () => void;
  on(event: "internal/plugin", listener: (fiber: PublicFiber) => void): () => void;
  on(event: "agent/disposed", listener: (payload: { agent: AgentLike }) => void): () => void;
  on(event: "tools/change", listener: () => void): () => void;
  logger?: { warn?(message: string, ...args: unknown[]): void };
  webServer: { register(route: WebRoute): () => void; getOrigin(): string };
  /** The reflection layer, used to *read* a service without declaring it a hard
   * dependency. `inject` has no optional form, so a plugin that needs the
   * workspace registry to load would disappear entirely on a host that does
   * not provide one. */
  reflect?: { get?: (name: string, strict?: boolean) => unknown };
  tools: { guard(guard: (exec: { name: string; arguments?: unknown; agent?: AgentLike }) => string | undefined): () => void };
};

/** Absolute workspace directories the sidebar shows.
 *
 * Read through the reflection layer rather than `inject`: a service reached as
 * `ctx.workspaceRegistry` without being injected is not guaranteed to be
 * present, and `inject` has no optional form, so declaring it would make this
 * plugin refuse to load where it is absent. `undefined` means the host cannot
 * enumerate workspaces at all — distinct from an empty list, which is a host
 * that answered with no workspaces. The panel hides the section only for the
 * former. */
function workspacePathsOf(host: HostContext): string[] | undefined {
  try {
    // `strict: false` also reads a service whose providing fiber is not active
    // in this context. The plain `ctx.workspaceRegistry` property throws
    // without `inject`, which is what made the list look empty.
    const registry = host.reflect?.get?.("workspaceRegistry", false) as
      | { list?: () => Array<{ path?: string }> }
      | undefined;
    if (typeof registry?.list !== "function") return undefined;
    const workspaces = registry.list();
    if (!Array.isArray(workspaces)) return undefined;
    return workspaces
      .map((workspace) => (typeof workspace?.path === "string" ? workspace.path : ""))
      .filter((path) => path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path));
  } catch {
    return undefined;
  }
}

/** The origin this host is bound to, for the manager's Host fence. Loopback is
 * always accepted; this adds the LAN/TLS origin the server actually serves. A
 * reverse-proxy deployment can add its public name through
 * `DSH_OPENVIKING_MANAGER_ALLOWED_HOSTS`. */
function allowedHostsOf(host: HostContext): string[] {
  try {
    return [new URL(host.webServer.getOrigin()).host];
  } catch {
    return [];
  }
}

function agentSessionId(agent: AgentLike): string | undefined {
  return agent.id ?? agent.session?.id;
}

/** The live agent as the remember restriction sees it: one stable id plus the
 * agent-scoped tool registry. Agents without an id cannot be restricted (the
 * host always assigns one; this keeps the manager safe on older shapes). */
function rememberAgentOf(agent: AgentLike | undefined): McpToolAgent | undefined {
  if (agent === undefined) return undefined;
  const id = agentSessionId(agent);
  return id === undefined ? undefined : { id, ctx: agent.ctx };
}

/** Live agents from the host registry, read through reflection so the manager
 * does not gain a hard dependency on `agents` just to hide one tool. */
function rememberAgentsOf(host: HostContext): McpToolAgent[] {
  try {
    const registry = host.reflect?.get?.("agents", false) as { list?: () => unknown } | undefined;
    const agents = registry?.list?.();
    if (!Array.isArray(agents)) return [];
    return agents
      .map((agent) => rememberAgentOf(agent as AgentLike))
      .filter((agent): agent is McpToolAgent => agent !== undefined);
  } catch {
    return [];
  }
}

/** Mounts manager routes and a session-scoped OpenViking policy. The runtime
 * gate is installed synchronously; the later pre-step filter only defends
 * against version drift or an already-queued official injection. */
export function apply(ctx: Context): void {
  const host = ctx as unknown as HostContext;
  const preferencesPath = resolveUiPreferencesPath();
  // Read once before the admission registry exists: a malformed or missing
  // file falls back to the defaults, which keep restricted sessions read-only.
  const initialPreferences = loadUiPreferencesSync(preferencesPath);
  const restricted = { subagent: initialPreferences.subagentMode, automation: initialPreferences.automationMode };
  const configuredModes = new Map<string, MemoryMode>();
  let preferenceError = false;
  const failedPreferencePolicy: MemoryAdmission = { mode: "read-only", reason: "preferences-unavailable", canRead: true, canWrite: false };
  const admission = new SessionAdmissionRegistry(isSessionOpenVikingEnabled, id => configuredModes.get(id),
    () => preferenceError ? failedPreferencePolicy : undefined, () => restricted);
  try {
    for (const [id, mode] of Object.entries(loadSessionModesSync(preferencesPath))) configuredModes.set(id, mode);
  } catch (error) {
    // The latch is the product behaviour; the warning is the only trace a
    // damaged file leaves, since the request path answers 500 without a log.
    preferenceError = true;
    host.logger?.warn?.("openviking-manager: manager preferences are unreadable; session admission stays read-only until the file can be read", error);
  }
  const policyFor = (id: string, event: string, subagent = false): MemoryAdmission => admission.forEvent(id, event, subagent);
  // Legacy initialize/profile/recall share session creation and pending replay
  // with writes. Without a native read-only seam, only full admits any runtime
  // work. Consume the same persisted/derived policy and step snapshot as flow;
  // copying modes into the old boolean map would lose read-only and lineage.
  const legacyCanWriteFor = (sessionId: unknown, event: string): boolean => {
    const id = normalizeSessionId(sessionId);
    return id ? policyFor(id, event).canWrite : !preferenceError;
  };
  const hydrated = new Set<string>();
  const liveAgents = new Map<string, AgentLike>();
  let gateStatus = () => ({ available: false } as { available: boolean; kind?: string });
  let trackedFiber: PublicFiber | undefined;
  let readerReloading = false;
  const activeOfficialFiber = (): PublicFiber | undefined => {
    try {
      if (!officialConfigBinding) return undefined;
      const runtime = host.registry?.get?.(officialConfigBinding.plugin);
      let another = false;
      host.registry?.forEach?.(candidate => {
        if (candidate.name === "openviking-memory" && candidate !== runtime) another = true;
      });
      if (another) return undefined;
      const fibers = runtime?.fibers;
      if (!fibers || typeof (fibers as Iterable<unknown>)[Symbol.iterator] !== "function") return undefined;
      // Fiber.config and Fiber.state are public Cordis instance properties.
      // ACTIVE=2 on the audited Cordis 4.x contract; ambiguity never defaults.
      const active = [...fibers as Iterable<PublicFiber>].filter(fiber => fiber.state === 2);
      return active.length === 1 ? active[0] : undefined;
    } catch { return undefined; }
  };
  const activeNativeFiber = () => gateStatus().available && resolvedOpenVikingAdapter.kind === "flow" ? activeOfficialFiber() : undefined;
  const officialInput = (): unknown | undefined => {
    const fiber = activeNativeFiber();
    return !readerReloading && fiber && fiber === trackedFiber ? fiber.config ?? {} : undefined;
  };
  const makeReader = () => nativeReadBindings ? createNativeOpenVikingReader({
    ...nativeReadBindings, getInput: officialInput,
  }) : undefined;
  let reader = makeReader();
  const resetReader = () => {
    trackedFiber = activeNativeFiber();
    reader?.dispose();
    reader = makeReader();
  };
  const ensureReader = () => { if (activeNativeFiber() !== trackedFiber) resetReader(); };
  const nativeAgent = (agent: AgentLike): NativeReadAgent | undefined =>
    agent.session?.id && agent.session.header && typeof agent.status === "string" ? agent as NativeReadAgent : undefined;
  const flowPolicy: FlowPolicy = {
    modeForEvent: (id, event, payload) => policyFor(id, event, payload.subagent === true).mode,
    useNativeReads: true,
  };
  const observeSession = (session: AgentLike["session"]) => {
    if (!session?.id) return;
    admission.observeSession(session);
    // Restore source facts from the session's own suffix, not an ancestor's
    // fork seed. Live events below maintain the derived state incrementally.
    if (!hydrated.has(session.id)) {
      admission.restoreSession(session, session.ownEvents?.() ?? []);
      hydrated.add(session.id);
    }
  };
  host.effect(() => () => { admission.clear(); configuredModes.clear(); hydrated.clear(); liveAgents.clear(); }, "openviking-manager: release derived admission policies");
  host.effect(() => {
    const legacy = resolvedOpenVikingAdapter.kind === "legacy";
    const gate = installOpenVikingSessionGate(
      host.registry,
      legacy ? id => legacyCanWriteFor(id, "session/dispose") : isSessionOpenVikingEnabled,
      legacy ? id => legacyCanWriteFor(id, "session/event") : isOpenVikingEnabledForActiveStep,
      resolvedOpenVikingAdapter, flowPolicy,
    );
    gateStatus = gate.status;
    let warned = false;
    const removeStatus = registerSessionGateStatus(() => {
      const status = gate.status();
      if (!status.available && status.reason !== "plugin-unavailable" && !warned) {
        warned = true;
        // One line, one logger: the resolved official version tells a new
        // upstream artifact apart from a damaged local install.
        host.logger?.warn?.(
          "openviking-manager: session toggle unavailable (%s) for @openviking/dsh-memory-plugin@%s",
          status.reason,
          resolvedOpenVikingAdapter.version ?? "unknown",
        );
      }
      return status;
    });
    return () => { removeStatus(); gate.dispose(); };
  }, "openviking-manager: version-checked OpenViking session gate");
  host.effect(() => {
    // A resumed child need not emit session/created, and the official
    // agent/created listener is registered before this manager's later one.
    // Observe the authoritative header from this prepend listener so the
    // official startup admission sees an off parent under both adapters,
    // including when the official plugin was mounted first. observeSession is
    // idempotent and never touches the official instance.
    return host.on("agent/created", ({ agent }) => { observeSession(agent.session); }, { prepend: true });
  }, "openviking-manager: hydrate startup admission from the agent header");
  host.effect(() => () => reader?.dispose(), "openviking-manager: release native read snapshots");
  host.effect(() => {
    // Cordis declares these lifecycle notifications publicly in Events. They
    // also cover reloads not initiated through this manager's HTTP routes.
    const changed = (fiber: PublicFiber) => {
      const runtime = resolvedOpenVikingAdapter.kind === "flow" ? host.registry?.get?.(resolvedOpenVikingAdapter.plugin) : undefined;
      if (fiber === trackedFiber || (runtime !== undefined && fiber.runtime === runtime)) resetReader();
    };
    const offStatus = host.on("internal/status", changed);
    const offPlugin = host.on("internal/plugin", changed);
    return () => { offStatus(); offPlugin(); };
  }, "openviking-manager: invalidate native reads on official fiber lifecycle");
  // The tool guard is synchronous, so the MCP tools level is loaded once here
  // and kept current by the preferences route after a save. A malformed or
  // missing file keeps the default: only `remember` is hidden.
  const mcpPolicy: { mode: McpToolsMode } = { mode: initialPreferences.mcpTools };
  const mcpRestriction = new McpToolRestriction({
    mode: () => mcpPolicy.mode,
    listAgents: () => rememberAgentsOf(host),
    onError: (error) => {
      // `tools.restrict` needs an agent-scoped context, so a context without
      // the service or a scope that is already gone lands here. Report once per
      // agent and keep the step alive; the call-time guard still denies.
      host.logger?.warn?.("openviking-manager: could not apply the MCP tools level to a session", error);
    },
  });
  host.effect(() => {
    // Restarting goes through the public cordis registry: it reloads the
    // official plugin so an ovcli.conf change is re-read without restarting
    // the DSH instance. The official code and behaviour stay untouched.
    const disposers = makeManagerRoutes({
      restartMemoryPlugin: async () => {
        readerReloading = true;
        reader?.dispose();
        try { return await restartOfficialOpenViking(ctx); }
        finally { readerReloading = false; resetReader(); }
      },
      workspacePaths: () => workspacePathsOf(host),
      allowedHosts: allowedHostsOf(host),
      preferencesPath,
      commitContext: () => {
        const fiber = !readerReloading && activeOfficialFiber();
        if (!officialConfigBinding || !fiber) return undefined;
        // Cordis keeps the raw entry config, so an official plugin mounted from
        // its bundle patch without a `config:` block has `config === undefined`.
        // Emptiness is not absence: that host layer simply overrides nothing,
        // and native read already binds `fiber.config ?? {}` the same way.
        const input = fiber.config ?? {};
        if (typeof input !== "object" || input === null || Array.isArray(input)) return undefined;
        return {
          input: input as Record<string, unknown>,
          officialPackageDir: officialConfigBinding.officialPackageDir,
          cwd: process.cwd(),
        };
      },
      sessionAdmission: {
        get: id => policyFor(id, "agent/created"),
        preview: (id, mode) => admission.preview(id, mode),
        setMode: async (id, mode) => {
          await saveSessionMode(preferencesPath, id, mode);
          try {
            // The file is already durable. This read repairs and publishes the
            // runtime table, proving what the next step will enforce. A failed
            // read means "saved, runtime unconfirmed", not a failed save, and
            // it never lifts the fail-closed latch.
            const loaded = reloadSessionModesAfterSave(() => loadSessionModesSync(preferencesPath));
            configuredModes.clear();
            for (const [sessionId, selected] of Object.entries(loaded)) configuredModes.set(sessionId, selected);
            preferenceError = false;
          } catch (error) { preferenceError = true; throw error; }
        },
        readOnlyAvailable: id => {
          ensureReader();
          if (preferenceError || readerReloading || !reader || !gateStatus().available || gateStatus().kind !== "flow" || !activeNativeFiber()) return false;
          const agent = id ? liveAgents.get(id) : undefined;
          const native = agent && nativeAgent(agent);
          return !native || reader.status(native).kind === "ready";
        },
      },
      onPreferencesSaved: (preferences) => {
        mcpPolicy.mode = preferences.mcpTools;
        restricted.subagent = preferences.subagentMode;
        restricted.automation = preferences.automationMode;
        // Apply/lift on the current sessions before the response returns, so a
        // save is visible in the next step's tool list.
        mcpRestriction.sync();
      },
    }).map((route) => host.webServer.register(route));
    return () => {
      for (const dispose of disposers) dispose();
    };
  }, "openviking-manager: API routes");

  host.effect(() => {
    const offSessionCreated = host.on("session/created", session => admission.observeSession(session));
    const offCreated = host.on("agent/created", async ({ agent, source, signal }) => {
      observeSession(agent.session);
      const id = agentSessionId(agent);
      if (id) liveAgents.set(id, agent);
      const target = rememberAgentOf(agent);
      if (target !== undefined) mcpRestriction.remember(target);
      const native = nativeAgent(agent);
      ensureReader();
      if (native && reader && policyFor(native.session.id, "agent/created").mode === "read-only") {
        const value = await reader.read("agent/created", native, { source, signal, isCurrent: () => liveAgents.get(native.session.id) === agent && policyFor(native.session.id, "agent/created").canRead });
        if (value.kind === "ready" && value.message) agent.inject?.(value.message);
      }
    });
    const offSessionDisposed = host.on("session/disposed", session => {
      if (!session.id) return;
      admission.forget(session.id);
      hydrated.delete(session.id);
      liveAgents.delete(session.id);
    });
    const offDisposed = host.on("agent/disposed", ({ agent }) => {
      const id = agentSessionId(agent);
      if (id !== undefined) {
        mcpRestriction.forget(id);
        admission.forget(id);
        hydrated.delete(id);
        liveAgents.delete(id);
      }
    });
    // `deny` accepts names that are not registered yet, so a fixed level is
    // applied before the MCP client lists its tools. This listener still runs:
    // `off` is a snapshot and must be widened as tools register, and an agent
    // whose restriction failed (no agent scope yet) is retried here.
    const offToolsChange = host.on("tools/change", () => mcpRestriction.sync());
    mcpRestriction.sync();
    try {
      const registry = host.reflect?.get?.("agents", false) as { list?(): AgentLike[] } | undefined;
      for (const agent of registry?.list?.() ?? []) {
        observeSession(agent.session);
        const id = agentSessionId(agent);
        if (id) liveAgents.set(id, agent);
      }
    } catch { /* Optional live registry: future payloads still carry subagent identity. */ }
    return () => {
      offSessionCreated();
      offSessionDisposed();
      offCreated();
      offDisposed();
      offToolsChange();
    };
  }, "openviking-manager: hide the MCP remember tool from live sessions");

  host.effect(
    () => () => mcpRestriction.dispose(),
    "openviking-manager: lift remember tool restrictions",
  );

  host.effect(() => {
    const dispose = host.on(
      "agent/pre-step",
      async (payload, next) => {
        const sessionId = agentSessionId(payload.agent);
        const enabled = beginOpenVikingStep(sessionId);
        if (sessionId) {
          liveAgents.set(sessionId, payload.agent);
          admission.observeSession(payload.agent.session ?? { id: sessionId });
          admission.beginStep(sessionId, payload.messages ?? [], payload.turn);
        }
        const decision = await next();
        if (decision.kind !== "enter") return decision;
        const native = nativeAgent(payload.agent);
        ensureReader();
        if (sessionId && native && reader && policyFor(sessionId, "agent/pre-step").mode === "read-only") {
          const snapshot = policyFor(sessionId, "agent/pre-step");
          const value = await reader.read("agent/pre-step", native, {
            messages: admission.taskQueryMessages(sessionId, decision.messages), signal: payload.signal,
            isCurrent: () => liveAgents.get(sessionId) === payload.agent && policyFor(sessionId, "agent/pre-step") === snapshot,
          });
          if (value.kind === "ready" && value.message) return { ...decision, messages: [...decision.messages, value.message as Decision["messages"][number]] };
        }
        if (enabled && (!sessionId || policyFor(sessionId, "agent/pre-step").canRead)) return decision;
        const messages = stripOpenVikingInjectedMessages(decision.messages);
        return messages.length === decision.messages.length ? decision : { ...decision, messages };
      },
      { prepend: true },
    );
    return () => dispose();
  }, "openviking-manager: snapshot OpenViking step policy");

  host.effect(() => {
    const dispose = host.on("session/event", (session, event) => {
      if (session.id) admission.observeEvent(session.id, event);
      if (session.id && event.type === "compaction/start") {
        const agent = liveAgents.get(session.id);
        const native = agent && nativeAgent(agent);
        if (native) reader?.invalidateProfile(native);
      }
      if (event.type === "turn/end") {
        endOpenVikingStep(session.id);
        if (session.id) admission.endStep(session.id);
      }
    });
    return () => dispose();
  }, "openviking-manager: end OpenViking step policy");

  host.effect(() => host.tools.guard((exec) => {
    const id = agentSessionId(exec.agent ?? {});
    if (id) admission.observeSession(exec.agent?.session ?? { id });
    const policy = id ? policyFor(id, "session/event") : undefined;
    const enabled = isOpenVikingEnabledForActiveStep(exec.agent?.id);
    // A session that is off, or the manager's MCP level off, closes the surface
    // first; a read-only session still uses the stricter argument contract.
    if (!enabled || policy?.mode === "off") return openVikingToolDenialReason(exec.name, false, mcpPolicy.mode);
    if (mcpPolicy.mode === "off") return openVikingToolDenialReason(exec.name, true, "off");
    if (!id) return undefined;
    if (policy?.mode === "read-only") return readOnlyOpenVikingToolDenial(exec.name, exec.arguments);
    return openVikingToolDenialReason(exec.name, true, mcpPolicy.mode);
  }), "openviking-manager: gate OpenViking MCP tools");
}
