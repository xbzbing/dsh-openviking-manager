import type { Translation } from "./i18n.js";
import type { ConfigRuntimeState } from "./view-keys.js";

/** The reload notice every card that reads a config plan shares.
 *
 * `unknown` says only that this process has not performed a reload yet. After
 * a DSH restart the official plugin applied with whatever the file held at
 * boot, so that is the normal state, not a fault: a hint, never a warning.
 * `pending` means the file changed after the reload this process performed;
 * saving once more reloads it, which is worth pointing at. */
export function RuntimeStateNotice({ runtimeState, t }: { runtimeState?: ConfigRuntimeState; t: Translation }) {
  if (runtimeState !== "unknown" && runtimeState !== "pending") return null;
  return <p className={runtimeState === "unknown" ? "ovm-hint" : "ovm-warning"}>
    {t(runtimeState === "unknown" ? "configRuntimeUnknown" : "configRuntimePending")}
  </p>;
}
