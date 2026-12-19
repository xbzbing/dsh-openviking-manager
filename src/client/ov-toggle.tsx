import { useEffect, useId, useRef, useState } from "react";
import type { Translate } from "@deepseek-ai/dsh-client-ui-slots";
import { IconChevronDownOutlineRegular, Menu, type MenuItem } from "@deepseek-ai/dsh-client-ui-primitives";
import type { TranslationKey } from "./i18n.js";
import { isMemoryMode, parseSessionModes, SESSION_MODE_ORDER, type MemoryMode } from "./session-mode.js";
import { useShowInputToggle } from "./ui-preferences.js";

export const DEFAULT_TOGGLE_API_PREFIX = "/plugins/dsh-openviking-manager/api";

interface ToggleEnvelope {
  ok?: boolean;
  value?: { sessionId?: unknown; enabled?: unknown; available?: unknown; mode?: unknown; requestedMode?: unknown; canRead?: unknown; canWrite?: unknown; modes?: unknown };
  code?: string;
}

interface ConfirmedToggle {
  enabled: boolean;
  mode: MemoryMode;
  modes: readonly MemoryMode[];
  requestedMode?: MemoryMode;
}
type ToggleResult = ({ kind: "available" } | { kind: "refused" }) & ConfirmedToggle
  | { kind: "unavailable" } | { kind: "unconfirmed" } | { kind: "unsupported" } | { kind: "failed" };

/** Accept only a fully self-consistent effective state. The requested mode is
 * separate: a saved read-only value can be effective off without capability. */
function confirmToggle(value: ToggleEnvelope["value"], sessionId: string): ConfirmedToggle | undefined {
  if (value?.available !== true) return undefined;
  if (value.sessionId !== sessionId || typeof value.enabled !== "boolean") return undefined;
  const { enabled, canRead, canWrite } = value;
  const mode = value.mode === undefined ? (enabled ? "full" : "off") : value.mode;
  const modes = value.modes === undefined ? ["off", "full"] as const : parseSessionModes(value.modes);
  if (!modes || !modes.includes(mode as MemoryMode) || !isMemoryMode(mode)) return undefined;
  if (enabled !== (mode !== "off")
    || (canRead !== undefined && canRead !== (mode !== "off"))
    || (canWrite !== undefined && canWrite !== (mode === "full"))) return undefined;
  if (value.requestedMode !== undefined && !isMemoryMode(value.requestedMode)) return undefined;
  return { enabled, mode, modes, ...(value.requestedMode === undefined ? {} : { requestedMode: value.requestedMode }) };
}

/** Least privilege first: the same ordering the platform's permission menu
 * uses, so "off" is the first row rather than a separate switch. */
const MODE_LABEL_KEYS: Record<MemoryMode, TranslationKey> = {
  off: "toggleModeOff",
  "read-only": "toggleModeReadOnly",
  full: "toggleModeFull",
};
const MODE_CLASS: Record<MemoryMode, string> = {
  off: " ovm-ovToggleOff",
  "read-only": " ovm-ovToggleReadOnly",
  full: " ovm-ovToggleFull",
};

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
  // The mode reached the file but the runtime table could not be re-read. The
  // write happened; only the effective policy is unconfirmed, so it is neither
  // a plain failure nor a confirmed mode.
  if (json?.code === "session-mode-unconfirmed") return { kind: "unconfirmed" };
  // A capability refusal carries the authoritative updated state. Consume its
  // two-mode menu instead of keeping a stale read-only choice; never report
  // the refused write as a success. A malformed refusal can only disable
  // until a fresh read confirms capabilities.
  if (json?.code === "session-mode-unsupported") {
    const confirmed = confirmToggle(json.value, sessionId);
    return confirmed ? { kind: "refused", ...confirmed } : { kind: "unsupported" };
  }
  if (!response.ok || !json || json.ok !== true) return { kind: "failed" };
  // Unknown or missing availability: a 2xx that cannot prove the gate works.
  if (json.value?.available !== true) return { kind: "unavailable" };
  const confirmed = confirmToggle(json.value, sessionId);
  return confirmed ? { kind: "available", ...confirmed } : { kind: "failed" };
}

