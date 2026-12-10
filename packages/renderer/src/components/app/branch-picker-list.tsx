import { useId, useMemo, useState, type KeyboardEvent } from "react";
import { Check, GitBranch, Search } from "lucide-react";
import { cn } from "../../lib/cn";
import { orderBranchNames } from "../../lib/branch-options";
import { useActiveOption } from "../ui/use-active-option";

/** Shorter lists are read at a glance and need no filter. */
const FILTER_THRESHOLD = 8;

/** The branches of a menu: the selected one on top, with a filter once there are many. */
export const BranchPickerList = ({ branches, selected, onSelect, disabled = false, label }: {
  branches: ReadonlyArray<{ value: string; label: string }>;
  selected: string;
  onSelect: (branch: string) => void;
  disabled?: boolean;
  label: string;
}) => {
  const listId = useId();
  const [query, setQuery] = useState("");
  const ordered = useMemo(() => {
    const byValue = new Map(branches.map((branch) => [branch.value, branch]));
    return orderBranchNames(branches.map((branch) => branch.value), selected).map((value) => byValue.get(value)!);
  }, [branches, selected]);
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const visible = terms.length > 0 ? ordered.filter((branch) => terms.every((term) => branch.label.toLowerCase().includes(term))) : ordered;
  const { activeIndex, setActiveIndex, moveForKey, optionId, activeOptionRef } = useActiveOption({
    count: visible.length,
    isEnabled: () => !disabled,
    idPrefix: listId,
  });
  const filterable = branches.length > FILTER_THRESHOLD && !disabled;

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    // Enter that confirms an IME composition belongs to the filter text, not the list.
    if (event.nativeEvent.isComposing || event.key === "Home" || event.key === "End") return;
    if (moveForKey(event.key)) event.preventDefault();
    else if (event.key === "Enter") {
      event.preventDefault();
      const branch = visible[activeIndex];
      if (branch) onSelect(branch.value);
    }
  };

  return (
    <div className="space-y-1">
      {filterable ? (
        <div className="relative">
          <Search className="pointer-events-none absolute left-2 top-1/2 size-3.5 -translate-y-1/2 text-[var(--ec-faint)]" aria-hidden />
          <input
            type="search"
            value={query}
            placeholder={`Filter ${String(branches.length)} branches`}
            aria-label={`Filter ${label.toLowerCase()}`}
            aria-controls={listId}
            aria-activedescendant={visible.length > 0 ? optionId(activeIndex) : undefined}
            className="h-7 w-full rounded-md border border-[var(--ec-border)] bg-[var(--ec-input)] pl-7 pr-2 text-xs text-[var(--ec-text)] outline-none placeholder:text-[var(--ec-faint)] focus:border-[var(--ec-accent-ring)]"
            onChange={(event) => {
              setQuery(event.target.value);
              // -1 highlights the first match.
              setActiveIndex(-1);
            }}
            onKeyDown={handleKeyDown}
          />
        </div>
      ) : null}
      <div id={listId} role="listbox" aria-label={label} className="app-scrollbar max-h-40 overflow-y-auto pr-0.5">
        {visible.length === 0 ? <p className="px-2 py-1.5 text-xs text-[var(--ec-muted)]">No matching branches</p> : null}
        {visible.map((branch, index) => {
          const isSelected = branch.value === selected;
          const isActive = filterable && index === activeIndex;
          return (
            <button
              key={branch.value}
              ref={isActive ? activeOptionRef : undefined}
              id={optionId(index)}
              type="button"
              role="option"
              aria-selected={isSelected}
              disabled={disabled}
              title={branch.label}
              className={cn(
                "flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs transition disabled:opacity-60",
                isSelected ? "bg-[var(--ec-control)] text-[var(--ec-text)]" : "text-[var(--ec-muted)] enabled:hover:bg-[var(--ec-hover)] enabled:hover:text-[var(--ec-text)]",
                isActive && !isSelected && "bg-[var(--ec-hover)] text-[var(--ec-text)]",
              )}
              onClick={() => onSelect(branch.value)}
            >
              <GitBranch className="size-3.5 shrink-0 text-[var(--ec-faint)]" aria-hidden />
              <span className="min-w-0 flex-1 truncate">{branch.label}</span>
              {isSelected ? <Check className="size-3.5 shrink-0 text-[var(--ec-accent)]" aria-hidden /> : null}
            </button>
          );
        })}
      </div>
    </div>
  );
};
