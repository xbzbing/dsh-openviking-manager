import type { ReactNode } from "react";
import type { Translation } from "./i18n.js";
import { KnobCard, KnobField, useKnobAcknowledgement, type KnobDiff } from "./knob-card.js";
import { MenuSelect } from "./menu-select.js";
import { SOURCE_KEYS, isConfigSource, isConfigRuntimeState, type ConfigSource, type ConfigRuntimeState } from "./view-keys.js";

export interface RecallTuningKnobView<T> {
  value: T;
  source: Exclude<ConfigSource, "ovcli">;
  configured: boolean;
  envOverride: string;
  workspaceLayer: string;
  envVar: string;
  default: T;
  pinned: boolean;
}

export interface RecallTuningView {
  scoreThreshold: RecallTuningKnobView<number>;
  recallLimit: RecallTuningKnobView<number>;
  recallQueryExpansion: RecallTuningKnobView<"auto" | "off">;
  recallExcludeUris: RecallTuningKnobView<string[]>;
  recallEventsDecayProtection: RecallTuningKnobView<string>;
  timeoutMs: RecallTuningKnobView<number>;
  recallContextTimeoutMs: RecallTuningKnobView<number>;
  restartPending: boolean;
  runtimeState?: ConfigRuntimeState;
  /** Pinned knobs no layer supplies yet — written once on first load. */
  initPatch: { scoreThreshold?: number; recallLimit?: number; recallQueryExpansion?: "auto" | "off"; recallExcludeUris?: string[]; timeoutMs?: number; recallContextTimeoutMs?: number };
}

/** Field state held between loads: a string so "empty" can mean "official
 * default" — which the server turns back into an absent key. */
export interface RecallTuningDraft {
  scoreThreshold: string;
  recallLimit: string;
  recallQueryExpansion: "auto" | "off";
  recallExcludeUris: string;
  recallEventsDecayProtection: string;
  timeoutMs: string;
  recallContextTimeoutMs: string;
}

const RECALL_KEYS = [
  "scoreThreshold", "recallLimit", "recallQueryExpansion", "recallExcludeUris",
  "recallEventsDecayProtection", "timeoutMs", "recallContextTimeoutMs",
] as const;

const LABELS = {
  scoreThreshold: "scoreThresholdLabel",
  recallLimit: "recallLimitLabel",
  recallQueryExpansion: "queryExpansionLabel",
  recallExcludeUris: "excludeUrisLabel",
  recallEventsDecayProtection: "decayLabel",
  timeoutMs: "timeoutMsLabel",
  recallContextTimeoutMs: "recallContextTimeoutMsLabel",
} as const;

const HINTS = {
  scoreThreshold: "scoreThresholdHint",
  recallLimit: "recallLimitHint",
  recallQueryExpansion: "queryExpansionHint",
  recallExcludeUris: "excludeUrisHint",
  recallEventsDecayProtection: "decayHint",
  timeoutMs: "timeoutMsHint",
  recallContextTimeoutMs: "recallContextTimeoutMsHint",
} as const;

/** The draft holds the file value, so a diff against the loaded snapshot is the
 * same "what will be written" view the commit card shows. */
function draftDiffs(draft: RecallTuningDraft, baseline: RecallTuningDraft, t: Translation): KnobDiff[] {
  const inherited = t("commitTuningInheritShort");
  const shown = (key: keyof RecallTuningDraft, value: string): string => {
    if (key === "recallQueryExpansion") return t(value === "off" ? "queryExpansionOff" : "queryExpansionAuto");
    return value === "" ? inherited : value;
  };
  return RECALL_KEYS
    .filter((key) => draft[key] !== baseline[key])
    .map((key) => ({ key, before: shown(key, baseline[key]), after: shown(key, draft[key]) }));
}