export function OpenVikingToggle({ sessionId, t, apiPrefix = DEFAULT_TOGGLE_API_PREFIX, fetchFn = fetch }: OpenVikingToggleProps) {
  const scope = { sessionId, apiPrefix, fetchFn };
  const [state, setState] = useState<{
    sessionId: string; apiPrefix: string; fetchFn: typeof fetch;
    enabled: boolean; mode: MemoryMode; requestedMode?: MemoryMode; available: boolean; restricted: boolean; modes: readonly MemoryMode[];
  }>({
    ...scope, enabled: true, mode: "full", available: false, restricted: false,
    modes: ["off", "full"] as readonly MemoryMode[],
  });
  const [busy, setBusy] = useState(true);
  const [failed, setFailed] = useState(false);
  /** A saved mode whose runtime admission could not be confirmed yet. */
  const [unconfirmed, setUnconfirmed] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const generation = useRef(0);
  const loadAbort = useRef<AbortController | undefined>(undefined);
  const mutationGeneration = useRef<number | undefined>(undefined);
  const currentScope = state.sessionId === sessionId && state.apiPrefix === apiPrefix && state.fetchFn === fetchFn;
  const available = currentScope && state.available;
  const pending = busy || !currentScope;

  useEffect(() => {
    mutationGeneration.current = undefined;
    setUnconfirmed(false);
    setState({ ...scope, enabled: true, mode: "full", available: false, restricted: false, modes: ["off", "full"] });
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
      setUnconfirmed(false);
      void (async () => {
        try {
          const value = await requestToggle(fetchFn, `${apiPrefix}/session-toggle?sessionId=${encodeURIComponent(sessionId)}`, sessionId, {
            signal: controller.signal,
          });
          if (generation.current !== current) return;
          if (value.kind === "available") setState({ ...scope, enabled: value.enabled, mode: value.mode,
            requestedMode: value.requestedMode, available: true, restricted: false, modes: value.modes });
          // A read failure is retryable, but it must not masquerade as the
          // capability being gone; focus/visibilitychange re-reads clear it.
          if (value.kind === "failed") setFailed(true);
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

  const changeMode = async (mode: MemoryMode): Promise<void> => {
    if (pending || !available || !state.modes.includes(mode) || mutationGeneration.current !== undefined) return;
    // Re-picking an inherited effective mode is a no-op. The exception is a
    // saved read-only choice now displayed as fail-closed off: selecting the
    // displayed off must replace that hidden persisted choice.
    if (mode === state.mode && !(state.requestedMode === "read-only" && state.mode === "off")) return;
    setMenuOpen(false);
    const current = ++generation.current;
    mutationGeneration.current = current;
    loadAbort.current?.abort();
    const controller = new AbortController();
    loadAbort.current = controller;
    setBusy(true);
    setFailed(false);
    setUnconfirmed(false);
    try {
      const value = await requestToggle(fetchFn, `${apiPrefix}/session-toggle`, sessionId, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sessionId, mode }),
        signal: controller.signal,
      });
      if (generation.current !== current) return;
      if (value.kind === "unavailable") {
        setState((previous) => ({ ...previous, available: false }));
        return;
      }
      if (value.kind === "unsupported") {
        // The server refused the capability but did not prove the current
        // state. Disable the stale menu until focus/visibility re-reads it.
        setState((previous) => ({ ...previous, available: false }));
        return;
      }
      if (value.kind === "refused") {
        setState({ ...scope, enabled: value.enabled, mode: value.mode,
          requestedMode: value.requestedMode, available: true, restricted: false, modes: value.modes });
        setFailed(true);
        return;
      }
      if (value.kind === "unconfirmed") {
        // The file already holds the new mode; the pill keeps the last
        // confirmed runtime state and says the change is not effective yet.
        setUnconfirmed(true);
        setFailed(false);
        return;
      }
      if (value.kind === "failed") throw new Error("toggle rejected");
      // Effective policy can be stricter than the user's choice (e.g. a
      // subagent requesting full, or an off parent when requesting
      // read-only). Only the server response confirms state.
      const restricted = SESSION_MODE_ORDER.indexOf(value.mode) < SESSION_MODE_ORDER.indexOf(mode);
      setState({ ...scope, enabled: value.enabled, mode: value.mode,
        requestedMode: value.requestedMode, available: true, restricted, modes: value.modes });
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
        : t(state.mode === "full" ? "toggleModeFullHint" : state.mode === "read-only" ? "toggleModeReadOnlyHint" : "toggleModeOffHint");
  const reasons = [
    unconfirmed ? t("toggleUnconfirmed") : "",
    state.restricted ? t("togglePolicyRestricted") : "",
  ].filter(Boolean);
  const stateHint = !pending && !failed && available && reasons.length > 0 ? `${modeHint} ${reasons.join(" ")}` : modeHint;
  // aria-disabled keeps the pill focusable so keyboard and screen-reader users
  // reach the reason; changeMode() itself refuses the write. The reason travels via
  // aria-describedby on a visually hidden node, not `title`, which would stack a
  // second native tooltip on the styled bubble.
  const hintId = useId();
  const menuItems: MenuItem[] = SESSION_MODE_ORDER.filter((mode) => state.modes.includes(mode)).map((mode) => ({
    id: mode,
    label: t(MODE_LABEL_KEYS[mode]),
    disabled: pending || !available,
  }));
  const showMenu = menuOpen && available && !pending;

  return (
    <div className="ovm-ovToggleControls">
      {/* One control: the dot carries the current mode by shape as well as
          colour (full = filled circle, off = short dash, unknown = dashed
          ring), and the pill opens the choices the server reports as
          available, instead of a switch plus a select saying it twice. The
          mode is named in the menu and in the described hint, never as text
          next to the plugin name. */}
      <Menu
        open={showMenu}
        side="top"
        align="start"
        selection="check"
        selectedId={available ? state.mode : undefined}
        items={menuItems}
        onClose={() => setMenuOpen(false)}
        onSelect={(id: string) => {
          setMenuOpen(false);
          if (!isMemoryMode(id)) return;
          void changeMode(id);
        }}
        anchor={(
          <button
            type="button"
            className={`ovm-ovToggle${available ? MODE_CLASS[state.mode] : ""}`}
            aria-haspopup="menu"
            aria-expanded={showMenu}
            aria-busy={pending}
            aria-label={t("toggleAction")}
            aria-describedby={hintId}
            aria-disabled={pending || !available}
            data-mode={available ? state.mode : "unknown"}
            data-ovm-tip={stateHint}
            onClick={() => {
              // A disabled pill still takes focus and reads its reason out;
              // it simply never opens the menu.
              if (pending || !available) return;
              setMenuOpen((open) => !open);
            }}
          >
            <span className="ovm-ovToggleDot" aria-hidden="true" />
            <span className="ovm-ovToggleLabel">{t("toggleLabel")}</span>
            <IconChevronDownOutlineRegular size={12} className="ovm-ovToggleChevron" />
          </button>
        )}
      />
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
