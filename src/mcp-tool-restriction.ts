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
 * restriction is installed per live agent. `tools/change` is the retry point:
 * the bridged MCP tools may register after an agent was created. */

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
  /** Called once per agent and failure; expected while the MCP tools have not
   * registered yet, so it is diagnostics rather than an error path. */
  onError?(error: unknown, agent: McpToolAgent): void;
}

/** Per-agent `tools.restrict({ deny })` bookkeeping. */
export class McpToolRestriction {
  private readonly tracked = new Map<string, McpToolAgent>();
  private readonly disposers = new Map<string, () => void>();
  private readonly appliedMode = new Map<string, McpToolsMode>();
  private readonly pending = new Set<string>();
  private readonly reported = new Set<string>();

  constructor(private readonly options: McpToolRestrictionOptions) {}

  /** Track an agent announced by `agent/created` and apply the current level. */
  remember(agent: McpToolAgent): void {
    this.tracked.set(agent.id, agent);
    this.apply(agent, this.options.mode());
  }

  /** Forget a disposed agent. Its scope already unwound the restriction, so the
   * disposer is not invoked here; a stale call could double-dispose a layer. */
  forget(id: string): void {
    this.tracked.delete(id);
    this.disposers.delete(id);
    this.appliedMode.delete(id);
    this.reported.delete(id);
  }

  /** Reconcile every known agent with the current level. Called after a
   * preference save and on every `tools/change`. */
  sync(): void {
    const agents = new Map(this.tracked);
    for (const agent of this.options.listAgents?.() ?? []) agents.set(agent.id, agent);
    this.tracked.clear();
    for (const [id, agent] of agents) this.tracked.set(id, agent);

    const mode = this.options.mode();
    // A level change replaces the layer instead of stacking one: the old deny
    // set would otherwise keep hiding names the new level allows.
    for (const agent of agents.values()) {
      if (this.appliedMode.get(agent.id) === mode) continue;
      this.lift(agent);
      this.appliedMode.delete(agent.id);
      if (mode !== "all") this.apply(agent, mode);
    }
  }

  /** Lift every applied restriction without touching the level. */
  dispose(): void {
    for (const agent of [...this.tracked.values()]) this.lift(agent);
    this.tracked.clear();
    this.reported.clear();
  }

  private apply(agent: McpToolAgent, mode: McpToolsMode): void {
    if (mode === "all" || this.disposers.has(agent.id) || this.pending.has(agent.id)) return;
    this.pending.add(agent.id);
    try {
      // Service access on a context can throw when the scope does not expose
      // `tools`; that is a no-op here, never an agent-creation failure.
      const tools = agent.ctx?.tools;
      const restrict = tools?.restrict;
      if (typeof restrict !== "function") return;
      const deny = openVikingDenyList(mode, this.visibleNames(tools));
      if (deny.length === 0) return;
      const dispose = restrict.call(tools, { deny });
      if (typeof dispose === "function") {
        this.disposers.set(agent.id, dispose);
        this.appliedMode.set(agent.id, mode);
        this.reported.delete(agent.id);
      }
    } catch (error) {
      // Unknown names are normal while the MCP client is still listing its
      // tools; `tools/change` calls sync() again once they exist.
      if (!this.reported.has(agent.id)) {
        this.reported.add(agent.id);
        this.options.onError?.(error, agent);
      }
    } finally {
      this.pending.delete(agent.id);
    }
  }

  private visibleNames(tools: NonNullable<McpToolAgent["ctx"]>["tools"]): string[] {
    try {
      return (tools?.getAll?.() ?? [])
        .map((tool) => (typeof tool?.name === "string" ? tool.name : ""))
        .filter((name) => name !== "");
    } catch {
      return [];
    }
  }

  private lift(agent: McpToolAgent): void {
    const dispose = this.disposers.get(agent.id);
    if (dispose === undefined) return;
    this.disposers.delete(agent.id);
    this.appliedMode.delete(agent.id);
    try {
      dispose();
    } catch (error) {
      this.options.onError?.(error, agent);
    }
  }
}
