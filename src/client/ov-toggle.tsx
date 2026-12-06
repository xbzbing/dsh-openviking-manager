import { useEffect, useId, useRef, useState } from "react";
import type { Translate } from "@deepseek-ai/dsh-client-ui-slots";
import type { TranslationKey } from "./i18n.js";
import { useShowInputToggle } from "./ui-preferences.js";

export const DEFAULT_TOGGLE_API_PREFIX = "/plugins/dsh-openviking-manager/api";

interface ToggleEnvelope {
  ok?: boolean;
  value?: { sessionId?: unknown; enabled?: unknown; available?: unknown; mode?: unknown; canRead?: unknown; canWrite?: unknown };
  code?: string;
}

type MemoryMode = "full" | "read-only" | "off";
type ToggleResult = { kind: "available"; enabled: boolean; mode: MemoryMode } | { kind: "unavailable" } | { kind: "failed" };

function isMemoryMode(mode: unknown): mode is MemoryMode {
  return mode === "full" || mode === "read-only" || mode === "off";
}

export interface OpenVikingToggleProps {
  sessionId: string;
  t: Translate<TranslationKey>;
  apiPrefix?: string;
  fetchFn?: typeof fetch;
}

async function requestToggle(
  fetchFn: typeof fetch,
  url: string,
  sessionId: string,
  init?: RequestInit,
): Promise<ToggleResult> {
  const response = await fetchFn(url, init);
  let json: ToggleEnvelope | undefined;
  try {
    json = (await response.json()) as ToggleEnvelope;
  } catch {
    json = undefined;
  }
  // The server's explicit capability refusal is the only "unavailable" claim;
  // transport failures stay retryable instead of permanently disabling the pill.
  if (json?.code === "session-gate-unavailable") return { kind: "unavailable" };
  if (!response.ok || !json || json.ok !== true) return { kind: "failed" };
  // Unknown or missing availability: a 2xx that cannot prove the gate works.
  if (json.value?.available !== true) return { kind: "unavailable" };
  if (json.value.sessionId !== sessionId || typeof json.value.enabled !== "boolean") return { kind: "failed" };
  const { enabled, canRead, canWrite } = json.value;
  // Older servers have only the boolean. An explicit unknown mode must not
  // silently degrade to it, nor may inconsistent capabilities confirm a mode.
  const mode = json.value.mode === undefined ? (enabled ? "full" : "off") : json.value.mode;
  if (!isMemoryMode(mode) || enabled !== (mode !== "off")
    || (canRead !== undefined && canRead !== (mode !== "off"))
    || (canWrite !== undefined && canWrite !== (mode === "full"))) return { kind: "failed" };
  return { kind: "available", enabled, mode };
}

