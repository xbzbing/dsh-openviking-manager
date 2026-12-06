import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { resolvedOpenVikingAdapter } from "./openviking-gate.js";

/** Configuration parsing is independent of native read-only capability. Both
 * legacy and flow may expose the same mounted official module's config schema. */
async function configBinding() {
  if (resolvedOpenVikingAdapter.kind === "unavailable") return undefined;
  try {
    const entry = import.meta.resolve("@openviking/dsh-memory-plugin");
    const plugin = await import(entry);
    if (plugin !== resolvedOpenVikingAdapter.plugin) return undefined;
    return { plugin, entry, officialPackageDir: dirname(fileURLToPath(entry)) };
  } catch { return undefined; }
}

export const officialConfigBinding = await configBinding();
