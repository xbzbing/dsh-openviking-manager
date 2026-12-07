import type { Translation } from "./i18n.js";

/** What the `/version` route reports: the installed version and, after a check,
 * the latest published one. */
export interface VersionView {
  current: string;
  repositoryUrl?: string;
  latest?: string;
  updateAvailable: boolean;
  releaseUrl?: string;
  checkedRemote: boolean;
  error?: string;
}

/** Title and about box: the page heading, the installed version tag and the
 * update/repository actions. Kept apart from the configuration form because it
 * reads nothing the form owns. */
export function ManagerHeader(props: {
  version?: VersionView;
  versionStatus: string;
  checkingVersion: boolean;
  onCheckUpdates: () => void;
  t: Translation;
}) {
  const { version, versionStatus, checkingVersion, onCheckUpdates, t } = props;
  return <header className="ovm-header">
    <div className="ovm-headerMain">
      <p className="ovm-eyebrow">{t("eyebrow")}</p>
      <div className="ovm-titleRow"><h1>{t("title")}</h1>{version?.current !== undefined ? <span className="ovm-versionTag">v{version.current}</span> : null}</div>
      <p className="ovm-intro">{t("intro")}</p>
    </div>
    <aside className="ovm-about" aria-label={t("aboutTitle")}>
      <div className="ovm-aboutActions">
        {version?.repositoryUrl !== undefined ? <a href={version.repositoryUrl} title={version.repositoryUrl} target="_blank" rel="noreferrer">{t("openRepository")}</a> : null}
        <button type="button" className="ovm-secondary" onClick={onCheckUpdates} disabled={checkingVersion}>{t("checkUpdates")}</button>
        {version?.updateAvailable && version.releaseUrl !== undefined ? <a href={version.releaseUrl} target="_blank" rel="noreferrer">{t("viewRelease")}</a> : null}
      </div>
      {versionStatus !== "" ? <p className={version?.error !== undefined ? "ovm-warning" : "ovm-aboutStatus"} role="status">{versionStatus}</p> : null}
    </aside>
  </header>;
}
