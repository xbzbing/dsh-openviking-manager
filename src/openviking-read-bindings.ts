import { resolvedOpenVikingAdapter } from "./openviking-gate.js";
import type { NativeReadOptions } from "./openviking-native-read.js";

/** Only the same contract-verified module instance may supply the read adapter.
 * Resolving an unrelated copy never provides fallback credentials/config. */
async function readBindings(): Promise<Omit<NativeReadOptions, "getInput"> | undefined> {
  if (resolvedOpenVikingAdapter.kind !== "flow") return undefined;
  try {
    const entry = import.meta.resolve("@openviking/dsh-memory-plugin");
    const plugin = await import(entry);
    if (plugin !== resolvedOpenVikingAdapter.plugin) return undefined;
    const [{ default: host }, flow, config, profile, runtime] = await Promise.all([
      import(new URL("host.mjs", entry).href),
      import(new URL("shared/flow/index.mjs", entry).href),
      import(new URL("config.mjs", entry).href),
      import(new URL("shared/flow/start.mjs", entry).href),
      import(new URL("shared/agent-hook-runtime.mjs", entry).href),
    ]);
    if (host !== resolvedOpenVikingAdapter.host || [host.read, host.emit, flow.runStage, config.resolveConfig, profile.profileBlock, runtime.makeAgentFetchJSON, runtime.shouldBypassAgent].some(fn => typeof fn !== "function")) return undefined;
    return {
      host, originalRead: host.read, runStage: flow.runStage, resolveConfig: config.resolveConfig,
      profileBlock: profile.profileBlock, makeAgentFetchJSON: runtime.makeAgentFetchJSON,
      shouldBypassAgent: runtime.shouldBypassAgent,
      archiveBlock: profile.archiveBlock,
    } as Omit<NativeReadOptions, "getInput">;
  } catch { return undefined; }
}

export const nativeReadBindings = await readBindings();
