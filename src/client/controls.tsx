import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent, ReactNode } from "react";
import { createPortal } from "react-dom";

/** One selectable row of a local {@link Menu}. Only the surface this plugin
 * actually renders is kept, so the controls stay small and independent of the
 * host's changing client packages. */
export interface MenuItem {
  id: string;
  label: ReactNode;
  disabled?: boolean;
}

/** Local dropdown chevron; a plain currentColor glyph inherits the button. */
export function ChevronDownIcon(props: { readonly size?: number; readonly className?: string }) {
  return (
    <svg
      viewBox="0 0 16 16"
      width={props.size ?? 14}
      height={props.size ?? 14}
      aria-hidden="true"
      focusable="false"
      className={props.className}
    >
      <path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function menuButtons(container: HTMLElement | null): HTMLButtonElement[] {
  return Array.from(container?.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]:not(:disabled)') ?? []);
}

function anchorControl(root: HTMLElement | null, remembered: HTMLElement | null): HTMLElement | null {
  if (remembered !== null && remembered.isConnected && !(remembered as HTMLButtonElement).disabled) return remembered;
  return root?.querySelector<HTMLElement>("button:not(:disabled)") ?? null;
}

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** The control a Tab press should land on when the menu leaves the tab order.
 * Menu rows live in a body portal, so they must be excluded explicitly. */
function adjacentFocusTarget(anchor: HTMLElement | null, menu: HTMLElement | null, backward: boolean): HTMLElement | null {
  if (anchor === null) return null;
  const candidates = Array.from(document.querySelectorAll<HTMLElement>(FOCUSABLE)).filter((element) => {
    if (menu?.contains(element) === true) return false;
    if (element.closest("[hidden], [inert]") !== null) return false;
    if (element.getAttribute("aria-hidden") === "true") return false;
    if (element.tabIndex < 0) return false;
    if (getComputedStyle(element).visibility === "hidden") return false;
    return element.getClientRects().length > 0;
  });
  const index = candidates.indexOf(anchor);
  if (index === -1) return null;
  return candidates[index + (backward ? -1 : 1)] ?? null;
}

function samePlacement(previous: CSSProperties | undefined, next: CSSProperties): boolean {
  return previous !== undefined && previous.top === next.top && previous.bottom === next.bottom
    && previous.left === next.left && previous.maxHeight === next.maxHeight;
}

/** An anchored dropdown menu implemented locally. The list is portaled to the
 * document body and fixed-positioned so docked composer containers cannot clip
 * it. The trigger keeps focus when the list opens, arrow keys walk enabled
 * rows, Escape and outside presses close it, Tab/Shift+Tab leave without
 * selecting, and a selection returns focus to the trigger when the owner
 * unmounts the list. */
export function Menu(props: {
  open: boolean;
  anchor: ReactNode;
  items?: readonly MenuItem[];
  selectedId?: string | undefined;
  onSelect?: (id: string) => void;
  onClose: () => void;
  align?: "start" | "end";
  side?: "bottom" | "top";
  selection?: "check" | "fill";
}) {
  const { open, anchor, items = [], selectedId, onSelect, onClose, align = "start", side = "bottom", selection = "check" } = props;
  const rootRef = useRef<HTMLSpanElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLElement | null>(null);
  const [position, setPosition] = useState<CSSProperties>();
  const openRef = useRef(open);
  openRef.current = open;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const menuId = useId();

  useEffect(() => {
    if (!open) return;
    // Remember the control that held the keyboard when the menu opened. The
    // anchor may wrap controls other than the trigger, such as a split button.
    const active = document.activeElement;
    triggerRef.current = active instanceof HTMLElement && rootRef.current?.contains(active) === true ? active : null;
  }, [open]);

  const refocusAnchor = useCallback(() => {
    anchorControl(rootRef.current, triggerRef.current)?.focus();
  }, []);

  useLayoutEffect(() => {
    if (!open) {
      setPosition(undefined);
      return;
    }
    const menu = listRef.current;
    const anchor = anchorControl(rootRef.current, triggerRef.current);
    if (menu === null || anchor === null) return;
    const update = () => {
      const rect = anchor.getBoundingClientRect();
      const box = menu.getBoundingClientRect();
      const gap = 4;
      const margin = 8;
      const viewportWidth = window.innerWidth;
      const viewportHeight = window.innerHeight;
      const spaceAbove = rect.top - gap - margin;
      const spaceBelow = viewportHeight - rect.bottom - gap - margin;
      let above = side === "top";
      if (above && box.height > spaceAbove && spaceBelow > spaceAbove) above = false;
      else if (!above && box.height > spaceBelow && spaceAbove > spaceBelow) above = true;
      const available = Math.max(0, above ? spaceAbove : spaceBelow);
      const maxLeft = Math.max(margin, viewportWidth - margin - box.width);
      const left = Math.min(Math.max(align === "end" ? rect.right - box.width : rect.left, margin), maxLeft);
      const next: CSSProperties = {
        position: "fixed",
        left,
        // Both edges must be explicit: the stylesheet seeds top/left for the
        // pre-measurement fallback, and leaving top:0 in place while setting
        // bottom stretches an upward menu across the whole viewport.
        top: above ? "auto" : rect.bottom + gap,
        bottom: above ? viewportHeight - rect.top + gap : "auto",
        maxHeight: Math.min(available, Math.max(0, viewportHeight - margin * 2)),
        visibility: "visible",
        zIndex: 1100,
      };
      setPosition((previous) => samePlacement(previous, next) ? previous : next);
    };
    update();
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, true);
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(update);
    observer?.observe(menu);
    observer?.observe(anchor);
    return () => {
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update, true);
      observer?.disconnect();
    };
  }, [open, side, align, items, selectedId]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!(event.target instanceof Node)) return;
      if (rootRef.current?.contains(event.target) === true || listRef.current?.contains(event.target) === true) return;
      onCloseRef.current();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.ctrlKey || event.altKey || event.metaKey) return;
      const active = document.activeElement;
      const insideList = active !== null && listRef.current?.contains(active) === true;
      const anchored = active !== null && rootRef.current?.contains(active) === true;
      if (!insideList && !anchored) return;
      if (event.key === "Escape") {
        event.preventDefault();
        onCloseRef.current();
        refocusAnchor();
        return;
      }
      if (event.key === "Tab") {
        const trigger = anchorControl(rootRef.current, triggerRef.current);
        const target = adjacentFocusTarget(trigger, listRef.current, event.shiftKey);
        if (target !== null) {
          event.preventDefault();
          onCloseRef.current();
          target.focus();
          return;
        }
        // At the end of the document, continue from the trigger with the
        // browser's native Tab traversal instead of trapping focus in the menu.
        onCloseRef.current();
        trigger?.focus();
        return;
      }
      if (event.key !== "ArrowDown" && event.key !== "ArrowUp" && event.key !== "Home" && event.key !== "End") return;
      const buttons = menuButtons(listRef.current);
      if (buttons.length === 0) return;
      const index = buttons.indexOf(active as HTMLButtonElement);
      const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1
        : index === -1 ? (event.key === "ArrowDown" ? 0 : buttons.length - 1)
          : (index + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length;
      event.preventDefault();
      buttons[next]?.focus();
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open, refocusAnchor]);

  const choose = (item: MenuItem): void => {
    if (item.disabled === true) return;
    onSelect?.(item.id);
    // The owner usually closes the menu from onSelect; the row then unmounts
    // with the list, so hand its keyboard back to the trigger. Owners that keep
    // the menu open own the focus themselves.
    queueMicrotask(() => {
      if (openRef.current) return;
      const active = document.activeElement;
      if (active === null || active === document.body || !active.isConnected
        || (listRef.current !== null && listRef.current.contains(active))) refocusAnchor();
    });
  };

  return (
    <span ref={rootRef} className="ovm-menuRoot">
      {anchor}
      {open ? createPortal(
        <div ref={listRef} id={menuId} className="ovm-menuList" role="menu" style={position ?? { visibility: "hidden" }}>
          {items.map((item) => {
            const selected = item.id === selectedId;
            return (
              <button
                key={item.id}
                type="button"
                role="menuitem"
                className="ovm-menuItem"
                disabled={item.disabled}
                aria-current={selected ? "true" : undefined}
                data-selected-fill={selected && selection === "fill" ? "true" : undefined}
                onClick={() => choose(item)}
              >
                <span className="ovm-menuItemLabel">{item.label}</span>
                {selected && selection === "check" ? (
                  <svg className="ovm-menuCheck" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
                    <path d="M3.5 8.5l3 3 6-7" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                ) : null}
              </button>
            );
          })}
        </div>,
        document.body,
      ) : null}
    </span>
  );
}

