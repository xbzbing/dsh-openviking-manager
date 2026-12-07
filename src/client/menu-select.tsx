import { useState } from "react";
import { IconChevronDownOutlineRegular, Menu, type MenuItem } from "@deepseek-ai/dsh-client-ui-primitives";

export interface MenuSelectOption {
  value: string;
  label: string;
  disabled?: boolean;
}

/** A short, fixed choice rendered as the platform dropdown instead of the raw
 * browser `<select>`: the trigger stays a real button (a menu button, not a
 * combobox) whose accessible name carries the field and the current value, so
 * a screen reader hears "current = off" without opening the list. The visual
 * matches the official cards. Long, data-driven lists (account pickers) stay
 * native. */
export function MenuSelect(props: {
  id?: string;
  value: string;
  options: readonly MenuSelectOption[];
  onChange: (value: string) => void;
  /** Accessible name; also what `getByLabel` resolves in tests. */
  label: string;
  disabled?: boolean;
  describedBy?: string;
  invalid?: boolean;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const usable = !props.disabled;
  const current = props.options.find((option) => option.value === props.value);
  const accessibleName = current === undefined ? props.label : `${props.label}: ${current.label}`;
  const items: MenuItem[] = props.options.map((option) => ({
    id: option.value,
    label: option.label,
    disabled: !usable || option.disabled === true,
  }));
  return (
    <Menu
      open={open && usable}
      align="start"
      selection="check"
      selectedId={props.value}
      items={items}
      onClose={() => setOpen(false)}
      onSelect={(next: string) => {
        setOpen(false);
        // Re-picking the visible value is still an explicit choice: the draft
        // may be inheriting that value from another layer and must become a
        // written key. The parent decides what actually changed.
        props.onChange(next);
      }}
      anchor={(
        <button
          type="button"
          id={props.id}
          className={props.className === undefined ? "ovm-select" : `ovm-select ${props.className}`}
          aria-haspopup="menu"
          aria-expanded={open && usable}
          aria-label={accessibleName}
          aria-describedby={props.describedBy}
          aria-invalid={props.invalid === true ? true : undefined}
          data-value={props.value}
          disabled={props.disabled}
          onClick={() => setOpen((value) => !value)}
          onKeyDown={(event) => {
            // A collapsed menu button opens from the keyboard like a native
            // select: ArrowDown/ArrowUp reveal the list, and the platform Menu
            // takes over focus from there.
            if (!usable || open || (event.key !== "ArrowDown" && event.key !== "ArrowUp")) return;
            event.preventDefault();
            setOpen(true);
          }}
        >
          <span className="ovm-selectValue">{current?.label ?? ""}</span>
          <IconChevronDownOutlineRegular size={14} />
        </button>
      )}
    />
  );
}
