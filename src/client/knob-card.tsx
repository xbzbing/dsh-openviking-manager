import type { ReactNode } from "react";
import type { Translation } from "./i18n.js";
import { RuntimeStateNotice } from "./runtime-state-notice.js";
import type { ConfigRuntimeState } from "./view-keys.js";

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
  /** Receives the description ids and the field id, so the control never
   * reconstructs an id that can drift from the label's `htmlFor`. */
  control: (describedBy: string, id: string) => ReactNode;
  effective: string;
  source: string;
  defaultText: string;
  warnings?: readonly string[];
  error?: string | undefined;
  t: Translation;
}) {
  const id = props.id;
  const ids = {
    hint: `${id}-hint`,
    effective: `${id}-effective`,
    default: `${id}-default`,
    error: `${id}-error`,
  };
  const describedBy = [ids.hint, ids.effective, ids.default, props.error === undefined ? undefined : ids.error].filter(Boolean).join(" ");
  return (
    <div className="ovm-tuningField">
      <label htmlFor={id}>{props.label}</label>
      {props.control(describedBy, id)}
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
 * fold, field grid, pending diff, save — is the same; only the knobs and the
 * card-specific wording differ. A save is the manager's action; it asks the
 * user for no acknowledgement of what the reload does. */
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
  actions?: ReactNode;
  saveLabel: string;
  canSave: boolean;
  onSubmit: () => void;
  /** Warnings that must stay readable while the panel is folded. */
  notices?: ReactNode;
  /** Card-only controls rendered under the form (e.g. a manual reread). */
  footer?: ReactNode;
  /** False when there is no usable view: no fields and no save. */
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
            {/* Saving these keys writes `plugin.dsh`, which reloads the
                official plugin and commits every open session once. Say so
                while there is something to save, not after the fact. */}
            {props.dirtyCount > 0 ? <p className="ovm-hint">{t("tuningReloadNotice")}</p> : null}
            <div className="ovm-actions">
              {props.actions}
              <button type="submit" disabled={busy || !props.canSave}>{props.saveLabel}</button>
            </div>
          </form>}
          {props.footer}
        </div>
      </details>
      {props.notices}
      <RuntimeStateNotice runtimeState={props.runtimeState} t={props.t} />
    </section>
  );
}
