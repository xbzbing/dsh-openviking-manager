import type { TranslationKey } from "./i18n.js";

/** One display key per server-side layer name. */
export const SOURCE_KEYS = {
  env: "scopeSourceEnv",
  workspace: "scopeSourceWorkspace",
  "plugin.dsh": "scopeSourceDsh",
  plugin: "scopeSourceShared",
  "ov.conf": "scopeSourceLegacy",
  host: "scopeSourceHost",
  ovcli: "scopeSourceCredential",
  default: "scopeSourceDefault",
} as const satisfies Record<string, TranslationKey>;

export type ConfigSource = keyof typeof SOURCE_KEYS;
export type ConfigRuntimeState = "unknown" | "pending" | "confirmed-plan";
export function isConfigSource(value: unknown): value is ConfigSource {
  return typeof value === "string" && Object.hasOwn(SOURCE_KEYS, value);
}
export function isConfigRuntimeState(value: unknown): value is ConfigRuntimeState | undefined {
  return value === undefined || value === "unknown" || value === "pending" || value === "confirmed-plan";
}

/** One display key per server-side isolation risk code, shared by every view
 * that reports risks (the workspace list is now the only one). */
export const RISK_KEYS: Record<string, TranslationKey> = {
  "workspace-scope-all": "riskScopeAll",
  "workspace-disables-recall": "riskRecallOff",
  "workspace-disables-capture": "riskCaptureOff",
  "pinned-peer": "riskPinnedPeer",
  "workspace-pins-peer": "riskWorkspacePeer",
  "peer-id-conflict": "riskPeerConflict",
  "no-peer": "riskNoPeer",
  "root-key-credential": "riskRootKey",
};
