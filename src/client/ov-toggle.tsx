import { useEffect, useId, useRef, useState } from "react";
import type { Translate } from "@deepseek-ai/dsh-client-ui-slots";
import type { TranslationKey } from "./i18n.js";
import { useShowInputToggle } from "./ui-preferences.js";

export const DEFAULT_TOGGLE_API_PREFIX = "/plugins/dsh-openviking-manager/api";

interface ToggleEnvelope {
  ok?: boolean;
  value?: { sessionId?: unknown; enabled?: unknown; available?: unknown };
  code?: string;
}

type ToggleResult = { kind: "available"; enabled: boolean } | { kind: "unavailable" } | { kind: "failed" };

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
  return { kind: "available", enabled: json.value.enabled };
}

export function OpenVikingToggle({ sessionId, t, apiPrefix = DEFAULT_TOGGLE_API_PREFIX, fetchFn = fetch }: OpenVikingToggleProps) {
  const [state, setState] = useState({ sessionId, enabled: true, available: false });
  const [busy, setBusy] = useState(true);
  const [failed, setFailed] = useState(false);
  const generation = useRef(0);
  const loadAbort = useRef<AbortController | undefined>(undefined);
  const mutationGeneration = useRef<number | undefined>(undefined);
  const available = state.sessionId === sessionId && state.available;
  const pending = busy || state.sessionId !== sessionId;

  useEffect(() => {
    mutationGeneration.current = undefined;
    setState({ sessionId, enabled: true, available: false });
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
          if (value.kind === "available") setState({ sessionId, enabled: value.enabled, available: true });
          // A read failure is retryable, but it must not masquerade as the
          // capability being gone; focus/visibilitychange re-reads clear it.
          else if (value.kind === "failed") setFailed(true);
        } catch {
          // Leave the gate unavailable; raw server diagnostics are never UI copy.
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

  const toggle = async (): Promise<void> => {
    if (pending || !available) return;
    const next = !state.enabled;
    const current = ++generation.current;
    mutationGeneration.current = current;
    loadAbort.current?.abort();
    const controller = new AbortController();
    loadAbort.current = controller;
    setBusy(true);
    try {
      const value = await requestToggle(fetchFn, `${apiPrefix}/session-toggle`, sessionId, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sessionId, enabled: next }),
        signal: controller.signal,
      });
      if (generation.current !== current) return;
      if (value.kind === "unavailable") {
        setState((previous) => ({ ...previous, available: false }));
        return;
      }
      if (value.kind === "failed") throw new Error("toggle rejected");
      setState({ sessionId, enabled: value.enabled, available: true });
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
  const stateHint = pending
    ? t("toggleLoading")
    : failed ? t(available ? "toggleFailed" : "toggleReadFailed")
      : !available ? t("toggleUnavailable")
        : state.enabled ? t("toggleStateOn") : t("toggleStateOff");
  // aria-disabled keeps the pill focusable so keyboard and screen-reader users
  // reach the reason; toggle() itself refuses the write. The reason travels via
  // aria-describedby on a visually hidden node, not `title`, which would stack a
  // second native tooltip on the styled bubble.
  const described = pending || !available || failed;
  const hintId = useId();

  return (
    <button
      type="button"
      className={`ovm-ovToggle${available && !state.enabled ? " ovm-ovToggleOff" : ""}`}
      aria-pressed={available ? state.enabled : undefined}
      aria-busy={pending}
      aria-label={t("toggleAction")}
      aria-describedby={described ? hintId : undefined}
      aria-disabled={pending || !available}
      data-ovm-tip={stateHint}
      onClick={() => void toggle()}
    >
      <span className="ovm-ovToggleDot" aria-hidden="true" />
      <span className="ovm-ovToggleLabel">{t("toggleLabel")}</span>
      {described ? <span id={hintId} className="ovm-vh">{stateHint}</span> : null}
    </button>
  );
}

/** The composer slot entry: renders the pill only when the configuration page
 * turned it on. Hidden, it does not read the session state at all; the session
 * toggle itself keeps its in-memory value (on by default). */
export function OpenVikingInputSlot(props: OpenVikingToggleProps) {
  const visible = useShowInputToggle(props.fetchFn ?? fetch, props.apiPrefix ?? DEFAULT_TOGGLE_API_PREFIX);
  return visible ? <OpenVikingToggle {...props} /> : null;
}
