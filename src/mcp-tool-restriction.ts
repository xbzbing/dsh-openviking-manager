import { openVikingDenyList, type McpToolsMode } from "./mcp-tool-policy.js";

/** Hide part of the OpenViking MCP tool surface from each live session.
 *
 * The levels are a manager preference, not a session mode: `no-remember` keeps
 * `remember` out of the model-facing schemas (stricter than denying a call),
 * `read-only` also hides the write tools, and `off` hides every OpenViking MCP
 * tool the registry has announced. Automatic capture, commit and recall are
 * HTTP calls from the official plugin and are untouched by all four levels.
 *
 * DSH only exposes `tools.restrict()` on an agent-scoped context, so the
 * restriction is installed per live agent. A deny entry may name a tool the
 * registry has not announced yet, so the fixed levels install at
 * `agent/created` without waiting for the MCP bridge. `off` has to enumerate
 * the announced tools instead; `tools/change` re-syncs it so a later
 * registration widens the deny set (the old layer is lifted first). */

/** Structural face of the live agent the restriction needs. */
export interface McpToolAgent {
  id: string;
  ctx?: {
    tools?: {
      restrict?(filter: { deny: readonly string[] }): () => void;
      /** Every tool the agent currently sees; used to close `off` over the
       * server's whole surface instead of a name list copied at release time. */
      getAll?(): readonly { name?: string }[];
    };
  };
}

export interface McpToolRestrictionOptions {
  /** Current manager level; re-read on every sync so a saved level applies to
   * the next step without reloading the official plugin. */
  mode(): McpToolsMode;
  /** Live agents when the host registry can be reached. Agents announced
   * through the events are tracked even when this is absent. */
  listAgents?(): readonly McpToolAgent[];
  /** Called once per agent and failure; an unscoped context is expected while
   * the agent's own tool service is not ready, so it is diagnostics rather
   * than an error path. */
  onError?(error: unknown, agent: McpToolAgent): void;
}

/** Per-agent `tools.restrict({ deny })` bookkeeping. */
export class McpToolRestriction {
  private readonly tracked = new Map<string, McpToolAgent>();
  private readonly disposers = new Map<string, () => void>();
  /** Normalized deny set currently installed per agent; absent means no layer. */
  private readonly appliedDeny = new Map<string, string>();
  /** OpenViking names observed while this agent was restricted. `getAll()`
   * excludes names hidden by an installed layer, so remember them across
   * level changes; otherwise off -> read-only -> off would lose the read
   * tools that only the first off snapshot could see. */
  private readonly offDeny = new Map<string, Set<string>>();
  private readonly pending = new Set<string>();
  private readonly reported = new Set<string>();

  constructor(private readonly options: McpToolRestrictionOptions) {}

  /** Track an agent announced by `agent/created` and apply the current level. */
  remember(agent: McpToolAgent): void {
    this.tracked.set(agent.id, agent);
    this.reconcile(agent, this.options.mode());
  }

  /** Forget a disposed agent. Its scope already unwound the restriction, so the
   * disposer is not invoked here; a stale call could double-dispose a layer. */
  forget(id: string): void {
    this.tracked.delete(id);
    this.disposers.delete(id);
    this.appliedDeny.delete(id);
    this.offDeny.delete(id);
    this.reported.delete(id);
  }

  /** Reconcile every known agent with the deny set its level implies now.
   * Called after a preference save and on every `tools/change`, because an
   * `off` snapshot grows when the MCP bridge announces more tools. */
  sync(): void {
    const agents = new Map(this.tracked);
    for (const agent of this.options.listAgents?.() ?? []) agents.set(agent.id, agent);
    this.tracked.clear();
    for (const [id, agent] of agents) this.tracked.set(id, agent);

    const mode = this.options.mode();
    for (const agent of agents.values()) this.reconcile(agent, mode);
  }

  /** Lift every applied restriction without touching the level. */
  dispose(): void {
    for (const agent of [...this.tracked.values()]) this.lift(agent);
    this.tracked.clear();
    this.appliedDeny.clear();
    this.offDeny.clear();
    this.reported.clear();
  }

  /** Install the level's deny set unless exactly that set is already live.
   * A changed set replaces the layer instead of stacking one: the old deny
   * set would otherwise keep hiding names the new level allows. */
  private reconcile(agent: McpToolAgent, mode: McpToolsMode): void {
    if (this.pending.has(agent.id)) return;
    let deny: readonly string[] = [];
    try {
      if (mode === "off") {
        const available = this.visibleNames(agent.ctx?.tools);
        // A failed snapshot must not lift a live `off` layer: keep it and
        // retry on the next sync instead of exposing the whole surface.
        if (available === undefined) return;
        const accumulated = this.offDeny.get(agent.id) ?? new Set<string>();
        // Seed from the currently installed layer before it is lifted: a
        // read-only or no-remember layer already hid some names from getAll.
        for (const name of (this.appliedDeny.get(agent.id) ?? "").split("\n")) {
          if (name) accumulated.add(name);
        }
        for (const name of openVikingDenyList(mode, available)) accumulated.add(name);
        this.offDeny.set(agent.id, accumulated);
        deny = [...accumulated];
      } else if (mode !== "all") {
        deny = openVikingDenyList(mode);
      }
    } catch (error) {
      this.report(error, agent);
      return;
    }
    const key = denyKey(deny);
    const applied = this.appliedDeny.get(agent.id);
    if (applied === key) return;
    if (applied !== undefined) this.lift(agent);
    if (deny.length > 0) this.apply(agent, deny, key);
  }

  private apply(agent: McpToolAgent, deny: readonly string[], key: string): void {
    if (this.disposers.has(agent.id) || this.pending.has(agent.id)) return;
    this.pending.add(agent.id);
    try {
      // Service access on a context can throw when the scope does not expose
      // `tools`; that is a no-op here, never an agent-creation failure.
      const tools = agent.ctx?.tools;
      const restrict = tools?.restrict;
      if (typeof restrict !== "function") return;
      const dispose = restrict.call(tools, { deny });
      if (typeof dispose === "function") {
        this.disposers.set(agent.id, dispose);
        this.appliedDeny.set(agent.id, key);
        this.reported.delete(agent.id);
      }
    } catch (error) {
      // An unscoped context throws on service access; report it once and let
      // the next sync retry. The deny entries do not have to be registered.
      this.report(error, agent);
    } finally {
      this.pending.delete(agent.id);
    }
  }

  private report(error: unknown, agent: McpToolAgent): void {
    if (this.reported.has(agent.id)) return;
    this.reported.add(agent.id);
    this.options.onError?.(error, agent);
  }

  /** `undefined` means the registry could not be read; the caller keeps the
   * layer it already has rather than closing over an unknown surface. */
  private visibleNames(tools: NonNullable<McpToolAgent["ctx"]>["tools"]): string[] | undefined {
    try {
      if (typeof tools?.getAll !== "function") return undefined;
      return tools.getAll()
        .map((tool) => (typeof tool?.name === "string" ? tool.name : ""))
        .filter((name) => name !== "");
    } catch {
      return undefined;
    }
  }

  private lift(agent: McpToolAgent): void {
    const dispose = this.disposers.get(agent.id);
    if (dispose === undefined) return;
    this.disposers.delete(agent.id);
    this.appliedDeny.delete(agent.id);
    try {
      dispose();
    } catch (error) {
      this.options.onError?.(error, agent);
    }
  }
}

/** Order-insensitive identity of one deny set; the empty set is `""`. */
function denyKey(deny: readonly string[]): string {
  return [...deny].sort().join("\n");
}
