import { useId } from "react";
import type { Translation } from "./i18n.js";
import { COMMIT_KEYS, COMMIT_ENV, draftValues } from "./commit-tuning-model.js";
import { useCommitTuning } from "./use-commit-tuning.js";

export function CommitTuningCard({ apiPrefix, fetchFn, t, disabled = false, cwd }: {
  apiPrefix: string; fetchFn: typeof fetch; t: Translation; disabled?: boolean; cwd?: string;
}) {
  const state = useCommitTuning(apiPrefix, fetchFn, cwd);
  const instance = useId();
  const { view, draft, dirty, status, acknowledged } = state;
  const blocked = disabled || state.blocked;
  const invalidDraft = draftValues(draft) === null;
  const actionStatus = status !== "" && !["commitTuningLoading", "commitTuningError", "commitTuningUnavailable"].includes(status);
  const sources = { env: "commitTuningSourceEnv", workspace: "commitTuningSourceWorkspace", "plugin.dsh": "commitTuningSourceDsh", plugin: "commitTuningSourceShared", default: "commitTuningSourceDefault" } as const;
  const labels = { commitTokenThreshold: "commitTuningLimitTitle", commitIdleSeconds: "commitTuningIdleLabel", autoCommitOnCompact: "commitTuningCompactLabel" } as const;
  const hints = { commitTokenThreshold: "commitTuningLimitHelp", commitIdleSeconds: "commitTuningIdleHint", autoCommitOnCompact: "commitTuningCompactHint" } as const;
  return <section className="ovm-card" aria-label={t("commitTuningTitle")} aria-busy={state.busy}>
    <h2>{t("commitTuningTitle")}</h2>
    <p className="ovm-hint">{t("commitTuningIntro")}</p>
    <p role={actionStatus ? "status" : undefined} aria-live="polite" className="ovm-status">{status ? t(status) : ""}</p>
    {view?.kind === "ready" ? <>
      {view.restartPending ? <p className="ovm-warning">{t("commitTuningPending")}</p> : null}
      <form onSubmit={(event) => { event.preventDefault(); if (!blocked) void state.save(); }}>
        <div className="ovm-tuningGrid">
          {COMMIT_KEYS.map((key) => {
            const knob = view.knobs[key];
            return <div className="ovm-tuningField" key={key}>
              <label htmlFor={`${instance}-${key}-input`}>{t(labels[key])}</label>
              {key === "autoCommitOnCompact" ? <select id={`${instance}-${key}-input`} value={draft[key]} disabled={blocked} aria-describedby={`${instance}-${key}-hint ${instance}-${key}-effective`} onChange={(event) => state.change(key, event.target.value)}>
                <option value="">{t("commitTuningInherit")}</option><option value="true">{t("commitTuningEnabled")}</option><option value="false">{t("commitTuningDisabled")}</option>
              </select> : <input id={`${instance}-${key}-input`} type="number" step={1} min={key === "commitTokenThreshold" ? 1000 : 0} max={key === "commitTokenThreshold" ? 1000000 : 604800}
                value={draft[key]} placeholder={t("commitTuningInherit")} disabled={blocked} aria-describedby={`${instance}-${key}-hint ${instance}-${key}-effective`} onChange={(event) => state.change(key, event.target.value)} />}
              <p className="ovm-hint" id={`${instance}-${key}-hint`}>{t(hints[key])}</p>
              <p className="ovm-hint" id={`${instance}-${key}-effective`}>{t("commitTuningEffective", { value: String(knob.value), source: t(sources[knob.source]) })}</p>
              <p className="ovm-hint">{t("commitTuningOfficialDefault", { value: String(knob.default) })}</p>
              {knob.source === "env" ? <p className="ovm-warning">{t("commitTuningEnvOverride", { variable: COMMIT_ENV[key] })}</p> : null}
              {knob.source === "workspace" ? <p className="ovm-warning">{t("commitTuningWorkspaceOverride")}</p> : null}
            </div>;
          })}
        </div>
        <p className="ovm-hint">{t("commitTuningInheritHint")}</p>
        <div className="ovm-actions">
          <button type="button" className="ovm-secondary" disabled={blocked} onClick={state.suggest}>{t("commitTuningSuggest")}</button>
          <button type="button" className="ovm-secondary" disabled={blocked} onClick={state.inherit}>{t("commitTuningRestore")}</button>
        </div>
        {dirty.length > 0 ? <div>
          <p className="ovm-hint">{t("commitTuningDraftChanges")}</p>
          <ul className="ovm-workspaceRisks">{dirty.map((key) => <li key={key}>{t("commitTuningDiff", { key, before: view.knobs[key].fileValue === null ? t("commitTuningInheritShort") : String(view.knobs[key].fileValue), after: draft[key] === "" ? t("commitTuningInheritShort") : draft[key] })}</li>)}</ul>
        </div> : null}
        {invalidDraft ? <p className="ovm-warning" aria-live="polite">{t("commitTuningInvalid")}</p> : null}
        <p className="ovm-warning" id={`${instance}-risk`}>{t("commitTuningReloadRisk")}</p>
        <label className="ovm-commitAck"><input type="checkbox" checked={acknowledged} disabled={blocked} aria-describedby={`${instance}-risk`} onChange={(event) => state.setAcknowledged(event.target.checked)} />{t("commitTuningAcknowledge")}</label>
        <div className="ovm-actions"><button type="submit" disabled={blocked || dirty.length === 0 || !acknowledged || invalidDraft}>{t("commitTuningSave")}</button></div>
      </form>
    </> : null}
    <div className="ovm-actions"><button type="button" className="ovm-secondary" disabled={blocked} onClick={() => void state.reread()}>{t("commitTuningReread")}</button></div>
  </section>;
}
