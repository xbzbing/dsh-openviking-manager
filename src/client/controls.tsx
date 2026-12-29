import { useCallback, useEffect, useId, useRef } from "react";
import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent, ReactNode } from "react";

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

/** An anchored dropdown menu implemented locally. The interaction follows the
 * host's menu: the trigger keeps focus when the list opens, arrow keys walk the
 * enabled rows, Escape and outside presses close it, and a selection returns
 * focus to the trigger when the owner unmounts the list. */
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
    const remembered = triggerRef.current;
    const target = remembered !== null && remembered.isConnected && !(remembered as HTMLButtonElement).disabled
      ? remembered
      : rootRef.current?.querySelector<HTMLButtonElement>("button:not(:disabled)") ?? null;
    target?.focus();
  }, []);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!(event.target instanceof Node)) return;
      if (rootRef.current?.contains(event.target) === true) return;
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
        if (event.shiftKey) {
          event.preventDefault();
          onCloseRef.current();
          refocusAnchor();
          return;
        }
        if (insideList) {
          const row = active instanceof Element ? active.closest<HTMLButtonElement>('button[role="menuitem"]') : null;
          if (row === null) return;
          event.preventDefault();
          if (row.disabled) {
            onCloseRef.current();
            refocusAnchor();
          } else {
            row.click();
          }
          return;
        }
        const first = menuButtons(listRef.current)[0];
        if (first !== undefined) {
          event.preventDefault();
          first.focus();
        }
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
      {open ? (
        <div ref={listRef} id={menuId} className="ovm-menuList" role="menu" data-align={align} data-side={side}>
          {items.map((item) => {
            const selected = item.id === selectedId;
            return (
              <button
                key={item.id}
                type="button"
                role="menuitem"
                className="ovm-menuItem"
                disabled={item.disabled}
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
        </div>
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
