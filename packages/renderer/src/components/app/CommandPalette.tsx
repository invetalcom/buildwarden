import { useDeferredValue, useEffect, useId, useMemo, useRef, useState, type ComponentType } from "react";
import { Command, Search, X, type LucideProps } from "lucide-react";
import { cn } from "../../lib/cn";
import { Button } from "../ui/button";
import { DialogOverlay } from "../ui/dialog-surface";
import { useActiveOption } from "../ui/use-active-option";

export type CommandPaletteItem = {
  id: string;
  title: string;
  subtitle?: string;
  section: string;
  keywords?: string[];
  icon?: ComponentType<LucideProps>;
  disabled?: boolean;
  onSelect: () => void | Promise<void>;
};

const normalizeSearchText = (value: string) => value.toLowerCase().replace(/\s+/g, " ").trim();

const matchesCommand = (item: CommandPaletteItem, terms: string[]) => {
  if (terms.length === 0) {
    return true;
  }
  const haystack = normalizeSearchText(
    [item.title, item.subtitle, item.section, ...(item.keywords ?? [])].filter(Boolean).join(" "),
  );
  return terms.every((term) => haystack.includes(term));
};

export const CommandPalette = ({
  open,
  items,
  onClose,
}: {
  open: boolean;
  items: CommandPaletteItem[];
  onClose: () => void;
}) => {
  const [query, setQuery] = useState("");
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listboxId = `${useId()}-results`;
  const deferredQuery = useDeferredValue(query);

  const filteredItems = useMemo(() => {
    const terms = normalizeSearchText(deferredQuery).split(" ").filter(Boolean);
    return items.filter((item) => matchesCommand(item, terms)).slice(0, 12);
  }, [deferredQuery, items]);
  const isEnabled = (index: number) => {
    const item = filteredItems[index];
    return item !== undefined && !item.disabled;
  };
  const { activeIndex, setActiveIndex, moveForKey, optionId, activeOptionRef } = useActiveOption({
    count: filteredItems.length,
    isEnabled,
    idPrefix: listboxId,
  });

  useEffect(() => {
    if (!open) {
      return;
    }
    setQuery("");
    // -1 highlights the first command that can run.
    setActiveIndex(-1);
    window.setTimeout(() => inputRef.current?.focus(), 0);
  }, [open, setActiveIndex]);

  if (!open) {
    return null;
  }

  const selectedItem = filteredItems[activeIndex] ?? null;

  const runCommand = (item: CommandPaletteItem | null) => {
    if (!item || item.disabled) {
      return;
    }
    void item.onSelect();
    onClose();
  };

  return (
    // DialogOverlay keeps Tab inside the palette and returns focus to where it was opened from.
    <DialogOverlay className="z-[120] items-start px-4 pb-6 pt-[12vh]" onDismiss={onClose}>
      <div
        data-ui="dialog"
        data-kind="command-palette"
        role="dialog"
        aria-modal="true"
        aria-label="Command palette"
        className="app-dialog w-full max-w-2xl overflow-hidden"
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            onClose();
            return;
          }
          // Arrows and Enter belong to the search field; the close button keeps its own Enter.
          if (event.target !== inputRef.current || event.nativeEvent.isComposing) {
            return;
          }
          if ((event.key === "ArrowDown" || event.key === "ArrowUp") && moveForKey(event.key)) {
            event.preventDefault();
            return;
          }
          if (event.key === "Enter") {
            event.preventDefault();
            runCommand(selectedItem);
          }
        }}
      >
        <div className="flex items-center gap-2 border-b border-[var(--ec-border)] px-3 py-2">
          <Command className="h-4 w-4 shrink-0 text-[var(--ec-accent)]" aria-hidden />
          <Search className="h-4 w-4 shrink-0 text-[var(--ec-muted)]" aria-hidden />
          <input
            ref={inputRef}
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setActiveIndex(-1);
            }}
            placeholder="Search commands, projects, runs..."
            aria-label="Search commands"
            aria-controls={listboxId}
            aria-activedescendant={selectedItem ? optionId(activeIndex) : undefined}
            className="h-9 min-w-0 flex-1 bg-transparent text-sm text-[var(--ec-text)] outline-none placeholder:text-[var(--ec-faint)]"
          />
          <Button type="button" variant="ghost" size="sm" className="h-8 w-8 p-0" onClick={onClose} aria-label="Close command palette">
            <X className="h-4 w-4" />
          </Button>
        </div>

        <div id={listboxId} role="listbox" aria-label="Commands" className="app-scrollbar max-h-[min(60vh,30rem)] overflow-y-auto p-1.5">
          {filteredItems.length === 0 ? (
            <div className="px-3 py-8 text-center text-sm text-[var(--ec-muted)]">No matching commands.</div>
          ) : (
            filteredItems.map((item, index) => {
              const Icon = item.icon;
              const active = index === activeIndex;
              return (
                <button
                  key={item.id}
                  ref={active ? activeOptionRef : undefined}
                  id={optionId(index)}
                  type="button"
                  role="option"
                  aria-selected={active}
                  // The search field keeps focus; the arrow keys move through the results.
                  tabIndex={-1}
                  disabled={item.disabled}
                  className={cn(
                    "flex w-full min-w-0 items-center gap-3 rounded-lg px-3 py-2 text-left transition",
                    active ? "bg-[var(--ec-accent-soft)] text-[var(--ec-text)]" : "text-[var(--ec-muted)] hover:bg-[var(--ec-hover)]",
                    item.disabled && "cursor-not-allowed opacity-45",
                  )}
                  onMouseMove={() => {
                    if (!active && !item.disabled) setActiveIndex(index);
                  }}
                  onClick={() => runCommand(item)}
                >
                  <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-[var(--ec-border)] bg-[var(--ec-panel)] text-[var(--ec-accent)]">
                    {Icon ? <Icon className="h-4 w-4" aria-hidden /> : <Command className="h-4 w-4" aria-hidden />}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium text-[var(--ec-text)]">{item.title}</span>
                    {item.subtitle ? <span className="block truncate text-[11px] text-[var(--ec-muted)]">{item.subtitle}</span> : null}
                  </span>
                  <span className="shrink-0 rounded-full border border-[var(--ec-border)] bg-[var(--ec-panel-soft)] px-2 py-0.5 text-[10px] text-[var(--ec-faint)]">
                    {item.section}
                  </span>
                </button>
              );
            })
          )}
        </div>
      </div>
    </DialogOverlay>
  );
};
