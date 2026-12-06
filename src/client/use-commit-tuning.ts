import { useEffect, useRef, useState } from "react";
import type { TranslationKey } from "./i18n.js";
import { COMMIT_KEYS, EMPTY_COMMIT_DRAFT, SUGGESTED_COMMIT_DRAFT, CommitRequestError, commitUrl, draftValues, fileDraft, requestCommit,
  type CommitDraft, type CommitKey, type CommitView, type SavedCommitResult } from "./commit-tuning-model.js";

/** One lease per endpoint/workspace: even fetch implementations that ignore
 * abort cannot let old responses publish into a newly selected workspace. */
export function useCommitTuning(apiPrefix: string, fetchFn: typeof fetch, cwd?: string) {
  const [view, setView] = useState<CommitView>();
  const [draft, setDraft] = useState<CommitDraft>(EMPTY_COMMIT_DRAFT);
  const [busy, setBusy] = useState(true);
  const [status, setStatus] = useState<TranslationKey | "">("commitTuningLoading");
  const [acknowledged, setAcknowledged] = useState(false);
  const latest = useRef({ apiPrefix, cwd, fetchFn });
  latest.current = { apiPrefix, cwd, fetchFn };
  const lease = useRef<{ url: string; controller: AbortController; inFlight: boolean; apiPrefix: string; cwd?: string; fetchFn: typeof fetch }>(undefined);
  const current = (session: NonNullable<typeof lease.current>) => lease.current === session && !session.controller.signal.aborted
    && latest.current.apiPrefix === session.apiPrefix && latest.current.cwd === session.cwd && latest.current.fetchFn === session.fetchFn;

  useEffect(() => {
    const controller = new AbortController();
    setView(undefined); setDraft(EMPTY_COMMIT_DRAFT); setBusy(true); setStatus("commitTuningLoading"); setAcknowledged(false);
    let url: string;
    try { url = commitUrl(apiPrefix, cwd); }
    catch { setBusy(false); setStatus("commitTuningError"); return () => controller.abort(); }
    const session = { url, controller, inFlight: true, apiPrefix, cwd, fetchFn };
    lease.current = session;
    void (async () => {
      try {
        const next = await requestCommit(fetchFn, url, controller.signal);
        if (!current(session)) return;
        setView(next); if (next.kind === "ready") setDraft(fileDraft(next));
        setStatus(next.kind === "ready" ? "" : "commitTuningUnavailable");
      } catch { if (current(session)) setStatus("commitTuningError"); }
      finally { if (current(session)) { session.inFlight = false; setBusy(false); } }
    })();
    return () => { controller.abort(); if (lease.current === session) lease.current = undefined; };
  }, [apiPrefix, cwd, fetchFn]);

  const baseline = view?.kind === "ready" ? fileDraft(view) : EMPTY_COMMIT_DRAFT;
  const dirty = COMMIT_KEYS.filter((key) => draft[key] !== baseline[key]);
  const readyLease = lease.current !== undefined && current(lease.current);
  const blocked = busy || !readyLease;
  function change(key: CommitKey, value: string) {
    if (blocked) return;
    setDraft((before) => ({ ...before, [key]: value })); setAcknowledged(false); setStatus("");
  }
  function replaceDraft(next: CommitDraft) {
    if (blocked) return;
    setDraft(next); setAcknowledged(false); setStatus("");
  }
  async function reread() {
    const session = lease.current;
    if (!session || !current(session) || session.inFlight) return;
    session.inFlight = true; setBusy(true); setAcknowledged(false); setStatus("commitTuningLoading");
    try {
      const next = await requestCommit(fetchFn, session.url, session.controller.signal);
      if (!current(session)) return;
      setView(next); if (next.kind === "ready") setDraft(fileDraft(next));
      setStatus(next.kind === "ready" ? "" : "commitTuningUnavailable");
    } catch { if (current(session)) { setView(undefined); setStatus("commitTuningError"); } }
    finally { if (current(session)) { session.inFlight = false; setBusy(false); } }
  }
  async function save() {
    const session = lease.current;
    const values = draftValues(draft);
    if (!session || !current(session) || session.inFlight || view?.kind !== "ready" || !acknowledged || dirty.length === 0) return;
    if (!values) { setStatus("commitTuningInvalid"); return; }
    session.inFlight = true; setBusy(true); setStatus("commitTuningSaving");
    try {
      const next = await requestCommit(fetchFn, session.url, session.controller.signal, { revision: view.revision, values }) as SavedCommitResult;
      if (!current(session)) return;
      if (next.kind === "unavailable") {
        setView(undefined); setAcknowledged(false);
        setStatus(!next.save.changed ? "commitTuningNoChangeUnknown" : next.restart.restarted ? "commitTuningSavedViewUnknown" : "commitTuningSavedPending");
        return;
      }
      setView(next); setDraft(fileDraft(next)); setAcknowledged(false);
      setStatus(!next.save.changed ? "commitTuningNoChange" : next.restart.restarted ? "commitTuningSavedReloaded" : "commitTuningSavedPending");
    } catch (error) {
      if (!current(session)) return;
      setAcknowledged(false);
      if (error instanceof CommitRequestError && error.code === "conflict") {
        try {
          const next = await requestCommit(fetchFn, session.url, session.controller.signal);
          if (!current(session)) return;
          setView(next);
          if (next.kind === "ready") {
            const refreshed = fileDraft(next);
            for (const key of dirty) refreshed[key] = draft[key];
            setDraft(refreshed); setStatus("commitTuningConflict");
          } else setStatus("commitTuningUnavailable");
        } catch { if (current(session)) { setView(undefined); setStatus("commitTuningError"); } }
      } else {
        setStatus(error instanceof CommitRequestError && error.code === "invalid" ? "commitTuningInvalid"
          : error instanceof CommitRequestError && error.code === "unavailable" ? "commitTuningUnavailable" : "commitTuningError");
        // An unknown PUT outcome must be reread before any further write.
        if (!(error instanceof CommitRequestError) || error.code !== "invalid") setView(undefined);
      }
    } finally { if (current(session)) { session.inFlight = false; setBusy(false); } }
  }
  return { view: readyLease ? view : undefined, draft, busy, blocked, status, acknowledged, setAcknowledged, dirty, change, save, reread,
    suggest: () => replaceDraft(SUGGESTED_COMMIT_DRAFT), inherit: () => replaceDraft(EMPTY_COMMIT_DRAFT) };
}
