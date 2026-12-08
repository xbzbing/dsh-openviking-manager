import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

/** Configuration parsing is independent of the shared-flow contract. The
 * installed package entry and directory are resolved and reported even when
 * the session gate refuses the artifact; only the plugin module identity is
 * withheld when the entry cannot be imported, so a contract mismatch cannot
 * take the configuration page down with it. */
async function configBinding() {
  try {
    const entry = import.meta.resolve("@openviking/dsh-memory-plugin");
    const officialPackageDir = dirname(fileURLToPath(entry));
    const plugin: unknown = await import(entry).catch(() => undefined);
    return { entry, officialPackageDir, plugin };
  } catch { return undefined; }
}

export const officialConfigBinding = await configBinding();
