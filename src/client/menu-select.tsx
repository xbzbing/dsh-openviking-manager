import { useState } from "react";
import { IconChevronDownOutlineRegular, Menu, type MenuItem } from "@deepseek-ai/dsh-client-ui-primitives";

export interface MenuSelectOption {
  value: string;
  label: string;
  disabled?: boolean;
}

/** A short, fixed choice rendered as the platform dropdown instead of the raw
 * browser `<select>`: the trigger stays a real button named by the field label,
 * so screen readers still announce a combobox and the visual matches the
 * official cards. Long, data-driven lists (account pickers) stay native. */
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
          role="combobox"
          aria-haspopup="menu"
          aria-expanded={open && usable}
          aria-label={props.label}
          aria-describedby={props.describedBy}
          aria-invalid={props.invalid === true ? true : undefined}
          data-value={props.value}
          disabled={props.disabled}
          onClick={() => setOpen((value) => !value)}
        >
          <span className="ovm-selectValue">{current?.label ?? ""}</span>
          <IconChevronDownOutlineRegular size={14} />
        </button>
      )}
    />
  );
}
