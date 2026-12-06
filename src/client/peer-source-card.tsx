import {
  IconChevronDownOutlineRegular,
  Menu,
  type MenuItem,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { Translation, TranslationKey } from "./i18n.js";
import { SOURCE_KEYS, isConfigSource, isConfigRuntimeState, type ConfigSource, type ConfigRuntimeState } from "./view-keys.js";

/** The `peer.source` rule: a policy, not a per-session value. */
export interface PeerSourceView {
  choice: "git" | "git-directory" | "cwd" | "none" | "custom";
  templates: string[];
  origin: Exclude<ConfigSource, "ovcli">;
  configured?: boolean;
  runtimeState?: ConfigRuntimeState;
  restartPending?: boolean;
  envOverride: string;
  sharedValue: string;
  recommended: "git" | "git-directory" | "cwd" | "none";
  needsAttention: boolean;
}
export type PeerSourceState = PeerSourceView | { kind: "unavailable" };

/** Reject malformed provenance before it can be interpreted as an unconfigured
 * default by the first-load initializer. Missing configured is legacy-compatible. */
export function isPeerSourceView(value: unknown): value is PeerSourceView {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const view = value as Record<string, unknown>;
  return isConfigSource(view.origin) && view.origin !== "ovcli"
    && (view.configured === undefined || typeof view.configured === "boolean")
    && isConfigRuntimeState(view.runtimeState) && (view.restartPending === undefined || typeof view.restartPending === "boolean")
    && typeof view.choice === "string" && ["git", "git-directory", "cwd", "none", "custom"].includes(view.choice)
    && Array.isArray(view.templates) && view.templates.every(item => typeof item === "string")
    && typeof view.envOverride === "string" && typeof view.sharedValue === "string"
    && typeof view.recommended === "string" && ["git", "git-directory", "cwd", "none"].includes(view.recommended)
    && typeof view.needsAttention === "boolean";
}

/** Which explanation fits the rule in force. The old single sentence only
 * described the `git` case, so `cwd` and `none` were warned about with copy
 * that named the opposite behaviour. */
function attentionKey(view: PeerSourceView): TranslationKey | undefined {
  if (!view.needsAttention) return undefined;
  if (view.templates.length === 0) return "peerSourceAttentionNone";
  const hasRepositoryIdentity = view.templates.some((item) => item.includes("{git_remote}") || item.includes("{git_root}"));
  const hasDirectoryFallback = view.templates.some((item) => item.includes("{cwd}") || item.includes("{dir}"));
  if (!hasRepositoryIdentity && hasDirectoryFallback) return "peerSourceAttentionCwd";
  if (hasRepositoryIdentity && !hasDirectoryFallback) return "peerSourceAttentionGit";
  return "peerSourceAttentionMixed";
}

export function PeerSourceCard(props: {
  view: PeerSourceState;
  busy: boolean;
  initializing: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSelect: (choice: PeerSourceView["recommended"]) => void;
  t: Translation;
}) {
  const { view, busy, initializing, open, onOpenChange, onSelect, t } = props;
  if (!isPeerSourceView(view)) return <section className="ovm-card" aria-label={t("peerSourceTitle")}><h2>{t("peerSourceTitle")}</h2><p className="ovm-warning" role="alert">{t("configSourceUnavailable")}</p></section>;
  const choices: Array<{ value: PeerSourceView["recommended"]; label: string }> = [
    { value: "git-directory", label: t("peerSourceGitDirectory") },
    { value: "git", label: t("peerSourceGit") },
    { value: "cwd", label: t("peerSourceCwd") },
    { value: "none", label: t("peerSourceNone") },
  ];
  const current = choices.find((item) => item.value === view.choice)
    ?? { value: "git" as const, label: t("peerSourceCustom") };
  const locked = busy || initializing || view.origin === "env" || view.origin === "workspace";
  const items: MenuItem[] = choices.map((item) => ({ id: item.value, label: item.label, disabled: locked }));
  const attention = attentionKey(view);
  return (
    <section className="ovm-card" aria-label={t("peerSourceTitle")}>
      <h2>{t("peerSourceTitle")}</h2>
      {/* A rule, not a per-session value: the official plugin derives one peer
          per session from that session's directory, so this decides the shape
          of every derivation rather than naming one project. */}
      <p className="ovm-hint">{t("peerSourceHint")}</p>
      <div className="ovm-field">
        <span className="ovm-fieldLabel" id="ovm-peer-source-label">{t("peerSourceLabel")}</span>
        <Menu
          open={open}
          align="start"
          selection="check"
          selectedId={view.choice}
          items={items}
          onClose={() => onOpenChange(false)}
          onSelect={(id: string) => {
            onOpenChange(false);
            if (id === view.choice) return;
            onSelect(id as PeerSourceView["recommended"]);
          }}
          anchor={(
            <button
              type="button"
              className="ovm-select"
              aria-haspopup="menu"
              aria-expanded={open}
              aria-labelledby="ovm-peer-source-label"
              disabled={locked}
              onClick={() => onOpenChange(!open)}
            >
              <span>{current.label}</span>
              <IconChevronDownOutlineRegular size={14} />
            </button>
          )}
        />
      </div>
      <p className="ovm-hint ovm-ruleNote"><code>{view.templates.length === 0 ? "[]" : view.templates.join(" → ")}</code> · {t(SOURCE_KEYS[view.origin])}</p>
      {view.origin === "ov.conf" || view.origin === "host" ? <p className="ovm-hint">{t("configExternalDraftNotice")}</p> : null}
      {view.runtimeState === "unknown" || view.runtimeState === "pending" ? <p className="ovm-hint">{t(view.runtimeState === "unknown" ? "configRuntimeUnknown" : "configRuntimePending")}</p> : null}
      {view.origin === "env" ? <p className="ovm-warning" role="alert">{t("envOverrideWarning", { variable: "OPENVIKING_PEER_SOURCE" })}</p> : null}
      {view.origin === "workspace" ? <p className="ovm-warning" role="alert">{t("tuningWorkspaceWarning", { keys: "peer.source" })}</p> : null}
      {view.sharedValue !== "" ? <p className="ovm-hint">{t("peerSourceSharedNote", { value: view.sharedValue })}</p> : null}
      {attention === undefined ? null : <p className="ovm-warning" role="alert">{t(attention)}</p>}
    </section>
  );
}
