import { SegmentedControl } from "@deepseek-ai/dsh-client-ui-primitives";
import type { Translation } from "./i18n.js";

/** The composer pill control's two choices, in render order: each owns a panel id. */
const INPUT_PILL_MODES = ["hide", "show"] as const;

/** "Composer pill": whether the OpenViking pill shows in the input row. The
 * setting is page-wide, so the composer picks the saved value up at once. */
export function InputPillCard(props: {
  value: boolean;
  busy: boolean;
  status: string;
  onChange: (show: boolean) => void;
  t: Translation;
}) {
  const { value, busy, status, onChange, t } = props;
  return <section className="ovm-card" aria-label={t("inputPillTitle")}>
    <h2>{t("inputPillTitle")}</h2>
    <SegmentedControl
      id="ovm-inputPill"
      label={t("inputPillLabel")}
      value={value ? "show" : "hide"}
      disabled={busy}
      options={[
        { value: "hide", label: t("inputPillHide") },
        { value: "show", label: t("inputPillShow") },
      ]}
      onChange={(next: string) => onChange(next === "show")}
    />
    {INPUT_PILL_MODES.map((mode) => (
      <div
        key={mode}
        id={`ovm-inputPill-${mode}-panel`}
        role="tabpanel"
        aria-labelledby={`ovm-inputPill-${mode}`}
        hidden={(value ? "show" : "hide") !== mode}
      >
        <p className="ovm-hint ovm-isolationHint">{t("inputPillHint")}</p>
      </div>
    ))}
    {status !== "" ? <p className="ovm-status" role="status">{status}</p> : null}
  </section>;
}