export interface SegmentedControlOption {
  value: string;
  label: string;
  disabled?: boolean;
  title?: string;
}

type WalkKey = "ArrowLeft" | "ArrowRight" | "ArrowUp" | "ArrowDown" | "Home" | "End";

function isWalkKey(key: string): key is WalkKey {
  return key === "ArrowLeft" || key === "ArrowRight" || key === "ArrowUp" || key === "ArrowDown"
    || key === "Home" || key === "End";
}

/** The enabled option a walk key lands on: arrows step to the nearest enabled
 * neighbour and wrap, Home and End jump to the first and last enabled option. */
function walk(options: readonly SegmentedControlOption[], from: number, key: WalkKey): SegmentedControlOption | undefined {
  const enabled = options.filter((option) => option.disabled !== true);
  if (key === "Home") return enabled[0];
  if (key === "End") return enabled[enabled.length - 1];
  const step = key === "ArrowRight" || key === "ArrowDown" ? 1 : -1;
  const count = options.length;
  for (let offset = 1; offset < count; offset += 1) {
    const candidate = options[((from + step * offset) % count + count) % count];
    if (candidate !== undefined && candidate.disabled !== true) return candidate;
  }
  return undefined;
}

/** A two-or-more-choice tablist with one sliding indicator, copied from the
 * host's segmented control without loading its client package. Each tab owns
 * `<id>-<value>` and names the owner-rendered panel `<id>-<value>-panel`. */
