import type { Context } from "@deepseek-ai/cordis";
import type { WebRoute } from "@deepseek-ai/dsh-host-webserver";
import { makeManagerRoutes } from "./manager-api.js";
import {
  beginOpenVikingStep,
  endOpenVikingStep,
  isOpenVikingEnabledForActiveStep,
  isSessionOpenVikingEnabled,
} from "./session-toggle.js";
import { stripOpenVikingInjectedMessages } from "./ov-prestep.js";
import { openVikingReadOnlyToolDenialReason, openVikingToolDenialReason } from "./ov-tool-guard.js";
import { installOpenVikingSessionGate, resolvedOpenVikingAdapter } from "./openviking-gate.js";
import { restartOfficialOpenViking, type RegistryLike } from "./openviking-restart.js";
import { getSessionGateStatus, registerSessionGateStatus } from "./session-gate-status.js";
import {
  installOfficialPolicyGate,
  findAuditedPolicyFiber,
  type AuditedPolicyFiber,
  type OfficialPolicyGate,
  type OfficialPolicyMode,
} from "./official-policy-service.js";
import {
  McpToolRestriction,
  type McpToolAgent,
} from "./mcp-tool-restriction.js";
import type { McpToolsMode } from "./mcp-tool-policy.js";
import { loadUiPreferencesSync, resolveUiPreferencesPath } from "./ui-preferences.js";
import { SessionAdmissionRegistry, reloadSessionModesAfterSave, type AdmissionSession } from "./session-admission-state.js";
import { sharedFlowPolicy, type FlowPolicy } from "./openviking-flow-gate.js";
import { officialConfigBinding } from "./openviking-config-bindings.js";
import { loadSessionModesSync, saveSessionMode } from "./session-mode-preferences.js";
import type { MemoryAdmission, MemoryMode } from "./session-admission.js";
import { ActivityStore } from "./activity-store.js";
import type { ActivityCapabilities, ActivityInput, ActivityReason } from "./activity-types.js";
import { installWorkProofObserver, type WorkProofObserverHandle } from "./work-proof-observer.js";
import { workProofTitleServicesOf } from "./work-proof-titles.js";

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
  on(
    event: "agent/inbox/claimed",
    listener: (payload: { agent: AgentLike; message?: Decision["messages"][number]; turn: number }) => void,
  ): () => void;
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
  /** Cordis's optional-service dependency: the callback runs only while the
   * named service is provided and is re-run when that provider changes. */
  inject?(deps: readonly string[], callback: (scope: HostContext) => void | (() => void)): unknown;
  tools: { guard(guard: (exec: { name: string; arguments?: unknown; agent?: AgentLike; definition?: unknown }) => string | undefined): () => void };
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
  const activity = new ActivityStore();
  const recordActivity = (input: ActivityInput) => {
    try { activity.record(input); } catch { /* Telemetry must not change the observed operation. */ }
  };
  host.effect(() => () => activity.dispose(), "openviking-manager: flush local activity counters");
  // Read once before the admission registry exists: a malformed or missing
  // file falls back to the defaults, which keep every session full until the
  // user picks a per-session mode.
  const initialPreferences = loadUiPreferencesSync(preferencesPath);
  const restricted = { subagent: initialPreferences.subagentMode, automation: initialPreferences.automationMode };
  const configuredModes = new Map<string, MemoryMode>();
  let preferenceError = false;
  const failedPreferencePolicy: MemoryAdmission = { mode: "off", reason: "preferences-unavailable", canRead: false, canWrite: false };
  let officialPolicy: OfficialPolicyGate | undefined;
  let activeOfficialProviderFiber: AuditedPolicyFiber | undefined;
  let unloadingOfficialProviderFiber: (AuditedPolicyFiber & { inertia?: Promise<unknown> }) | undefined;
  const retiringOfficialFibers = new Set<AuditedPolicyFiber>();
  const officialLineageActive = () => {
    if (unloadingOfficialProviderFiber && unloadingOfficialProviderFiber.state !== 5) unloadingOfficialProviderFiber = undefined;
    for (const fiber of retiringOfficialFibers) if (fiber.state !== 5) retiringOfficialFibers.delete(fiber);
    return [...retiringOfficialFibers].some((fiber) => fiber.state === 5);
  };
  const markOfficialProviderUnloading = (fiber: AuditedPolicyFiber | undefined) => {
    if (fiber?.state === 5) {
      retiringOfficialFibers.add(fiber);
      unloadingOfficialProviderFiber = fiber as AuditedPolicyFiber & { inertia?: Promise<unknown> };
    }
  };
  const officialPolicyActive = () => officialPolicy?.isInstalled() === true || officialLineageActive();
  const admission = new SessionAdmissionRegistry(isSessionOpenVikingEnabled, id => configuredModes.get(id),
    () => preferenceError ? failedPreferencePolicy : undefined, () => restricted,
    officialPolicyActive, officialPolicyActive);
  try {
    for (const [id, mode] of Object.entries(loadSessionModesSync(preferencesPath))) configuredModes.set(id, mode);
  } catch (error) {
    // The latch is the product behaviour; the warning is the only trace a
    // damaged file leaves, since the request path answers 500 without a log.
    preferenceError = true;
    host.logger?.warn?.("openviking-manager: manager preferences are unreadable; session admission stays off until the file can be read", error);
  }
  const policyFor = (id: string, event: string, subagent = false): MemoryAdmission => admission.forEvent(id, event, subagent);
  const hydrated = new Set<string>();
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
  let workProofObserver: WorkProofObserverHandle | undefined;
  const noCoverage: ActivityCapabilities = { capture: false, recall: false, commit: false, skip: false };
  const supportedCoverage = resolvedOpenVikingAdapter.kind === "flow" ? resolvedOpenVikingAdapter.workProof : noCoverage;
  let lastCoverage: ActivityCapabilities | undefined;
  const sampleCoverage = () => {
    const active = workProofObserver?.isInstalled() === true && activeOfficialFiber() !== undefined;
    const coverage = active ? supportedCoverage : noCoverage;
    if (lastCoverage !== coverage) {
      activity.setCoverage(coverage);
      lastCoverage = coverage;
    }
    return active;
  };
  const officialHostContext = () => {
    const fiber = activeOfficialFiber();
    if (!officialConfigBinding?.plugin || !fiber) return undefined;
    // Cordis keeps the raw entry config, so an official plugin mounted from
    // its bundle patch without a `config:` block has `config === undefined`.
    // Emptiness is not absence: that host layer simply overrides nothing.
    const input = fiber.config ?? {};
    if (typeof input !== "object" || input === null || Array.isArray(input)) return undefined;
    return {
      input: input as Record<string, unknown>,
      officialPackageDir: officialConfigBinding.officialPackageDir,
      cwd: process.cwd(),
    };
  };
  host.effect(() => {
    if (resolvedOpenVikingAdapter.kind !== "flow" || !Object.values(resolvedOpenVikingAdapter.workProof).some(Boolean)) {
      sampleCoverage();
      return;
    }
    try {
      const handle = installWorkProofObserver(resolvedOpenVikingAdapter.host, { record: recordActivity }, {
        capabilities: resolvedOpenVikingAdapter.workProof,
        isActive: sampleCoverage,
        onOwnershipChange: () => { if (workProofObserver) sampleCoverage(); },
      });
      workProofObserver = handle;
      sampleCoverage();
      const offStatus = host.on("internal/status", () => { sampleCoverage(); });
      return () => {
        offStatus();
        if (workProofObserver === handle) workProofObserver = undefined;
        handle.dispose();
      };
    } catch (error) {
      sampleCoverage();
      host.logger?.warn?.("openviking-manager: could not install the work-proof observer", error);
    }
  }, "openviking-manager: observe official flow outcomes");
  // Official 1.0.8 added a public per-session policy service. When it is
  // present the manager supplies the choice through its resolver and asks the
  // official store to re-evaluate live agents after a decision changes. The
  // old contract gate stays installed as a compatibility fallback (and as an
  // extra guard for the event-scoped edge cases the service does not model).
  const officialMode = (id: string, session?: unknown, subagentHint?: boolean): OfficialPolicyMode => {
    const subagent = subagentHint ?? (session as { header?: { origin?: string } } | undefined)?.header?.origin === "subagent";
    // The official policy is one mode per session and is consulted before
    // runStage, so it must not pre-empt the event-scoped flow gate. Off only
    // when both the live decision (start/end) and the active-step decision
    // (prompt/capture/compact) are off; when they disagree the contract gate
    // decides per event and official policy stays normal.
    const live = policyFor(id, "agent/created", subagent).mode;
    const step = policyFor(id, "agent/pre-step", subagent).mode;
    if (live === "off" && step === "off") return "off";
    // Read-only is the middle tier: only hand it to the session-wide official
    // policy when live and the active-step snapshot agree. During a
    // disagreement the flow gate and tool guard enforce the step's mode.
    if (live === "read-only" && step === "read-only") return "read-only";
    return "normal";
  };
  const flowModeForEvent: FlowPolicy["modeForEvent"] = (id, event, payload) => {
    const subagent = payload.subagent === true;
    // The event gate owns the write boundary for read-only sessions. The
    // official effective policy may be looser than the manager's resolver
    // (another policy consumer can keep a wider shared runtime override), so
    // handing read-only events back to it would silently permit new capture,
    // compaction and commits. Prompts still run on read-only: the gate only
    // removes their capture note and returns profile/recall reads unchanged.
    // When the official policy short-circuits a write before this wrapper,
    // that stricter path already enforces the same boundary.
    return policyFor(id, event, subagent).mode;
  };
  // Reuse the stable policy object while an unloading provider's wrapper is
  // still owned by a previous manager fiber.
  const flowPolicy: FlowPolicy = resolvedOpenVikingAdapter.kind === "flow"
    ? sharedFlowPolicy(resolvedOpenVikingAdapter.host, flowModeForEvent)
    : { modeForEvent: flowModeForEvent };
  const syncOfficialPolicy = (sessionId: string | undefined) => {
    if (sessionId && officialPolicy?.isInstalled()) officialPolicy.sync(sessionId);
  };
  const syncAllOfficialPolicy = () => {
    if (!officialPolicy?.isInstalled()) return;
    officialPolicy.syncAll(rememberAgentsOf(host).map(agent => agent.id));
  };
  let noteSkippedFlow: ((event: string, sessionId: string) => void) | undefined;
  const noteOfficialSkip = (event: string, sessionId: string | undefined) => {
    if (!sessionId || !officialPolicy?.isInstalled()) return;
    // The official policy short-circuits before host.read for an off session.
    // Mirror the wrapper's context bookkeeping so re-enabling still refreshes
    // the profile after a skipped start or compaction.
    const mode = officialMode(sessionId);
    if (mode === "off" || (mode === "read-only" && event !== "agent/created")) {
      noteSkippedFlow?.(event, sessionId);
    }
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
  host.effect(() => () => { configuredModes.clear(); hydrated.clear(); }, "openviking-manager: release derived admission policies");
  host.effect(() => {
    const gate = installOpenVikingSessionGate(
      host.registry,
      isSessionOpenVikingEnabled,
      isOpenVikingEnabledForActiveStep,
      resolvedOpenVikingAdapter, flowPolicy,
    );
    noteSkippedFlow = (event, sessionId) => gate.noteSkipped(event, sessionId);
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
      return status.available && officialPolicy?.isInstalled() ? { available: true, kind: "policy" } : status;
    });
    const disposeGate = () => {
      noteSkippedFlow = undefined;
      gate.dispose();
    };
    return () => {
      removeStatus();
      const provider = unloadingOfficialProviderFiber ?? activeOfficialProviderFiber as (AuditedPolicyFiber & { inertia?: Promise<unknown> }) | undefined;
      if (provider?.state === 5 && provider.inertia && typeof provider.inertia.then === "function") {
        // Cordis waits for this dependent manager fiber before the official
        // provider runs its final session/dispose effects. Do not await here:
        // retain the wrapper until that unload completes without deadlocking
        // the provider's dependency wait.
        provider.inertia.finally(() => {
          if (unloadingOfficialProviderFiber === provider) unloadingOfficialProviderFiber = undefined;
          retiringOfficialFibers.delete(provider);
          disposeGate();
        }).catch(() => {});
        return;
      }
      disposeGate();
    };
  }, "openviking-manager: version-checked OpenViking session gate");
  host.effect(() => {
    // A resumed child need not emit session/created, and the official
    // agent/created listener is registered before this manager's later one.
    // Observe the authoritative header from this prepend listener so the
    // official startup admission sees an off parent under both adapters,
    // including when the official plugin was mounted first. observeSession is
    // idempotent and never touches the official instance.
    return host.on("agent/created", ({ agent }) => {
      observeSession(agent.session);
      syncOfficialPolicy(agent.session?.id);
      noteOfficialSkip("agent/created", agent.session?.id);
    }, { prepend: true });
  }, "openviking-manager: hydrate startup admission from the agent header");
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
      restartMemoryPlugin: async () => restartOfficialOpenViking(ctx),
      workspacePaths: () => workspacePathsOf(host),
      allowedHosts: allowedHostsOf(host),
      preferencesPath,
      workProofStore: { snapshot: () => { sampleCoverage(); return activity.snapshot(); } },
      recordManagerActivity: recordActivity,
      workProofTitleServices: () => workProofTitleServicesOf(host),
      officialPackageDir: officialConfigBinding?.officialPackageDir,
      commitContext: officialHostContext,
      sessionAdmission: {
        get: id => policyFor(id, "agent/created"),
        requestedMode: id => admission.requestedMode(id),
        setMode: async (id, mode) => {
          const changed = await saveSessionMode(preferencesPath, id, mode);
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
          return changed;
        },
      },
      onPreferencesSaved: (preferences) => {
        mcpPolicy.mode = preferences.mcpTools;
        restricted.subagent = preferences.subagentMode;
        restricted.automation = preferences.automationMode;
        // Apply/lift on the current sessions before the response returns, so a
        // save is visible in the next step's tool list.
        mcpRestriction.sync();
        syncAllOfficialPolicy();
      },
      onSessionModeChanged: () => syncAllOfficialPolicy(),
    }).map((route) => host.webServer.register(route));
    return () => {
      for (const dispose of disposers) dispose();
    };
  }, "openviking-manager: API routes");

  host.effect(() => {
    const offSessionCreated = host.on("session/created", session => {
      admission.observeSession(session);
      syncOfficialPolicy(session.id);
    });
    const offCreated = host.on("agent/created", ({ agent }) => {
      observeSession(agent.session);
      const target = rememberAgentOf(agent);
      if (target !== undefined) mcpRestriction.remember(target);
    });
    const offSessionDisposed = host.on("session/disposed", session => {
      if (!session.id) return;
      noteOfficialSkip("session/dispose", session.id);
      admission.forget(session.id);
      officialPolicy?.forget(session.id);
      hydrated.delete(session.id);
    });
    const offDisposed = host.on("agent/disposed", ({ agent }) => {
      const id = agentSessionId(agent);
      if (id !== undefined) {
        noteOfficialSkip("session/dispose", id);
        mcpRestriction.forget(id);
        admission.forget(id);
        officialPolicy?.forget(id);
        hydrated.delete(id);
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
      for (const agent of registry?.list?.() ?? []) observeSession(agent.session);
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
    if (typeof host.inject !== "function") return;
    let fiber: { dispose?(): unknown } | undefined;
    try {
      fiber = host.inject(["openvikingMemory"], (scope) => {
        const service = scope.reflect?.get?.("openvikingMemory", true)
          ?? scope.reflect?.get?.("openvikingMemory", false);
        if (resolvedOpenVikingAdapter.kind !== "flow") return;
        const providerFiber = findAuditedPolicyFiber(host.registry, resolvedOpenVikingAdapter.plugin, service);
        if (!providerFiber) return;
        const gate = installOfficialPolicyGate(service, officialMode);
        if (!gate) return;
        if (unloadingOfficialProviderFiber !== providerFiber) unloadingOfficialProviderFiber = undefined;
        officialPolicy = gate;
        activeOfficialProviderFiber = providerFiber;
        const offProviderStatus = host.on("internal/status", (fiber) => {
          if (fiber === providerFiber) markOfficialProviderUnloading(providerFiber);
        });
        syncAllOfficialPolicy();
        return () => {
          offProviderStatus();
          markOfficialProviderUnloading(providerFiber);
          if (activeOfficialProviderFiber === providerFiber) activeOfficialProviderFiber = undefined;
          if (officialPolicy === gate) officialPolicy = undefined;
          const unloading = providerFiber as AuditedPolicyFiber & { state?: number; inertia?: Promise<unknown> };
          if (unloading.state === 5 && unloading.inertia && typeof unloading.inertia.then === "function") {
            // Cordis has already detached this dependent. Let the provider's
            // own end-session effect run before removing the flow wrapper.
            unloading.inertia.finally(() => {
              if (unloadingOfficialProviderFiber === providerFiber) unloadingOfficialProviderFiber = undefined;
              retiringOfficialFibers.delete(providerFiber);
              gate.dispose();
            }).catch(() => {});
          } else {
            gate.dispose();
          }
        };
      }) as { dispose?(): unknown } | undefined;
    } catch { /* Optional service: older official plugins have no policy API. */ }
    return () => {
      try { fiber?.dispose?.(); } catch { /* already disposed with its parent */ }
      if (officialPolicy) {
        officialPolicy.dispose();
        officialPolicy = undefined;
      }
    };
  }, "openviking-manager: official 1.0.8 per-session policy service");

  host.effect(() => {
    const dispose = host.on(
      "agent/pre-step",
      async (payload, next) => {
        const sessionId = agentSessionId(payload.agent);
        const enabled = beginOpenVikingStep(sessionId);
        if (sessionId) {
          admission.observeSession(payload.agent.session ?? { id: sessionId });
          admission.beginStep(sessionId, payload.messages ?? [], payload.turn);
          syncOfficialPolicy(sessionId);
        }
        const decision = await next();
        if (decision.kind !== "enter") return decision;
        if (enabled && (!sessionId || policyFor(sessionId, "agent/pre-step").canRead)) return decision;
        const messages = stripOpenVikingInjectedMessages(decision.messages);
        return messages.length === decision.messages.length ? decision : { ...decision, messages };
      },
      { prepend: true },
    );
    return () => dispose();
  }, "openviking-manager: snapshot OpenViking step policy");

  host.effect(() => {
    const dispose = host.on("agent/inbox/claimed", ({ agent, message, turn }) => {
      const sessionId = agentSessionId(agent);
      if (!sessionId || !message) return;
      admission.observeSession(agent.session ?? { id: sessionId });
      // DSH captures the model's tool list before emitting agent/pre-step.
      // The inbox claim is emitted just before that capture, so establish the
      // step snapshot here as well: a scheduled off step can then remove the
      // native OpenViking tools before the model sees them.
      admission.beginStep(sessionId, [message], turn);
      syncOfficialPolicy(sessionId);
    });
    return () => dispose();
  }, "openviking-manager: synchronize policy before the host captures tools");

  host.effect(() => {
    const dispose = host.on("session/event", (session, event) => {
      if (session.id) admission.observeEvent(session.id, event);
      if (event.type === "compaction/start") noteOfficialSkip("compaction/start", session.id);
      if (event.type === "turn/end") {
        endOpenVikingStep(session.id);
        if (session.id) {
          admission.endStep(session.id);
          syncOfficialPolicy(session.id);
        }
      }
    });
    return () => dispose();
  }, "openviking-manager: end OpenViking step policy");

  host.effect(() => host.tools.guard((exec) => {
    const id = agentSessionId(exec.agent ?? {});
    if (id) admission.observeSession(exec.agent?.session ?? { id });
    const policy = id ? policyFor(id, "session/event") : undefined;
    const enabled = isOpenVikingEnabledForActiveStep(exec.agent?.id);
    const onDenial = (denial: string | undefined, reason: ActivityReason) => {
      if (denial) recordActivity({ metric: "toolDenied", count: 1, ...(id ? { sessionId: id } : {}), reason, stage: "tool" });
      return denial;
    };
    // A session that is off, or the manager's MCP level off, closes the surface
    // first; the MCP level still governs the remaining four-level policy.
    if (!enabled || policy?.mode === "off") return onDenial(openVikingToolDenialReason(exec.name, false, mcpPolicy.mode), "off");
    if (mcpPolicy.mode === "off") return onDenial(openVikingToolDenialReason(exec.name, true, "off"), "off");
    if (!id) return undefined;
    if (policy?.mode === "read-only") {
      const denied = openVikingReadOnlyToolDenialReason(exec.name, exec.definition);
      if (denied) return onDenial(denied, "readOnly");
    }
    return onDenial(openVikingToolDenialReason(exec.name, true, mcpPolicy.mode), mcpPolicy.mode === "read-only" ? "readOnly" : "other");
  }), "openviking-manager: gate OpenViking MCP tools");
}
