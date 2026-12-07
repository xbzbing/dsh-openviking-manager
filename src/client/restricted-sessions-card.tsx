import type { Translation } from "./i18n.js";
import { MenuSelect } from "./menu-select.js";

/** The three admission modes a session can have. Subagents and automation
 * tasks are sessions the host classified, so their default is a preference
 * here rather than an explicit per-session choice. */
export type RestrictedMode = "full" | "read-only" | "off";

/** Parse a persisted mode; anything else means the card stays hidden. */
export function restrictedModeOf(value: unknown): RestrictedMode | undefined {
  return value === "full" || value === "read-only" || value === "off" ? value : undefined;
}

const RESTRICTED_MODE_OPTIONS = (t: Translation) => [
  { value: "read-only", label: t("restrictedReadOnly") },
  { value: "off", label: t("restrictedOff") },
  { value: "full", label: t("restrictedFull") },
] as const;

/** Defaults for the session kinds the host classified. */
export interface RestrictedModes {
  subagentMode: RestrictedMode;
  automationMode: RestrictedMode;
}

/** The defaults subagents and automation tasks start from; both are saved as
 * one preference write so a single save reports one outcome. */
export function RestrictedSessionsCard(props: {
  value: RestrictedModes;
  busy: boolean;
  status: string;
  onChange: (next: RestrictedModes) => void;
  t: Translation;
}) {
  const { value, busy, status, onChange, t } = props;
  return <section className="ovm-card" aria-label={t("restrictedTitle")}>
    <h2>{t("restrictedTitle")}</h2>
    <div className="ovm-restricted">
      <div className="ovm-tuningField">
        <label htmlFor="ovm-restricted-subagent">{t("restrictedSubagentLabel")}</label>
        <MenuSelect
          id="ovm-restricted-subagent"
          label={t("restrictedSubagentLabel")}
          describedBy="ovm-restricted-subagent-hint"
          value={value.subagentMode}
          disabled={busy}
          options={RESTRICTED_MODE_OPTIONS(t)}
          onChange={(next) => {
            const mode = restrictedModeOf(next);
            if (mode) onChange({ ...value, subagentMode: mode });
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
          value={value.automationMode}
          disabled={busy}
          options={RESTRICTED_MODE_OPTIONS(t)}
          onChange={(next) => {
            const mode = restrictedModeOf(next);
            if (mode) onChange({ ...value, automationMode: mode });
          }}
        />
        <p className="ovm-hint" id="ovm-restricted-automation-hint">{t("restrictedAutomationHint")}</p>
      </div>
    </div>
    <p className="ovm-hint ovm-isolationHint">{t("restrictedHint")}</p>
    {status !== "" ? <p className="ovm-status" role="status">{status}</p> : null}
  </section>;
}