export function SegmentedControl(props: {
  id: string;
  value: string;
  options: readonly SegmentedControlOption[];
  onChange: (next: string) => void;
  label: string;
  disabled?: boolean;
  className?: string | undefined;
}) {
  const { id, value, options, onChange, label, disabled = false, className } = props;
  const list = useRef<HTMLDivElement>(null);
  const selected = options.findIndex((option) => option.value === value);

  // A walk key reports the next value and the owner re-renders with it; focus
  // then follows the selection so the roving tabindex stays usable.
  useEffect(() => {
    const root = list.current;
    if (root === null || !root.contains(document.activeElement)) return;
    root.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="true"]')?.focus();
  }, [value]);

  const onKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>): void => {
    if (!isWalkKey(event.key)) return;
    event.preventDefault();
    const target = walk(options, selected, event.key);
    if (target !== undefined && target.value !== value) onChange(target.value);
  };

  const indicator = {
    "--ovm-segment-count": String(options.length),
    "--ovm-segment-index": String(selected),
  } as CSSProperties;

  return (
    <div
      ref={list}
      role="tablist"
      aria-label={label}
      className={className === undefined ? "ovm-segmented" : `ovm-segmented ${className}`}
      style={indicator}
    >
      <span aria-hidden="true" className="ovm-segmentedIndicator" />
      {options.map((option) => {
        const active = option.value === value;
        return (
          <button
            key={option.value}
            id={`${id}-${option.value}`}
            type="button"
            role="tab"
            aria-selected={active}
            aria-controls={`${id}-${option.value}-panel`}
            tabIndex={active ? 0 : -1}
            disabled={disabled || option.disabled === true}
            title={option.title}
            className="ovm-segmentedTab"
            onClick={() => { if (!active) onChange(option.value); }}
            onKeyDown={onKeyDown}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}
