import { useEffect, useState, type ReactNode } from "react";
import type { Translation } from "./i18n.js";
import { isConfigRuntimeState, type ConfigRuntimeState } from "./view-keys.js";

/** One knob row shared by every tuning card: label, control, what the value
 * actually is right now, where it came from, and what the official default is.
 * Two cards that write the same file must not describe their fields
 * differently. The control receives the ids its description points at, so a
 * screen reader hears the same lines the card renders. */
export function KnobField(props: {
  id: string;
  /** The raw `plugin.dsh` key, shown so it can be copied into the file. */
  name: string;
  label: string;
  hint: string;
  control: (describedBy: string) => ReactNode;
  effective: string;
  source: string;
  defaultText: string;
  warnings?: readonly string[];
  error?: string | undefined;
  t: Translation;
}) {
  const ids = {
    hint: `${props.id}-hint`,
    effective: `${props.id}-effective`,
    default: `${props.id}-default`,
    error: `${props.id}-error`,
  };
  const describedBy = [ids.hint, ids.effective, ids.default, props.error === undefined ? undefined : ids.error].filter(Boolean).join(" ");
  return (
    <div className="ovm-tuningField">
      <label htmlFor={props.id}>{props.label}</label>
      {props.control(describedBy)}
      <p className="ovm-hint" id={ids.hint}>{props.hint}</p>
      <p className="ovm-hint" id={ids.effective}>{props.t("knobEffective", { value: props.effective, source: props.source })}</p>
      <p className="ovm-hint" id={ids.default}>{props.t("knobDefault", { value: props.defaultText })}</p>
      <p className="ovm-hint"><code className="ovm-knobKey">{props.name}</code></p>
      {(props.warnings ?? []).map((warning) => <p className="ovm-warning" key={warning}>{warning}</p>)}
      {props.error === undefined ? null : <p className="ovm-warning" id={ids.error} role="alert">{props.error}</p>}
    </div>
  );
}

export interface KnobDiff {
  key: string;
  before: string;
  after: string;
}

/** The card frame both tuning cards render into. Saving either card writes
 * `plugin.dsh` in the same file and reloads the official plugin, so the frame —
 * fold, field grid, pending diff, reload risk, acknowledgement, save — is the
 * same; only the knobs and the card-specific wording differ. */
export function KnobCard(props: {
  t: Translation;
  title: string;
  intro: string;
  runtimeState?: ConfigRuntimeState;
  busy: boolean;
  dirtyCount: number;
  status?: string;
  children: ReactNode;
  diffs: readonly KnobDiff[];
  /** How clearing a field behaves — the same explanation on both cards. */
  footnote?: string;
  /** Card-specific risk appended under the shared reload risk. */
  extraRisk?: string | undefined;
  acknowledged: boolean;
  onAcknowledge: (value: boolean) => void;
  actions?: ReactNode;
  saveLabel: string;
  canSave: boolean;
  onSubmit: () => void;
  /** Warnings that must stay readable while the panel is folded. */
  notices?: ReactNode;
  /** Card-only controls rendered under the form (e.g. a manual reread). */
  footer?: ReactNode;
  /** False when there is no usable view: no fields, no save, no acknowledgement. */
  ready?: boolean;
}) {
  const { t, busy } = props;
  return (
    <section className="ovm-card" aria-label={props.title}>
      <details className="ovm-tuning ovm-collapse">
        <summary>
          <h2>{props.title}</h2>
          {props.dirtyCount > 0 ? <span className="ovm-knobBadge">{t("knobDirty", { count: String(props.dirtyCount) })}</span> : null}
        </summary>
        <div className="ovm-collapseContent">
          <p className="ovm-hint ovm-tuningIntro">{props.intro}</p>
          {props.status === undefined || props.status === "" ? null : <p role="status" aria-live="polite" className="ovm-status">{props.status}</p>}
          {props.ready === false ? null : <form onSubmit={(event) => { event.preventDefault(); if (props.canSave) props.onSubmit(); }}>
            <div className="ovm-tuningGrid">{props.children}</div>
            {props.diffs.length > 0 ? <div>
              <p className="ovm-hint">{t("knobDiffs")}</p>
              <ul className="ovm-workspaceRisks">{props.diffs.map((diff) => <li key={diff.key}>{t("knobDiff", { key: diff.key, before: diff.before, after: diff.after })}</li>)}</ul>
            </div> : null}
            {props.footnote === undefined ? null : <p className="ovm-hint">{props.footnote}</p>}
            <p className="ovm-warning" id="ovm-knob-risk">{t("knobReloadRisk")}{props.extraRisk === undefined ? "" : ` ${props.extraRisk}`}</p>
            <label className="ovm-commitAck">
              <input type="checkbox" checked={props.acknowledged} disabled={busy} aria-describedby="ovm-knob-risk"
                onChange={(event) => props.onAcknowledge(event.target.checked)} />
              {t("knobAcknowledge")}
            </label>
            <div className="ovm-actions">
              {props.actions}
              <button type="submit" disabled={busy || !props.canSave}>{props.saveLabel}</button>
            </div>
          </form>}
          {props.footer}
        </div>
      </details>
      {props.notices}
      {isConfigRuntimeState(props.runtimeState) && props.runtimeState !== "confirmed-plan"
        ? <p className="ovm-warning">{t(props.runtimeState === "unknown" ? "configRuntimeUnknown" : "configRuntimePending")}</p>
        : null}
    </section>
  );
}

/** Acknowledgement is per draft: a save that lands resets it, so the next change
 * has to be acknowledged again instead of inheriting consent. */
export function useKnobAcknowledgement(dirtyCount: number): [boolean, (value: boolean) => void] {
  const [acknowledged, setAcknowledged] = useState(false);
  useEffect(() => { if (dirtyCount === 0) setAcknowledged(false); }, [dirtyCount]);
  return [acknowledged, setAcknowledged];
}
