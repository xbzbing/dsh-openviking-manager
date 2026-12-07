/** One-click reload of the official OpenViking memory plugin.
 *
 * The official plugin resolves its configuration once, when its cordis fiber
 * applies, so an ovcli.conf change only reaches the running process when the
 * fiber restarts: cordis `Fiber.restart()` disposes the plugin and re-applies
 * it with the current config, which re-runs `resolveConfig()` and re-reads
 * ovcli.conf (and the workspace files) from disk; the plugin's MCP proxy
 * child process is rebuilt along the way.
 *
 * Only public host mechanisms are used — the registry lookup and the fiber's
 * own restart entry point. The official plugin's code and behaviour are never
 * modified, and when it is absent (optional peer) the caller is told so the
 * UI can fall back to "restart the DSH instance manually".
 *
 * Known side effects of a restart, surfaced to the user in the UI copy: the
 * official runtime disposes with a final commit of every open session, and
 * the MCP tools briefly unregister before their proxy respawns. */

export interface RestartableFiber {
  restart(): Promise<void>;
}

export interface PluginRuntimeLike {
  name?: string;
  fibers?: unknown;
}

export interface RegistryLike {
  get?(plugin: unknown): PluginRuntimeLike | undefined;
  forEach?(visit: (runtime: PluginRuntimeLike, key: unknown) => void): void;
}

/** `restart-timeout` comes from the route, not from `restartOfficialOpenViking`:
 * a fiber restart that neither resolves nor rejects would otherwise leave the
 * panel waiting forever, with every control disabled. */
export type RestartReason = "plugin-unavailable" | "restart-failed" | "restart-timeout" | "restart-in-progress";

export interface RestartResult {
  restarted: boolean;
  /** How many live fibers were restarted. */
  count: number;
  reason?: RestartReason;
  error?: string;
}

/** `name` export of @openviking/dsh-memory-plugin; the registry records it as
 * the runtime's display name, giving a lookup path that does not depend on
 * module identity. */
export const OFFICIAL_PLUGIN_NAME = "openviking-memory";

function fibersOf(runtime: PluginRuntimeLike | undefined): RestartableFiber[] {
  const fibers = runtime?.fibers;
  if (fibers === null || typeof fibers !== "object") return [];
  if (typeof (fibers as { [Symbol.iterator]?: unknown })[Symbol.iterator] !== "function") return [];
  try {
    return [...(fibers as Iterable<RestartableFiber>)].filter((fiber) => typeof fiber?.restart === "function");
  } catch {
    return [];
  }
}

async function officialModule(): Promise<unknown | undefined> {
  try {
    // Resolved through the entry URL rather than a bare specifier because the
    // package's exports map only publishes its entry and metadata; the gate
    // separately reaches its version-checked runtime/host compatibility seam.
    const href = import.meta.resolve("@openviking/dsh-memory-plugin");
    return await import(href) as unknown;
  } catch {
    return undefined;
  }
}

/** Locate the official plugin's live fibers.
 *
 * The display-name scan comes first: it needs no import, and importing the
 * official entry pulls the host packages it declares as peers
 * (`@deepseek-ai/dsh-mcp-client` and friends) into this module graph — a load
 * that can fail when they are absent and that would resolve a second copy of
 * the plugin when they are not. Exact registry identity stays as the fallback
 * for duplicate installs, where two copies share a display name. */
export async function findOfficialRuntimes(registry: RegistryLike | undefined): Promise<PluginRuntimeLike[]> {
  if (!registry) return [];
  const matches = scanByName(registry);
  if (matches.length > 0) return matches;
  return lookupByIdentity(registry);
}

function scanByName(registry: RegistryLike): PluginRuntimeLike[] {
  const matches: PluginRuntimeLike[] = [];
  if (typeof registry.forEach !== "function") return matches;
  try {
    registry.forEach((runtime) => {
      if (runtime?.name === OFFICIAL_PLUGIN_NAME) matches.push(runtime);
    });
  } catch { /* a registry we cannot scan is a plugin we cannot find */ }
  return matches;
}

async function lookupByIdentity(registry: RegistryLike): Promise<PluginRuntimeLike[]> {
  if (typeof registry.get !== "function") return [];
  const mod = await officialModule();
  if (mod === undefined) return [];
  try {
    const runtime = registry.get(mod);
    return runtime ? [runtime] : [];
  } catch {
    return [];
  }
}

/** Restart every live fiber of the official plugin. Returns a result value
 * rather than throwing so the route can always answer the UI. */
export async function restartOfficialOpenViking(ctx: unknown): Promise<RestartResult> {
  const registry = (ctx as { registry?: RegistryLike } | null | undefined)?.registry;
  const runtimes = await findOfficialRuntimes(registry);
  const fibers = runtimes.flatMap((runtime) => fibersOf(runtime));
  if (fibers.length === 0) {
    return { restarted: false, count: 0, reason: "plugin-unavailable" };
  }
  const results = await Promise.allSettled(fibers.map((fiber) => fiber.restart()));
  const restarted = results.filter((result) => result.status === "fulfilled").length;
  // A partial reload cannot acknowledge a plan for every mounted instance.
  if (restarted === results.length) return { restarted: true, count: restarted };
  const failure = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
  const error = failure?.reason instanceof Error ? failure.reason.message : String(failure?.reason ?? "unknown");
  return { restarted: false, count: restarted, reason: "restart-failed", error };
}
