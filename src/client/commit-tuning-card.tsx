import type { Translation } from "./i18n.js";
import { COMMIT_KEYS, COMMIT_ENV, invalidDraftKeys } from "./commit-tuning-model.js";
import { KnobCard, KnobField, type KnobDiff } from "./knob-card.js";
import { MenuSelect } from "./menu-select.js";
import { useCommitTuning } from "./use-commit-tuning.js";

const LABELS = { commitTokenThreshold: "commitTuningLimitTitle", commitIdleSeconds: "commitTuningIdleLabel", autoCommitOnCompact: "commitTuningCompactLabel" } as const;
const HINTS = { commitTokenThreshold: "commitTuningLimitHelp", commitIdleSeconds: "commitTuningIdleHint", autoCommitOnCompact: "commitTuningCompactHint" } as const;
const ERRORS = { commitTokenThreshold: "commitTuningTokenInvalid", commitIdleSeconds: "commitTuningIdleInvalid", autoCommitOnCompact: "commitTuningCompactInvalid" } as const;
const SOURCES = { env: "commitTuningSourceEnv", workspace: "commitTuningSourceWorkspace", "plugin.dsh": "commitTuningSourceDsh", plugin: "commitTuningSourceShared", "ov.conf": "commitTuningSourceLegacy", host: "commitTuningSourceHost", default: "commitTuningSourceDefault" } as const;

export function CommitTuningCard({ apiPrefix, fetchFn, t, disabled = false, cwd }: {
  apiPrefix: string; fetchFn: typeof fetch; t: Translation; disabled?: boolean; cwd?: string;
}) {
  const state = useCommitTuning(apiPrefix, fetchFn, cwd);
  const { view, draft, dirty, status, acknowledged } = state;
  const blocked = disabled || state.blocked;
  const invalidKeys = invalidDraftKeys(draft);
  const invalidDraft = invalidKeys.length > 0;
  const inherited = t("commitTuningInheritShort");
  const diffs: KnobDiff[] = view?.kind === "ready" ? dirty.map((key) => ({
    key,
    before: view.knobs[key].fileValue === null ? inherited : String(view.knobs[key].fileValue),
    after: draft[key] === "" ? inherited : draft[key],
  })) : [];
  return <KnobCard
    t={t}
    title={t("commitTuningTitle")}
    intro={t("commitTuningIntro")}
    runtimeState={view?.kind === "ready" ? view.runtimeState : undefined}
    busy={blocked}
    dirtyCount={diffs.length}
    status={status === "" ? "" : t(status)}
    diffs={diffs}
    footnote={t("commitTuningInheritHint")}
    extraRisk={t("commitTuningReloadRiskExtra")}
    acknowledged={acknowledged}
    onAcknowledge={state.setAcknowledged}
    actions={<>
      <button type="button" className="ovm-secondary" disabled={blocked} onClick={state.suggest}>{t("knobSuggest")}</button>
      <button type="button" className="ovm-secondary" disabled={blocked} onClick={state.inherit}>{t("commitTuningRestore")}</button>
    </>}
    saveLabel={t("commitTuningSave")}
    canSave={diffs.length > 0 && acknowledged && !invalidDraft}
    onSubmit={() => { void state.save(); }}
    ready={view?.kind === "ready"}
    footer={<div className="ovm-actions"><button type="button" className="ovm-secondary" disabled={blocked} onClick={() => void state.reread()}>{t("commitTuningReread")}</button></div>}
  >
    {view?.kind === "ready" ? COMMIT_KEYS.map((key) => {
      const knob = view.knobs[key];
      const fieldInvalid = invalidKeys.includes(key);
      const warnings: string[] = [];
      if (knob.source === "env") warnings.push(t("commitTuningEnvOverride", { variable: COMMIT_ENV[key] }));
      if (knob.source === "workspace") warnings.push(t("commitTuningWorkspaceOverride"));
      if (knob.source === "ov.conf") warnings.push(t("commitTuningLegacyOverride"));
      if (knob.source === "host") warnings.push(t("commitTuningHostOverride"));
      return <KnobField
        key={key}
        id={`ovm-commit-${key}`}
        name={key}
        label={t(LABELS[key])}
        hint={t(HINTS[key])}
        effective={String(knob.value)}
        source={t(SOURCES[knob.source])}
        defaultText={String(knob.default)}
        warnings={warnings}
        error={fieldInvalid ? t(ERRORS[key]) : undefined}
        t={t}
        control={(describedBy) => key === "autoCommitOnCompact"
          ? <MenuSelect
            id={`ovm-commit-${key}`}
            label={t(LABELS[key])}
            value={draft[key]}
            disabled={blocked}
            invalid={fieldInvalid}
            describedBy={describedBy}
            options={[{ value: "", label: t("commitTuningInherit") }, { value: "true", label: t("commitTuningEnabled") }, { value: "false", label: t("commitTuningDisabled") }]}
            onChange={(next) => state.change(key, next)}
          />
          : <input
            id={`ovm-commit-${key}`}
            type="number"
            step={1}
            min={key === "commitTokenThreshold" ? 1000 : 0}
            max={key === "commitTokenThreshold" ? 1000000 : 604800}
            value={draft[key]}
            placeholder={t("commitTuningInherit")}
            disabled={blocked}
            aria-invalid={fieldInvalid}
            aria-describedby={describedBy}
            onChange={(event) => state.change(key, event.target.value)}
          />}
      />;
    }) : null}
  </KnobCard>;
}
