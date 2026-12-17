/** The companion policy API the official plugin provides from 1.0.8 on.
 *
 * This is the public seam those releases describe for other DSH UI or policy
 * plugins: the official store owns enforcement, while this manager supplies
 * the per-session choice. Older official releases have no such service and
 * stay on the contract-bounded shared-flow / legacy gates.
 *
 * The service is read structurally: no import from the official package, so a
 * missing or older plugin never fails this module's load. */

export type OfficialPolicyMode = "normal" | "read-only" | "off";

export type OfficialPolicyResolver = (sessionId: string, session?: unknown) => OfficialPolicyMode;

/** Methods of the official `openvikingMemory` policy service used here. */
export interface OfficialPolicyService {
  registerPolicyResolver(resolver: OfficialPolicyResolver): (() => void);
}

export interface OfficialPolicyGate {
  readonly kind: "policy";
  /** True until this bridge is disposed or its providing service is replaced. */
  isInstalled(): boolean;
  /** Re-evaluate one session and notify the official store's listeners.
   *
   * The official 1.0.8 store notifies its listeners whenever
   * `registerPolicyResolver` runs, and the resolver set is keyed by callback
   * identity. Calling it again with the same resolver therefore broadcasts a
   * changed manager decision without touching the override table (another
   * policy plugin's `setSessionPolicy` choice stays intact). The official
   * plugin rebuilds its per-agent tool restrictions from that notification. */
  sync(sessionId: string): void;
  /** Re-notify every session whose policy was already synced, and any extra
   * live session ids the caller knows. */
  syncAll(sessionIds?: Iterable<string>): void;
  forget(sessionId: string): void;
  dispose(): void;
}

function isPolicyService(value: unknown): value is OfficialPolicyService {
  if (!value || typeof value !== "object") return false;
  return typeof (value as Partial<OfficialPolicyService>).registerPolicyResolver === "function";
}

export interface PolicyProviderRegistry {
  get?(plugin: unknown): { fibers?: unknown } | undefined;
}

export interface AuditedPolicyFiber {
  state?: number;
  provisions?: Iterable<{ name?: unknown; value?: unknown }>;
}

/** Whether `service` was actually provided by a fiber of the audited official
 * adapter (not merely a same-named object from another plugin). The registry is
 * the Cordis one the manager already reads for the session gate. */
export function findAuditedPolicyFiber(registry: PolicyProviderRegistry | undefined, plugin: unknown, service: unknown): AuditedPolicyFiber | undefined {
  try {
    const runtime = registry?.get?.(plugin);
    const fibers = runtime?.fibers;
    if (!fibers || typeof (fibers as Iterable<unknown>)[Symbol.iterator] !== "function") return undefined;
    for (const fiber of fibers as Iterable<AuditedPolicyFiber>) {
      if (fiber?.state !== 2) continue;
      for (const provision of fiber?.provisions ?? []) {
        if (provision?.name === "openvikingMemory" && provision?.value === service) return fiber;
      }
    }
  } catch { /* unstable registry: never trust an unproven provider */ }
  return undefined;
}

export function isAuditedPolicyProvider(registry: PolicyProviderRegistry | undefined, plugin: unknown, service: unknown): boolean {
  return findAuditedPolicyFiber(registry, plugin, service) !== undefined;
}

function normalizeMode(value: unknown): OfficialPolicyMode {
  return value === "off" || value === "read-only" ? value : "normal";
}

/** Bind a policy resolver to the official service, or return undefined when
 * the installed official plugin does not expose the 1.0.8 policy API. */
export function installOfficialPolicyGate(service: unknown, resolve: OfficialPolicyResolver): OfficialPolicyGate | undefined {
  if (!isPolicyService(service)) return undefined;
  let disposed = false;
  const known = new Set<string>();
  const notified = new Map<string, OfficialPolicyMode>();
  let unregister: (() => void) | undefined;
  try {
    const result = service.registerPolicyResolver(resolve);
    // The official service returns its unsubscribe closure. Without one the
    // manager could not detach from a replaced service, so do not claim the
    // bridge is usable.
    if (typeof result !== "function") return undefined;
    unregister = result;
  } catch {
    return undefined;
  }
  const notify = () => {
    try {
      // 1.0.8 keeps resolvers in a Set and calls notify() on every
      // registration: the same function is not duplicated, and the override
      // table (owned by other policy plugins too) is never modified.
      service.registerPolicyResolver(resolve);
      return true;
    } catch {
      return false; // the existing resolver registration and lookups still work
    }
  };
  // Record one session's effective decision. Returns whether it changed since
  // the last notification; the caller broadcasts once for the whole batch.
  const changedMode = (sessionId: string): OfficialPolicyMode | undefined => {
    if (disposed || !sessionId) return undefined;
    let mode: OfficialPolicyMode;
    try { mode = normalizeMode(resolve(sessionId)); } catch { return undefined; }
    known.add(sessionId);
    return notified.get(sessionId) === mode ? undefined : mode;
  };
  const commit = (changes: Map<string, OfficialPolicyMode>): void => {
    if (changes.size === 0) return;
    if (notify()) for (const [id, mode] of changes) notified.set(id, mode);
  };
  return {
    kind: "policy",
    isInstalled: () => !disposed,
    sync(sessionId) {
      const mode = changedMode(sessionId);
      if (mode !== undefined) commit(new Map([[sessionId, mode]]));
    },
    syncAll(sessionIds = []) {
      if (disposed) return;
      for (const id of sessionIds) if (typeof id === "string" && id) known.add(id);
      const changes = new Map<string, OfficialPolicyMode>();
      for (const id of [...known]) {
        const mode = changedMode(id);
        if (mode !== undefined) changes.set(id, mode);
      }
      if (changes.size > 0) commit(changes);
      else if (known.size > 0) notify();
    },
    forget(sessionId) {
      known.delete(sessionId);
      notified.delete(sessionId);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      try { unregister?.(); } catch { /* the service is already gone */ }
      known.clear();
      notified.clear();
    },
  };
}
