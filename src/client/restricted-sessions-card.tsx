import type { Translation } from "./i18n.js";
import { MenuSelect } from "./menu-select.js";
import { isMemoryMode, SESSION_MODE_ORDER, type MemoryMode, type RestrictedModeState } from "./session-mode.js";

/** The admission modes a session can have. Subagents and automation tasks are
 * sessions the host classified, so their default is a preference here rather
 * than an explicit per-session choice. The server reports whether read-only is
 * enforceable; older official plugins keep only full/off. */
export type RestrictedMode = MemoryMode;

/** Parse a persisted mode; anything else means the card stays hidden. */
export function restrictedModeOf(value: unknown): RestrictedMode | undefined {
  return isMemoryMode(value) ? value : undefined;
}

const RESTRICTED_MODE_LABEL_KEYS = {
  off: "restrictedOff",
  "read-only": "restrictedReadOnly",
  full: "restrictedFull",
} as const;

const RESTRICTED_MODE_OPTIONS = (t: Translation, modes: readonly RestrictedMode[]) =>
  SESSION_MODE_ORDER.filter((mode) => modes.includes(mode)).map((mode) => ({
    value: mode,
    label: t(RESTRICTED_MODE_LABEL_KEYS[mode]),
  }));

/** Defaults for the session kinds the host classified. */
export interface RestrictedModes {
  subagentMode: RestrictedMode;
  automationMode: RestrictedMode;
}

/** The defaults subagents and automation tasks start from; both are saved as
 * one preference write so a single save reports one outcome. */
export function RestrictedSessionsCard(props: {
  value: RestrictedModeState;
  busy: boolean;
  status: string;
  onChange: (field: keyof RestrictedModes, mode: MemoryMode) => void;
  t: Translation;
  modes: readonly RestrictedMode[];
}) {
  const { value, busy, status, onChange, t, modes } = props;
  return <section className="ovm-card" aria-label={t("restrictedTitle")}>
    <h2>{t("restrictedTitle")}</h2>
    <div className="ovm-restricted">
      <div className="ovm-tuningField">
        <label htmlFor="ovm-restricted-subagent">{t("restrictedSubagentLabel")}</label>
        <MenuSelect
          id="ovm-restricted-subagent"
          label={t("restrictedSubagentLabel")}
          describedBy="ovm-restricted-subagent-hint"
          value={value.effective.subagentMode}
          disabled={busy}
          options={RESTRICTED_MODE_OPTIONS(t, modes)}
          onChange={(next) => {
            const mode = restrictedModeOf(next);
            if (mode && modes.includes(mode)) onChange("subagentMode", mode);
          }}
        />
        <p className="ovm-hint" id="ovm-restricted-subagent-hint">{t("restrictedSubagentHint")}</p>
      </div>
      <div className="ovm-tuningField">
        <label htmlFor="ovm-restricted-automation">{t("restrictedAutomationLabel")}</label>
        <MenuSelect
          id="ovm-restricted-automation"
          label={t("restrictedAutomationLabel")}
          describedBy="ovm-restricted-automation-hint"
          value={value.effective.automationMode}
          disabled={busy}
          options={RESTRICTED_MODE_OPTIONS(t, modes)}
          onChange={(next) => {
            const mode = restrictedModeOf(next);
            if (mode && modes.includes(mode)) onChange("automationMode", mode);
          }}
        />
        <p className="ovm-hint" id="ovm-restricted-automation-hint">{t("restrictedAutomationHint")}</p>
      </div>
    </div>
    <p className="ovm-hint ovm-isolationHint">{t("restrictedHint")}</p>
    {status !== "" ? <p className="ovm-status" role="status">{status}</p> : null}
  </section>;
}