export function OpenVikingToggle({ sessionId, t, apiPrefix = DEFAULT_TOGGLE_API_PREFIX, fetchFn = fetch }: OpenVikingToggleProps) {
  const scope = { sessionId, apiPrefix, fetchFn };
  const [state, setState] = useState({ ...scope, enabled: true, mode: "full" as MemoryMode, available: false, restricted: false });
  const [busy, setBusy] = useState(true);
  const [failed, setFailed] = useState(false);
  const generation = useRef(0);
  const loadAbort = useRef<AbortController | undefined>(undefined);
  const mutationGeneration = useRef<number | undefined>(undefined);
  const currentScope = state.sessionId === sessionId && state.apiPrefix === apiPrefix && state.fetchFn === fetchFn;
  const available = currentScope && state.available;
  const pending = busy || !currentScope;

  useEffect(() => {
    mutationGeneration.current = undefined;
    setState({ ...scope, enabled: true, mode: "full", available: false, restricted: false });
    const load = () => {
      // A focus change must not race a write already in flight.
      if (mutationGeneration.current !== undefined) return;
      const current = ++generation.current;
      loadAbort.current?.abort();
      const controller = new AbortController();
      loadAbort.current = controller;
      setState((previous) => ({ ...previous, available: false }));
      setBusy(true);
      setFailed(false);
      void (async () => {
        try {
          const value = await requestToggle(fetchFn, `${apiPrefix}/session-toggle?sessionId=${encodeURIComponent(sessionId)}`, sessionId, {
            signal: controller.signal,
          });
          if (generation.current !== current) return;
          if (value.kind === "available") setState({ ...scope, enabled: value.enabled, mode: value.mode, available: true, restricted: false });
          // A read failure is retryable, but it must not masquerade as the
          // capability being gone; focus/visibilitychange re-reads clear it.
          else if (value.kind === "failed") setFailed(true);
        } catch {
          // Transport failures are not capability refusals; never show raw
          // diagnostics, but keep the read retryable on focus/visibility change.
          if (generation.current === current) setFailed(true);
        } finally {
          if (generation.current === current) setBusy(false);
        }
      })();
    };
    const onVisibility = () => {
      if (document.visibilityState === "visible") load();
    };
    load();
    window.addEventListener("focus", load);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      ++generation.current;
      loadAbort.current?.abort();
      window.removeEventListener("focus", load);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [apiPrefix, fetchFn, sessionId]);

  const changeMode = async (choice: { enabled: boolean } | { mode: MemoryMode }): Promise<void> => {
    if (pending || !available || mutationGeneration.current !== undefined) return;
    const current = ++generation.current;
    mutationGeneration.current = current;
    loadAbort.current?.abort();
    const controller = new AbortController();
    loadAbort.current = controller;
    setBusy(true);
    setFailed(false);
    try {
      const value = await requestToggle(fetchFn, `${apiPrefix}/session-toggle`, sessionId, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sessionId, ...choice }),
        signal: controller.signal,
      });
      if (generation.current !== current) return;
      if (value.kind === "unavailable") {
        setState((previous) => ({ ...previous, available: false }));
        return;
      }
      if (value.kind === "failed") throw new Error("toggle rejected");
      // Effective policy can be stricter than the user's choice (e.g. a
      // subagent requesting full). Only the server response confirms state.
      const requestedFull = "mode" in choice ? choice.mode === "full" : choice.enabled;
      setState({ ...scope, enabled: value.enabled, mode: value.mode, available: true, restricted: requestedFull && value.mode !== "full" });
      setFailed(false);
    } catch {
      if (generation.current === current) setFailed(true);
    } finally {
      if (mutationGeneration.current === current) mutationGeneration.current = undefined;
      if (generation.current === current) setBusy(false);
    }
  };

  // pending > failed > unavailable: a failed write on a known state says
  // "could not update", a failed read says "could not read", and only a
  // server-confirmed unavailability claims the gate is gone.
  const modeHint = pending
    ? t("toggleLoading")
    : failed ? t(available ? "toggleFailed" : "toggleReadFailed")
      : !available ? t("toggleUnavailable")
        : state.mode === "read-only" ? t("toggleStateReadOnly")
          : t(state.mode === "full" ? "toggleModeFullHint" : "toggleModeOffHint");
  const stateHint = !pending && !failed && available && state.restricted ? `${modeHint} ${t("togglePolicyRestricted")}` : modeHint;
  // aria-disabled keeps the pill focusable so keyboard and screen-reader users
  // reach the reason; changeMode() itself refuses the write. The reason travels via
  // aria-describedby on a visually hidden node, not `title`, which would stack a
  // second native tooltip on the styled bubble.
  const hintId = useId();

  return (
    <div className="ovm-ovToggleControls">
      <button
        type="button"
        className={`ovm-ovToggle${available && state.mode === "off" ? " ovm-ovToggleOff" : ""}${available && state.mode === "read-only" ? " ovm-ovToggleReadOnly" : ""}`}
        aria-pressed={available ? state.enabled : undefined}
        aria-busy={pending}
        aria-label={t("toggleAction")}
        aria-describedby={hintId}
        aria-disabled={pending || !available}
        data-ovm-tip={stateHint}
        onClick={() => void changeMode({ enabled: !state.enabled })}
      >
        <span className="ovm-ovToggleDot" aria-hidden="true" />
        <span className="ovm-ovToggleLabel">{t("toggleLabel")}</span>
        {available && state.mode === "read-only" ? <span className="ovm-ovToggleModeLabel">{t("toggleModeReadOnly")}</span> : null}
      </button>
      <select
        className="ovm-ovToggleMode"
        aria-label={t("toggleModeLabel")}
        aria-describedby={hintId}
        aria-busy={pending}
        disabled={pending || !available}
        value={available ? state.mode : ""}
        onChange={(event) => {
          const mode = event.currentTarget.value;
          if (isMemoryMode(mode)) void changeMode({ mode });
        }}
      >
        {!available ? <option value="">{t("toggleModeUnknown")}</option> : null}
        <option value="full">{t("toggleModeFull")}</option>
        <option value="read-only">{t("toggleModeReadOnly")}</option>
        <option value="off">{t("toggleModeOff")}</option>
      </select>
      <span id={hintId} className="ovm-vh" role="status" aria-live="polite">{stateHint}</span>
    </div>
  );
}

/** The composer slot entry: renders the pill only when the configuration page
 * turned it on. Hidden, it does not read the session state at all; the session
 * toggle's policy is unchanged by visibility; the server confirms its mode. */
export function OpenVikingInputSlot(props: OpenVikingToggleProps) {
  const visible = useShowInputToggle(props.fetchFn ?? fetch, props.apiPrefix ?? DEFAULT_TOGGLE_API_PREFIX);
  return visible ? <OpenVikingToggle {...props} /> : null;
}