export function TuningCard(props: {
  view: RecallTuningView;
  draft: RecallTuningDraft;
  /** The draft as loaded from disk; the diff derives from it. */
  baseline: RecallTuningDraft;
  busy: boolean;
  initializing: boolean;
  envVars: string[];
  workspaceLayers: string[];
  onChange: (key: keyof RecallTuningDraft, value: string) => void;
  onSuggest: () => void;
  onSave: () => void;
  t: Translation;
}) {
  const { view, draft, baseline, busy, initializing, envVars, workspaceLayers, onChange, onSuggest, onSave, t } = props;
  const diffs = draftDiffs(draft, baseline, t);
  const [acknowledged, setAcknowledged] = useKnobAcknowledgement(diffs.length);
  const knobs = RECALL_KEYS.map((key) => [key, view[key]] as const);
  if (!knobs.every(([, knob]) => isConfigSource(knob?.source)) || !isConfigRuntimeState(view.runtimeState)) {
    return <section className="ovm-card" aria-label={t("tuningTitle")}><h2>{t("tuningTitle")}</h2><p className="ovm-warning" role="alert">{t("configSourceUnavailable")}</p></section>;
  }
  const locked = (source: ConfigSource): boolean => busy || initializing || source === "env" || source === "workspace";
  const field = (key: typeof RECALL_KEYS[number], control: (describedBy: string) => ReactNode): ReactNode => {
    const knob = view[key];
    const warnings: string[] = [];
    if (knob.source === "env") warnings.push(t("tuningEnvWarning", { vars: knob.envVar }));
    if (knob.source === "workspace") warnings.push(t("tuningWorkspaceWarning", { keys: key }));
    if (knob.source === "ov.conf" || knob.source === "host") warnings.push(t("configExternalDraftNotice"));
    return <KnobField
      key={key}
      id={`ovm-recall-${key}`}
      name={key}
      label={t(LABELS[key])}
      hint={t(HINTS[key])}
      control={control}
      effective={String(knob.value)}
      source={t(SOURCE_KEYS[knob.source])}
      defaultText={String(knob.default)}
      warnings={warnings}
      t={t}
    />;
  };
  const numberInput = (key: typeof RECALL_KEYS[number], attributes: { min: number; max: number; step: number | "any" }) => (describedBy: string): ReactNode => (
    <input
      id={`ovm-recall-${key}`}
      type="number"
      min={attributes.min}
      max={attributes.max}
      step={attributes.step}
      value={draft[key]}
      placeholder={t("commitTuningInherit")}
      disabled={locked(view[key].source)}
      aria-describedby={describedBy}
      onChange={(event) => onChange(key, event.target.value)}
    />
  );
  const notices = <>
    {/* These sit outside the fold: a closed panel must not hide that the file
        value is not the effective one. */}
    {envVars.length > 0 ? <p className="ovm-warning" role="alert">{t("tuningEnvWarning", { vars: envVars.join(", ") })}</p> : null}
    {workspaceLayers.length > 0 ? <p className="ovm-warning" role="alert">{t("tuningWorkspaceWarning", { keys: workspaceLayers.join(", ") })}</p> : null}
  </>;
  return <KnobCard
    t={t}
    title={t("tuningTitle")}
    intro={t("tuningIntro")}
    runtimeState={view.runtimeState}
    busy={busy || initializing}
    dirtyCount={diffs.length}
    diffs={diffs}
    footnote={t("tuningSharedRestoreNote")}
    acknowledged={acknowledged}
    onAcknowledge={setAcknowledged}
    actions={<button type="button" className="ovm-secondary" disabled={busy || initializing} onClick={onSuggest}>{t("knobSuggest")}</button>}
    saveLabel={t("saveTuning")}
    canSave={diffs.length > 0 && acknowledged}
    onSubmit={onSave}
    notices={notices}
  >
    {field("scoreThreshold", numberInput("scoreThreshold", { min: 0, max: 1, step: "any" }))}
    {field("recallLimit", numberInput("recallLimit", { min: 1, max: 50, step: 1 }))}
    {field("recallQueryExpansion", (describedBy) => <MenuSelect
      id="ovm-recall-recallQueryExpansion"
      label={t("queryExpansionLabel")}
      value={draft.recallQueryExpansion}
      disabled={locked(view.recallQueryExpansion.source)}
      describedBy={describedBy}
      options={[{ value: "auto", label: t("queryExpansionAuto") }, { value: "off", label: t("queryExpansionOff") }]}
      onChange={(next) => onChange("recallQueryExpansion", next === "off" ? "off" : "auto")}
    />)}
    {field("recallExcludeUris", (describedBy) => <textarea
      id="ovm-recall-recallExcludeUris"
      rows={4}
      value={draft.recallExcludeUris}
      placeholder="viking://"
      disabled={locked(view.recallExcludeUris.source)}
      aria-describedby={describedBy}
      onChange={(event) => onChange("recallExcludeUris", event.target.value)}
    />)}
    {field("recallEventsDecayProtection", (describedBy) => <input
      id="ovm-recall-recallEventsDecayProtection"
      value={draft.recallEventsDecayProtection}
      placeholder="30d"
      disabled={locked(view.recallEventsDecayProtection.source)}
      aria-describedby={describedBy}
      onChange={(event) => onChange("recallEventsDecayProtection", event.target.value)}
    />)}
    {field("timeoutMs", numberInput("timeoutMs", { min: 1000, max: 300000, step: 500 }))}
    {field("recallContextTimeoutMs", numberInput("recallContextTimeoutMs", { min: 0, max: 600000, step: 500 }))}
  </KnobCard>;
}
