import { Check, ChevronDown } from "lucide-react";
import {
  useEffect,
  useId,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import { cn } from "../../lib/cn";
import { Badge, type BadgeProps } from "./badge";
import { AnchorDropdownPortal, type AnchorDropdownAlign, type AnchorDropdownPlacement } from "./dropdown-portal";
import { initialActiveIndex, useActiveOption } from "./use-active-option";

type SelectOption = {
  value: string;
  label: string;
  description?: string;
  status?: {
    label: string;
    tone?: BadgeProps["tone"];
  };
  disabled?: boolean;
};

export type SelectProps = {
  value: string;
  options: SelectOption[];
  onValueChange: (value: string) => void;
  disabled?: boolean;
  placeholder?: string;
  emptyMessage?: string;
  id?: string;
  ariaLabel?: string;
  className?: string;
  triggerClassName?: string;
  menuClassName?: string;
  optionClassName?: string;
  maxMenuHeightPx?: number;
  searchable?: boolean;
  searchPlaceholder?: string;
  searchAriaLabel?: string;
  align?: AnchorDropdownAlign;
  placement?: AnchorDropdownPlacement;
  onKeyDown?: (event: KeyboardEvent<HTMLButtonElement>) => void;
};

export const Select = ({
  value,
  options,
  onValueChange,
  disabled,
  placeholder = "Select...",
  emptyMessage = "No options",
  id,
  ariaLabel,
  className,
  triggerClassName,
  menuClassName,
  optionClassName,
  maxMenuHeightPx,
  searchable = false,
  searchPlaceholder = "Search options…",
  searchAriaLabel = "Search options",
  align = "start",
  placement = "auto",
  onKeyDown,
}: SelectProps) => {
  const generatedId = useId();
  const listboxId = `${id ?? generatedId}-listbox`;
  const [open, setOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [menuWidth, setMenuWidth] = useState(192);
  const anchorRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const selected = options.find((option) => option.value === value);
  const selectedLabel = selected?.label ?? placeholder;
  const isDisabled = disabled || options.length === 0;
  const normalizedSearchQuery = searchQuery.trim().toLowerCase();
  const visibleOptions = searchable && normalizedSearchQuery
    ? options.filter((option) => `${option.label} ${option.description ?? ""} ${option.status?.label ?? ""}`.toLowerCase().includes(normalizedSearchQuery))
    : options;
  const enabledIn = (list: SelectOption[]) => (index: number) => {
    const option = list[index];
    return option !== undefined && !option.disabled;
  };
  const { activeIndex, setActiveIndex, moveForKey, optionId, activeOptionRef } = useActiveOption({
    count: visibleOptions.length,
    isEnabled: enabledIn(visibleOptions),
    idPrefix: listboxId,
  });
  const activeOptionId = open && activeIndex >= 0 ? optionId(activeIndex) : undefined;

  const openMenu = () => {
    if (isDisabled) {
      return;
    }
    const width = anchorRef.current?.getBoundingClientRect().width ?? 192;
    setMenuWidth(Math.max(192, width));
    setSearchQuery("");
    setActiveIndex(initialActiveIndex(options.length, enabledIn(options), options.findIndex((option) => option.value === value)));
    setOpen(true);
  };

  const pickOption = (option: SelectOption | undefined) => {
    if (!option || option.disabled) {
      return;
    }
    onValueChange(option.value);
    setOpen(false);
    triggerRef.current?.focus();
  };

  /** Keys that move through or pick from the open list; `typing` keeps Home, End and Space for the search field. */
  const handleListKey = (event: KeyboardEvent<HTMLElement>, typing: boolean) => {
    // Enter that confirms an IME composition belongs to the search text, not the list.
    if (event.nativeEvent.isComposing) {
      return;
    }
    if (typing && (event.key === "Home" || event.key === "End")) {
      return;
    }
    if (moveForKey(event.key)) {
      event.preventDefault();
    } else if (event.key === "Enter" || (!typing && event.key === " ")) {
      event.preventDefault();
      pickOption(visibleOptions[activeIndex]);
    } else if (event.key === "Tab") {
      setOpen(false);
      if (typing) {
        // The search field leaves with the menu, so hand focus back to the trigger first.
        event.preventDefault();
        triggerRef.current?.focus();
      }
    }
  };

  useEffect(() => {
    if (!open) {
      return;
    }
    const onDocKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener("keydown", onDocKeyDown);
    return () => document.removeEventListener("keydown", onDocKeyDown);
  }, [open]);

  const handleTriggerKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    onKeyDown?.(event);
    if (event.defaultPrevented) {
      return;
    }
    if (open) {
      handleListKey(event, false);
      return;
    }
    if (event.key === "Enter" || event.key === " " || event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      openMenu();
    }
  };

  return (
    <div className={cn("relative min-w-0", className)} ref={anchorRef}>
      <button
        ref={triggerRef}
        id={id}
        type="button"
        role="combobox"
        aria-controls={listboxId}
        aria-expanded={open}
        aria-activedescendant={searchable ? undefined : activeOptionId}
        aria-label={ariaLabel}
        disabled={isDisabled}
        data-ui="input"
        className={cn(
          "flex h-8 w-full min-w-0 items-center justify-between gap-2 rounded-md border border-[var(--ec-border)] bg-[var(--ec-input)] px-2.5 text-left text-[13px] text-[var(--ec-text)] outline-none transition",
          "hover:border-[var(--ec-border-strong)] focus:border-[var(--ec-accent-ring)] focus:ring-2 focus:ring-[var(--ec-ring)]",
          "disabled:cursor-not-allowed disabled:opacity-60",
          triggerClassName,
        )}
        onClick={() => {
          if (open) {
            setOpen(false);
          } else {
            openMenu();
          }
        }}
        onKeyDown={handleTriggerKeyDown}
      >
        <span className={cn("min-w-0 truncate", selected ? "text-[var(--ec-text)]" : "text-[var(--ec-faint)]")}>
          {selectedLabel}
        </span>
        <ChevronDown className={cn("h-3.5 w-3.5 shrink-0 text-[var(--ec-faint)] transition", open ? "rotate-180" : "")} />
      </button>

      <AnchorDropdownPortal
        open={open}
        anchorRef={anchorRef}
        align={align}
        placement={placement}
        widthPx={menuWidth}
        maxHeightPx={maxMenuHeightPx}
        onClose={() => setOpen(false)}
        className={cn(
          "glass-popover overflow-hidden",
          menuClassName,
        )}
      >
        {searchable ? (
          <div className="border-b border-[var(--ec-border)] p-1.5">
            <input
              type="search"
              value={searchQuery}
              placeholder={searchPlaceholder}
              aria-label={searchAriaLabel}
              aria-controls={listboxId}
              aria-activedescendant={activeOptionId}
              className="h-7 w-full rounded-sm border border-[var(--ec-border)] bg-[var(--ec-input)] px-2 text-xs text-[var(--ec-text)] outline-none placeholder:text-[var(--ec-faint)] focus:border-[var(--ec-accent-ring)]"
              autoFocus
              onChange={(event) => {
                setSearchQuery(event.target.value);
                // -1 highlights the first match that can be picked.
                setActiveIndex(-1);
              }}
              onKeyDown={(event) => {
                if (event.key !== "Escape") event.stopPropagation();
                handleListKey(event, true);
              }}
            />
          </div>
        ) : null}
        <div id={listboxId} role="listbox" className="app-scrollbar app-dropdown-scrollbar overflow-y-auto p-1" style={{ maxHeight: "inherit" }}>
          {visibleOptions.length === 0 ? (
            <div className="px-2.5 py-2 text-[13px] text-[var(--ec-muted)]">{normalizedSearchQuery ? "No matching options" : emptyMessage}</div>
          ) : (
            visibleOptions.map((option, index) => {
              const optionSelected = option.value === value;
              const optionActive = index === activeIndex;
              return (
                <button
                  key={option.value}
                  ref={optionActive ? activeOptionRef : undefined}
                  id={optionId(index)}
                  type="button"
                  role="option"
                  // Focus stays on the trigger or search field; the arrow keys move the highlight.
                  tabIndex={-1}
                  aria-selected={optionSelected}
                  disabled={option.disabled}
                  data-active={optionActive ? "true" : undefined}
                  className={cn(
                    "flex w-full min-w-0 items-center justify-between gap-3 rounded-sm px-2.5 py-1.5 text-left text-[13px] text-[var(--ec-text)] transition",
                    optionActive && "bg-[var(--ec-hover)]",
                    "disabled:cursor-not-allowed disabled:opacity-50",
                    optionClassName,
                  )}
                  onMouseMove={() => {
                    if (!optionActive && !option.disabled) setActiveIndex(index);
                  }}
                  onClick={() => pickOption(option)}
                >
                  <span className="min-w-0">
                    <span className="block truncate font-medium">{option.label}</span>
                    {option.description ? (
                      <span className="mt-0.5 block truncate text-xs text-[var(--ec-muted)]">{option.description}</span>
                    ) : null}
                  </span>
                  <span className="flex shrink-0 items-center gap-1.5">
                    {option.status ? (
                      <Badge dot tone={option.status.tone ?? "neutral"} className="h-5 px-1.5 py-0 text-[10px]">
                        {option.status.label}
                      </Badge>
                    ) : null}
                    {optionSelected ? <Check className="h-4 w-4 shrink-0 text-[var(--ec-accent)]" /> : null}
                  </span>
                </button>
              );
            })
          )}
        </div>
      </AnchorDropdownPortal>
    </div>
  );
};
