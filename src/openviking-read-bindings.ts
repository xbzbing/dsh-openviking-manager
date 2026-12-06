import { resolvedOpenVikingAdapter } from "./openviking-gate.js";
import type { NativeReadOptions } from "./openviking-native-read.js";
import { officialConfigBinding } from "./openviking-config-bindings.js";

/** Only the same contract-verified module instance may supply the read adapter.
 * Resolving an unrelated copy never provides fallback credentials/config. */
async function readBindings(): Promise<Omit<NativeReadOptions, "getInput"> | undefined> {
  if (resolvedOpenVikingAdapter.kind !== "flow" || !officialConfigBinding) return undefined;
  try {
    const { entry, plugin } = officialConfigBinding;
    if (plugin !== resolvedOpenVikingAdapter.plugin) return undefined;
    const [{ default: host }, config, profile, runtime] = await Promise.all([
      import(new URL("host.mjs", entry).href),
      import(new URL("config.mjs", entry).href),
      import(new URL("shared/flow/start.mjs", entry).href),
      import(new URL("shared/agent-hook-runtime.mjs", entry).href),
    ]);
    if (host !== resolvedOpenVikingAdapter.host || [host.read, host.emit, runtime.recallDetailsForPrompt, config.resolveConfig, profile.profileBlock, runtime.makeAgentFetchJSON, runtime.shouldBypassAgent].some(fn => typeof fn !== "function")) return undefined;
    return {
      host, originalRead: host.read, recallDetailsForPrompt: runtime.recallDetailsForPrompt, resolveConfig: config.resolveConfig,
      profileBlock: profile.profileBlock, makeAgentFetchJSON: runtime.makeAgentFetchJSON,
      shouldBypassAgent: runtime.shouldBypassAgent,
      archiveBlock: profile.archiveBlock,
    } as Omit<NativeReadOptions, "getInput">;
  } catch { return undefined; }
}

export const nativeReadBindings = await readBindings();
