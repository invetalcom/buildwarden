import { SkillControls, type SkillControlsProps } from "./skill-controls";
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type ComponentType,
  type DragEvent,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react";
import {
  parseLeadingComposerCommand,
  type ComposerCommandDescriptor,
  type ComposerCommandContext,
  type FollowUpDelivery,
  type ModelExecutionControl,
  type ModelExecutionProfile,
  type RunModelConfiguration,
  type RunMode,
  type RunTokenUsage,
  type RunWorkspaceType,
  type UnifiedProviderFamily,
  type ProviderType,
} from "@buildwarden/shared";
import { Bot, BrainCircuit, Check, ChevronDown, ChevronRight, Gauge, GitBranch, ListPlus, Play, Plus, ShieldCheck, ShieldOff, SlidersHorizontal, WandSparkles, Workflow, X, Zap } from "lucide-react";
import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";
import { ContextWindowBadge } from "./ContextWindowBadge";
import { StatusBarPortal } from "../../lib/status-bar";
import { useHasStatusBar } from "../../lib/status-bar-slots";
import { AnchorDropdownPortal } from "../ui/dropdown-portal";
import { initialActiveIndex, useActiveOption } from "../ui/use-active-option";
import { useBuildWardenClient } from "../../lib/buildwarden-client";
import { createPastedTextAttachmentFile, shouldAttachPastedText } from "../../lib/pasted-text-attachment";
import { usePastedTextAttachmentThreshold } from "../../lib/pasted-text-attachment-settings";
import { ComposerPastedTextRestoreProvider } from "./composer-pasted-text-restore";
import { nextModelChipSection, type ModelChipSection } from "./model-execution-controls";

const RUN_MODES: RunMode[] = ["code", "plan", "ask"];

const FOLLOW_UP_DELIVERY_LABELS: Record<FollowUpDelivery, string> = {
  queue: "Queue follow-up",
  steer: "Steer into the running turn",
};
const FOLLOW_UP_DELIVERY_TITLES: Record<FollowUpDelivery, string> = {
  queue: "Queue for when the turn ends",
  steer: "Steer into the running turn now",
};
const withShortcut = (title: string, shortcut: string | undefined) => shortcut ? `${title} (${shortcut})` : title;

/** Closes a popover-style menu when the pointer goes down outside its root element. */
const useCloseOnOutsidePointerDown = <T extends HTMLElement>(
  rootRef: RefObject<T | null>,
  open: boolean,
  setOpen: (open: boolean) => void,
) => {
  useEffect(() => {
    if (!open) {
      return;
    }

    const handlePointerDown = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) {
        setOpen(false);
      }
    };

    window.addEventListener("mousedown", handlePointerDown);
    return () => window.removeEventListener("mousedown", handlePointerDown);
  }, [open, rootRef, setOpen]);
};
const MAX_VISIBLE_COMPOSER_COMMANDS = 5;
const MAX_COMPOSER_COMMAND_SECONDARY_CHARS = 60;

const truncateComposerCommandText = (value: string, maxChars = MAX_COMPOSER_COMMAND_SECONDARY_CHARS): string => {
  if (value.length <= maxChars) {
    return value;
  }
  return `${value.slice(0, Math.max(0, maxChars - 3)).trimEnd()}...`;
};

const getComposerCommandSecondaryText = (command: ComposerCommandDescriptor): string =>
  truncateComposerCommandText([command.argumentHint, command.description].filter(Boolean).join(" "));

function collectFilesFromDataTransfer(data: DataTransfer | null): File[] {
  if (!data) {
    return [];
  }
  // Prefer `files` only when non-empty: Chromium/Electron often mirror the same paste in both
  // `files` and `items`, and `getAsFile()` can differ slightly in `lastModified`, defeating dedupe.
  const list = data.files;
  if (list?.length) {
    return Array.from(list);
  }
  const out: File[] = [];
  for (let i = 0; i < data.items.length; i += 1) {
    const item = data.items[i];
    if (item?.kind === "file") {
      const f = item.getAsFile();
      if (f) {
        out.push(f);
      }
    }
  }
  return out;
}

const MODE_LABELS: Record<RunMode, string> = {
  ask: "Ask",
  code: "Code",
  plan: "Plan",
};

/* One look for every pill trigger in the composer toolbar: compact, borderless,
   quiet until hovered. Callers append via buttonClassName for one-off tweaks. */
/** Compact text dropdown trigger; see `.app-composer-control` in styles.css. */
const composerTriggerClass = "app-composer-control";

export interface ComposerSelectOption {
  value: string;
  label: string;
  displayLabel?: string;
  contextModelId?: string;
  providerType?: ProviderType;
  providerFamily?: UnifiedProviderFamily | null;
  executionProfile?: ModelExecutionProfile;
}

interface ComposerSelectProps {
  value: string;
  icon: ComponentType<{ className?: string }>;
  iconClassName: string;
  options: ComposerSelectOption[];
  onChange: (value: string) => void;
  disabled?: boolean;
  buttonClassName?: string;
  menuClassName?: string;
  menuWidthPx?: number;
  menuSide?: "top" | "bottom";
  selectedIconClassName?: string;
}

export const ComposerSelect = ({
  value,
  icon: Icon,
  iconClassName,
  options,
  onChange,
  disabled = false,
  buttonClassName = "",
  menuClassName = "",
  menuWidthPx = 208,
  menuSide = "top",
  selectedIconClassName = "text-[var(--ec-accent)]",
}: ComposerSelectProps) => {
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLButtonElement | null>(null);
  const listboxId = `${useId()}-listbox`;
  const selectedOption = options.find((option) => option.value === value) ?? options[0];
  const { activeIndex, setActiveIndex, moveForKey, optionId, activeOptionRef } = useActiveOption({
    count: options.length,
    isEnabled: () => true,
    idPrefix: listboxId,
  });

  const openMenu = () => {
    setActiveIndex(initialActiveIndex(options.length, () => true, options.findIndex((option) => option.value === value)));
    setOpen(true);
  };
  const pick = (option: ComposerSelectOption | undefined) => {
    if (!option) return;
    onChange(option.value);
    setOpen(false);
    anchorRef.current?.focus();
  };

  useEffect(() => {
    if (!open) return;
    const onDocKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      setOpen(false);
      anchorRef.current?.focus();
    };
    document.addEventListener("keydown", onDocKeyDown);
    return () => document.removeEventListener("keydown", onDocKeyDown);
  }, [open]);

  const handleTriggerKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (!open) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        openMenu();
      }
      return;
    }
    if (moveForKey(event.key)) {
      event.preventDefault();
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      pick(options[activeIndex]);
    } else if (event.key === "Tab") {
      setOpen(false);
    }
  };

  return (
    <div className="relative z-10">
      <button
        ref={anchorRef}
        type="button"
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={listboxId}
        aria-activedescendant={open && activeIndex >= 0 ? optionId(activeIndex) : undefined}
        className={`${composerTriggerClass} ${buttonClassName}`}
        onClick={() => (open ? setOpen(false) : openMenu())}
        onKeyDown={handleTriggerKeyDown}
        disabled={disabled || options.length === 0}
      >
        <Icon className={`h-3.5 w-3.5 ${iconClassName}`} />
        <span className="max-w-[16rem] truncate text-[var(--ec-text)]">{selectedOption?.displayLabel ?? selectedOption?.label ?? "Select"}</span>
        <ChevronDown className={`h-3.5 w-3.5 text-[var(--ec-faint)] transition ${open ? "rotate-180" : ""}`} />
      </button>
      <AnchorDropdownPortal
        open={open}
        anchorRef={anchorRef}
        onClose={() => setOpen(false)}
        align="end"
        placement={menuSide}
        widthPx={menuWidthPx}
        maxHeightPx={288}
        className={`glass-popover overflow-hidden ${menuClassName}`}
      >
        <div id={listboxId} role="listbox" className="app-scrollbar app-dropdown-scrollbar overflow-y-auto p-1" style={{ maxHeight: "inherit" }}>
          {options.map((option, index) => {
            const isSelected = option.value === value;
            const isActive = index === activeIndex;

            return (
              <button
                key={option.value}
                ref={isActive ? activeOptionRef : undefined}
                id={optionId(index)}
                type="button"
                role="option"
                tabIndex={-1}
                aria-selected={isSelected}
                className={`flex w-full items-center justify-between gap-3 rounded-sm px-2 py-1.5 text-left text-[12.5px] transition ${
                  isSelected
                    ? "bg-[var(--ec-control)] text-[var(--ec-text)]"
                    : isActive
                      ? "bg-[var(--ec-hover)] text-[var(--ec-text)]"
                      : "text-[var(--ec-muted)] hover:bg-[var(--ec-hover)] hover:text-[var(--ec-text)]"
                }`}
                onMouseMove={() => {
                  if (!isActive) setActiveIndex(index);
                }}
                onClick={() => pick(option)}
              >
                <span className="truncate">{option.label}</span>
                {isSelected ? <Check className={`h-3.5 w-3.5 shrink-0 ${selectedIconClassName}`} /> : null}
              </button>
            );
          })}
        </div>
      </AnchorDropdownPortal>
    </div>
  );
};

const reasoningControlForModel = (optionEntry: ComposerSelectOption | null | undefined) =>
  optionEntry?.executionProfile?.controls.find((entry) => entry.id === "reasoningEffort" || entry.id === "thinkingLevel");

const secondaryControlForModel = (optionEntry: ComposerSelectOption | null | undefined) =>
  optionEntry?.executionProfile?.controls.find((entry) => entry.id !== "reasoningEffort" && entry.id !== "thinkingLevel");

const normalizedModelConfiguration = (
  optionEntry: ComposerSelectOption | undefined,
  configuration: RunModelConfiguration,
): RunModelConfiguration => {
  const reasoningControl = reasoningControlForModel(optionEntry);
  const secondaryControl = secondaryControlForModel(optionEntry);
  return {
    effort: reasoningControl?.options.some((entry) => entry.value === configuration.effort) ? configuration.effort : "auto",
    executionMode: secondaryControl?.options.some((entry) => entry.value === configuration.executionMode)
      ? configuration.executionMode
      : "auto",
  };
};

const controlValueLabel = (controlEntry: ModelExecutionControl | undefined, value: string): string =>
  controlEntry?.options.find((entry) => entry.value === value)?.label ?? "Provider default";

const controlSummaryLabel = (controlEntry: ModelExecutionControl, value: string): string => {
  if (value !== "auto") return controlValueLabel(controlEntry, value);
  const noun = controlEntry.id === "reasoningEffort" || controlEntry.id === "thinkingLevel"
    ? "effort"
    : controlEntry.label.toLocaleLowerCase();
  return `Default ${noun}`;
};

type ModelConfigurationSummaryItem = {
  kind: "effort" | "secondary";
  label: string;
};

const modelConfigurationSummaryItems = (
  optionEntry: ComposerSelectOption,
  configuration: RunModelConfiguration,
): ModelConfigurationSummaryItem[] => {
  const reasoningControl = reasoningControlForModel(optionEntry);
  const secondaryControl = secondaryControlForModel(optionEntry);
  return [
    reasoningControl
      ? { kind: "effort" as const, label: controlSummaryLabel(reasoningControl, configuration.effort) }
      : null,
    secondaryControl
      ? { kind: "secondary" as const, label: controlSummaryLabel(secondaryControl, configuration.executionMode) }
      : null,
  ].filter((entry): entry is ModelConfigurationSummaryItem => entry != null);
};

const modelConfigurationSummaryValues = (
  optionEntry: ComposerSelectOption,
  configuration: RunModelConfiguration,
): string[] => modelConfigurationSummaryItems(optionEntry, configuration).map((entry) => entry.label);

const ModelConfigurationReadout = ({ items }: { items: ModelConfigurationSummaryItem[] }) => items.length > 0 ? (
  <span
    data-model-readout-meta="true"
    className="flex items-center gap-2 whitespace-nowrap text-[10px] font-normal leading-none text-[var(--ec-muted)]"
  >
    {items.map((item) => {
      const Icon = item.kind === "effort" ? BrainCircuit : Gauge;
      return (
        <span key={item.kind} className="inline-flex items-center gap-0.5">
          <Icon className="size-3 shrink-0 text-[var(--ec-faint)]" aria-hidden />
          <span>{item.label}</span>
        </span>
      );
    })}
  </span>
) : null;

const ComposerModelChip = ({
  selectedId,
  selectedIds,
  optionEntry,
  options,
  configuration,
  allowRemove,
  disabled,
  menuSide,
  onReplace,
  onConfigurationChange,
  onRemove,
}: {
  selectedId: string;
  selectedIds: string[];
  optionEntry: ComposerSelectOption;
  options: ComposerSelectOption[];
  configuration: RunModelConfiguration;
  allowRemove: boolean;
  disabled: boolean;
  menuSide: "top" | "bottom";
  onReplace: (nextModelId: string, nextConfiguration: RunModelConfiguration) => void;
  onConfigurationChange: (next: RunModelConfiguration) => void;
  onRemove: () => void;
}) => {
  const [open, setOpen] = useState(false);
  const [section, setSection] = useState<ModelChipSection>("model");
  const anchorRef = useRef<HTMLButtonElement | null>(null);
  const reasoningControl = reasoningControlForModel(optionEntry);
  const secondaryControl = secondaryControlForModel(optionEntry);
  const effortLabel = controlValueLabel(reasoningControl, configuration.effort);
  const secondaryLabel = controlValueLabel(secondaryControl, configuration.executionMode);
  const summaryItems = modelConfigurationSummaryItems(optionEntry, configuration);
  const availableModels = options.filter((entry) => entry.value === selectedId || !selectedIds.includes(entry.value));
  const rows: Array<{ id: ModelChipSection; label: string; value: string }> = [
    { id: "model", label: "Model", value: optionEntry.displayLabel ?? optionEntry.label },
    ...(reasoningControl ? [{ id: "effort" as const, label: reasoningControl.label, value: effortLabel }] : []),
    ...(secondaryControl ? [{ id: "secondary" as const, label: secondaryControl.label, value: secondaryLabel }] : []),
  ];
  const activeOptions = section === "model"
    ? availableModels.map((entry) => ({ value: entry.value, label: entry.label }))
    : section === "effort"
      ? reasoningControl?.options ?? []
      : secondaryControl?.options ?? [];
  const activeValue = section === "model"
    ? selectedId
    : section === "effort"
      ? configuration.effort
      : configuration.executionMode;

  return (
    <div className="relative z-10 inline-flex min-w-0 shrink-0 items-center">
      <button
        ref={anchorRef}
        type="button"
        data-model-readout="single"
        aria-label={`Configure ${[optionEntry.label, ...summaryItems.map((entry) => entry.label)].join(", ")}`}
        title={[optionEntry.displayLabel ?? optionEntry.label, ...summaryItems.map((entry) => entry.label)].join(" · ")}
        className="app-composer-control"
        aria-expanded={open}
        onClick={() => {
          setSection("model");
          setOpen((current) => !current);
        }}
        disabled={disabled}
      >
        <span className="flex min-w-0 items-center gap-2 text-left">
          <span className="whitespace-nowrap font-medium leading-none text-[var(--ec-text)]">{optionEntry.displayLabel ?? optionEntry.label}</span>
          <ModelConfigurationReadout items={summaryItems} />
        </span>
        <ChevronDown className={`size-3 shrink-0 text-[var(--ec-faint)] transition-transform duration-150 ${open ? "rotate-180" : ""}`} />
      </button>
      {allowRemove ? (
        <button
          type="button"
          aria-label={`Remove ${optionEntry.label}`}
          className="inline-flex size-6 items-center justify-center rounded-md text-[var(--ec-faint)] transition hover:bg-[var(--ec-hover)] hover:text-[var(--ec-text)] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--ec-accent-ring)]"
          onClick={() => {
            setOpen(false);
            onRemove();
          }}
          disabled={disabled}
        >
          <X className="h-3 w-3" />
        </button>
      ) : null}
      <AnchorDropdownPortal
        open={open}
        anchorRef={anchorRef}
        onClose={() => setOpen(false)}
        align="end"
        placement={menuSide}
        widthPx={500}
        maxHeightPx={320}
        className="glass-popover overflow-hidden"
      >
        <div className="grid min-h-44 grid-cols-[minmax(0,0.9fr)_minmax(0,1.1fr)]">
          <div className="border-r border-[var(--ec-border)] p-1.5">
            {rows.map((row) => (
              <button
                key={row.id}
                type="button"
                className={`flex w-full items-center gap-3 rounded-sm px-2 py-1.5 text-left text-[12.5px] transition ${
                  section === row.id ? "bg-[var(--ec-control)] text-[var(--ec-text)]" : "text-[var(--ec-muted)] hover:bg-[var(--ec-hover)] hover:text-[var(--ec-text)]"
                }`}
                onClick={() => setSection(row.id)}
              >
                <span className="min-w-0 flex-1 font-medium">{row.label}</span>
                <span className="max-w-24 truncate text-xs text-[var(--ec-faint)]">{row.value}</span>
                <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--ec-faint)]" />
              </button>
            ))}
          </div>
          <div className="app-scrollbar app-dropdown-scrollbar max-h-80 overflow-y-auto p-1.5">
            {activeOptions.map((entry) => {
              const isSelected = entry.value === activeValue;
              return (
                <button
                  key={entry.value}
                  type="button"
                  className={`flex w-full items-center justify-between gap-3 rounded-sm px-2 py-1.5 text-left text-[12.5px] transition ${
                    isSelected ? "bg-[var(--ec-control)] text-[var(--ec-text)]" : "text-[var(--ec-muted)] hover:bg-[var(--ec-hover)] hover:text-[var(--ec-text)]"
                  }`}
                  onClick={() => {
                    if (section === "model") {
                      const nextOption = options.find((candidate) => candidate.value === entry.value);
                      onReplace(entry.value, normalizedModelConfiguration(nextOption, configuration));
                      setSection(nextModelChipSection(nextOption?.executionProfile));
                      return;
                    }
                    onConfigurationChange(section === "effort"
                      ? { ...configuration, effort: entry.value }
                      : { ...configuration, executionMode: entry.value });
                  }}
                >
                  <span className="truncate">{entry.label}</span>
                  {isSelected ? <Check className="h-3.5 w-3.5 shrink-0 text-[var(--ec-accent)]" /> : null}
                </button>
              );
            })}
          </div>
        </div>
      </AnchorDropdownPortal>
    </div>
  );
};

const ComposerMultiModelControl = ({
  selectedOptions,
  options,
  configurationForModel,
  disabled,
  menuSide,
  onReplace,
  onConfigurationChange,
  onAdd,
  onRemove,
}: {
  selectedOptions: ComposerSelectOption[];
  options: ComposerSelectOption[];
  configurationForModel: (optionEntry: ComposerSelectOption) => RunModelConfiguration;
  disabled: boolean;
  menuSide: "top" | "bottom";
  onReplace: (currentModelId: string, nextModelId: string, nextConfiguration: RunModelConfiguration) => void;
  onConfigurationChange: (modelId: string, next: RunModelConfiguration) => void;
  onAdd: (modelId: string) => void;
  onRemove: (modelId: string) => void;
}) => {
  const [open, setOpen] = useState(false);
  const [adding, setAdding] = useState(false);
  const [activeModelId, setActiveModelId] = useState(selectedOptions[0]?.value ?? "");
  const [section, setSection] = useState<ModelChipSection>("model");
  const anchorRef = useRef<HTMLButtonElement | null>(null);
  const selectedIds = selectedOptions.map((entry) => entry.value);
  const selectedModels = selectedOptions.map((optionEntry) => ({
    optionEntry,
    configuration: configurationForModel(optionEntry),
  }));
  const activeModel = selectedModels.find((entry) => entry.optionEntry.value === activeModelId) ?? selectedModels[0];
  const unselectedOptions = options.filter((entry) => !selectedIds.includes(entry.value));

  useEffect(() => {
    if (selectedOptions.length === 0) {
      setActiveModelId("");
      return;
    }
    if (!selectedOptions.some((entry) => entry.value === activeModelId)) setActiveModelId(selectedOptions[0]!.value);
  }, [activeModelId, selectedOptions]);

  const groupSummaryForControl = (kind: "effort" | "secondary"): string | null => {
    const values = selectedModels.flatMap(({ optionEntry, configuration }) => {
      const controlEntry = kind === "effort" ? reasoningControlForModel(optionEntry) : secondaryControlForModel(optionEntry);
      if (!controlEntry) return [];
      const value = kind === "effort" ? configuration.effort : configuration.executionMode;
      return [{ controlEntry, value, label: controlSummaryLabel(controlEntry, value) }];
    });
    if (values.length === 0) return null;
    const labels = [...new Set(values.map((entry) => entry.label))];
    if (labels.length === 1) return labels[0]!;
    if (kind === "effort") return "Mixed effort";
    const controlLabels = [...new Set(values.map((entry) => entry.controlEntry.label.toLocaleLowerCase()))];
    return `Mixed ${controlLabels.length === 1 ? controlLabels[0] : "speed"}`;
  };
  const groupSummary = [
    { kind: "effort" as const, label: groupSummaryForControl("effort") },
    { kind: "secondary" as const, label: groupSummaryForControl("secondary") },
  ].filter((entry): entry is ModelConfigurationSummaryItem => entry.label != null);
  const groupLabel = selectedOptions.length === 0
    ? "Select model"
    : selectedOptions.length === 1
      ? selectedOptions[0]?.displayLabel ?? selectedOptions[0]?.label ?? "Model"
      : `${selectedOptions.length} models`;
  const tooltip = selectedModels.map(({ optionEntry, configuration }) => {
    const values = modelConfigurationSummaryValues(optionEntry, configuration);
    return `${optionEntry.displayLabel ?? optionEntry.label}${values.length > 0 ? ` — ${values.join(" · ")}` : ""}`;
  }).join("\n");

  const activeOption = activeModel?.optionEntry;
  const activeConfiguration = activeModel?.configuration ?? { effort: "auto", executionMode: "auto" };
  const reasoningControl = reasoningControlForModel(activeOption);
  const secondaryControl = secondaryControlForModel(activeOption);
  const effortLabel = controlValueLabel(reasoningControl, activeConfiguration.effort);
  const secondaryLabel = controlValueLabel(secondaryControl, activeConfiguration.executionMode);
  const rows: Array<{ id: ModelChipSection; label: string; value: string }> = activeOption ? [
    { id: "model", label: "Model", value: activeOption.displayLabel ?? activeOption.label },
    ...(reasoningControl ? [{ id: "effort" as const, label: reasoningControl.label, value: effortLabel }] : []),
    ...(secondaryControl ? [{ id: "secondary" as const, label: secondaryControl.label, value: secondaryLabel }] : []),
  ] : [];
  const availableReplacementOptions = options.filter((entry) => entry.value === activeOption?.value || !selectedIds.includes(entry.value));
  const activeOptions = section === "model"
    ? availableReplacementOptions.map((entry) => ({ value: entry.value, label: entry.label }))
    : section === "effort"
      ? reasoningControl?.options ?? []
      : secondaryControl?.options ?? [];
  const activeValue = section === "model"
    ? activeOption?.value ?? ""
    : section === "effort"
      ? activeConfiguration.effort
      : activeConfiguration.executionMode;

  return (
    <div className="relative z-10">
      <button
        ref={anchorRef}
        type="button"
        data-model-readout="multi"
        aria-label={`Configure ${[groupLabel, ...groupSummary.map((entry) => entry.label)].join(", ")}`}
        title={tooltip}
        className="app-composer-control"
        aria-expanded={open}
        onClick={() => {
          setAdding(selectedOptions.length === 0);
          setSection("model");
          setOpen((current) => !current);
        }}
        disabled={disabled || options.length === 0}
      >
        <span className="flex min-w-0 items-center gap-2 text-left">
          <span className="whitespace-nowrap font-medium leading-none text-[var(--ec-text)]">{groupLabel}</span>
          <ModelConfigurationReadout items={groupSummary} />
        </span>
        <ChevronDown className={`size-3 shrink-0 text-[var(--ec-faint)] transition-transform duration-150 ${open ? "rotate-180" : ""}`} />
      </button>
      <AnchorDropdownPortal
        open={open}
        anchorRef={anchorRef}
        onClose={() => setOpen(false)}
        align="end"
        placement={menuSide}
        widthPx={660}
        maxHeightPx={360}
        className="glass-popover overflow-hidden"
      >
        <div className="grid min-h-52 grid-cols-[minmax(0,1fr)_190px_minmax(0,1.05fr)]">
          <div className="app-scrollbar app-dropdown-scrollbar max-h-[22rem] overflow-y-auto border-r border-[var(--ec-border)] p-1.5">
            <div className="flex items-center justify-between px-2 pb-1">
              <p className="text-[11px] font-medium text-[var(--ec-faint)]">Selected models</p>
              <span className="text-[11px] text-[var(--ec-faint)]">{selectedOptions.length}</span>
            </div>
            {selectedModels.map(({ optionEntry, configuration }) => {
              const isActive = optionEntry.value === activeOption?.value && !adding;
              const summary = modelConfigurationSummaryValues(optionEntry, configuration);
              return (
                <div
                  key={optionEntry.value}
                  className={`group flex items-center rounded-lg transition ${isActive ? "bg-[var(--ec-control)]" : "hover:bg-[var(--ec-hover)]"}`}
                >
                  <button
                    type="button"
                    className={`min-w-0 flex-1 px-2.5 py-2 text-left ${isActive ? "text-[var(--ec-text)]" : "text-[var(--ec-muted)]"}`}
                    onClick={() => {
                      setAdding(false);
                      setActiveModelId(optionEntry.value);
                      setSection("model");
                    }}
                  >
                    <span className="block truncate text-[13px] font-medium">{optionEntry.displayLabel ?? optionEntry.label}</span>
                    {summary.length > 0 ? <span className="block truncate text-[11px] text-[var(--ec-faint)]">{summary.join(" · ")}</span> : null}
                  </button>
                  {selectedOptions.length > 1 ? (
                    <button
                      type="button"
                      aria-label={`Remove ${optionEntry.label}`}
                      className="mr-1 inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-[var(--ec-faint)] opacity-70 transition hover:bg-[var(--ec-hover)] hover:text-[var(--ec-text)] group-hover:opacity-100"
                      onClick={() => {
                        const remaining = selectedOptions.filter((entry) => entry.value !== optionEntry.value);
                        if (optionEntry.value === activeOption?.value) {
                          setActiveModelId(remaining[0]?.value ?? "");
                          setSection("model");
                        }
                        onRemove(optionEntry.value);
                      }}
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  ) : null}
                </div>
              );
            })}
            <button
              type="button"
              aria-label="Add model"
              disabled={unselectedOptions.length === 0}
              className={`mt-1 flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-[12.5px] transition ${
                adding ? "bg-[var(--ec-control)] text-[var(--ec-text)]" : "text-[var(--ec-muted)] hover:bg-[var(--ec-hover)] hover:text-[var(--ec-text)]"
              }`}
              onClick={() => setAdding(true)}
            >
              <Plus className="h-3.5 w-3.5" />
              Add model
            </button>
          </div>
          {adding ? (
            <div className="app-scrollbar app-dropdown-scrollbar col-span-2 max-h-[22rem] overflow-y-auto p-1.5">
              <p className="px-2 pb-1 text-[11px] font-medium text-[var(--ec-faint)]">Add model</p>
              {unselectedOptions.map((entry) => (
                <button
                  key={entry.value}
                  type="button"
                  className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-[13px] text-[var(--ec-muted)] transition hover:bg-[var(--ec-hover)] hover:text-[var(--ec-text)]"
                  onClick={() => {
                    onAdd(entry.value);
                    setActiveModelId(entry.value);
                    setAdding(false);
                    setSection(nextModelChipSection(entry.executionProfile));
                  }}
                >
                  <Bot className="h-3.5 w-3.5 shrink-0 text-[var(--ec-faint)]" />
                  <span className="truncate">{entry.label}</span>
                </button>
              ))}
            </div>
          ) : (
            <>
              <div className="border-r border-[var(--ec-border)] p-1.5">
                {rows.map((row) => (
                  <button
                    key={row.id}
                    type="button"
                    className={`flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-[12.5px] transition ${
                      section === row.id ? "bg-[var(--ec-control)] text-[var(--ec-text)]" : "text-[var(--ec-muted)] hover:bg-[var(--ec-hover)] hover:text-[var(--ec-text)]"
                    }`}
                    onClick={() => setSection(row.id)}
                  >
                    <span className="min-w-0 flex-1 font-medium">{row.label}</span>
                    <span className="max-w-20 truncate text-[11px] text-[var(--ec-faint)]">{row.value}</span>
                    <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--ec-faint)]" />
                  </button>
                ))}
              </div>
              <div className="app-scrollbar app-dropdown-scrollbar max-h-[22rem] overflow-y-auto p-1.5">
                {activeOptions.map((entry) => {
                  const isSelected = entry.value === activeValue;
                  return (
                    <button
                      key={entry.value}
                      type="button"
                      className={`flex w-full items-center justify-between gap-3 rounded-sm px-2 py-1.5 text-left text-[12.5px] transition ${
                        isSelected ? "bg-[var(--ec-control)] text-[var(--ec-text)]" : "text-[var(--ec-muted)] hover:bg-[var(--ec-hover)] hover:text-[var(--ec-text)]"
                      }`}
                      onClick={() => {
                        if (!activeOption) return;
                        if (section === "model") {
                          const nextOption = options.find((candidate) => candidate.value === entry.value);
                          onReplace(activeOption.value, entry.value, normalizedModelConfiguration(nextOption, activeConfiguration));
                          setActiveModelId(entry.value);
                          setSection(nextModelChipSection(nextOption?.executionProfile));
                          return;
                        }
                        onConfigurationChange(activeOption.value, section === "effort"
                          ? { ...activeConfiguration, effort: entry.value }
                          : { ...activeConfiguration, executionMode: entry.value });
                      }}
                    >
                      <span className="truncate">{entry.label}</span>
                      {isSelected ? <Check className="h-3.5 w-3.5 shrink-0 text-[var(--ec-accent)]" /> : null}
                    </button>
                  );
                })}
              </div>
            </>
          )}
        </div>
      </AnchorDropdownPortal>
    </div>
  );
};

const WORKSPACE_LABELS: Record<RunWorkspaceType, string> = {
  copy: "Copy",
  local: "Local",
  worktree: "Worktree",
};

const ComposerRunSettingsButton = ({
  selectedMode,
  onModeChange,
  selectedWorkspaceType,
  onWorkspaceTypeChange,
  selectedBranch,
  branchOptions,
  onBranchChange,
  branchDisabled,
  workspaceTypeOptions,
  workspaceLabels,
  disabled,
  menuSide,
}: {
  selectedMode: RunMode;
  onModeChange: (mode: RunMode) => void;
  selectedWorkspaceType?: RunWorkspaceType;
  onWorkspaceTypeChange?: (value: RunWorkspaceType) => void;
  selectedBranch?: string;
  branchOptions?: ComposerSelectOption[];
  onBranchChange?: (branch: string) => void;
  branchDisabled?: boolean;
  workspaceTypeOptions?: RunWorkspaceType[];
  workspaceLabels?: Partial<Record<RunWorkspaceType, string>>;
  disabled?: boolean;
  menuSide: "top" | "bottom";
}) => {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const workspaceLabel = selectedWorkspaceType ? (workspaceLabels?.[selectedWorkspaceType] ?? WORKSPACE_LABELS[selectedWorkspaceType]) : null;
  const summary = [MODE_LABELS[selectedMode], workspaceLabel, selectedBranch].filter(Boolean).join(" · ");

  useCloseOnOutsidePointerDown(rootRef, open, setOpen);

  const modeOptions = RUN_MODES.map((mode) => ({
    value: mode,
    label: MODE_LABELS[mode],
  }));
  const workspaceOptions = (workspaceTypeOptions ?? ["worktree", "local"]).map((value) => ({
    value,
    label: workspaceLabels?.[value] ?? WORKSPACE_LABELS[value],
  }));

  return (
    <div ref={rootRef} className={`relative ${open ? "z-[80]" : "z-10"}`}>
      <button
        type="button"
        className={`${composerTriggerClass} max-w-[22rem]`}
        onClick={() => setOpen((current) => !current)}
        disabled={disabled}
        title={summary || "Run settings"}
      >
        <SlidersHorizontal className="h-3.5 w-3.5 text-[var(--ec-muted)]" />
        <span className="flex min-w-0 items-center gap-1.5">
          <span className="shrink-0 text-[var(--ec-text)]">{MODE_LABELS[selectedMode]}</span>
          {workspaceLabel ? (
            <>
              <span className="shrink-0 text-[var(--ec-faint)]">·</span>
              <span className="shrink-0">{workspaceLabel}</span>
            </>
          ) : null}
          {selectedBranch ? (
            <>
              <span className="shrink-0 text-[var(--ec-faint)]">·</span>
              <span className="min-w-0 max-w-[10rem] truncate font-normal">{selectedBranch}</span>
            </>
          ) : null}
        </span>
        <ChevronDown className={`h-3.5 w-3.5 shrink-0 text-[var(--ec-faint)] transition ${open ? "rotate-180" : ""}`} />
      </button>
      {open ? (
        <div
          className={`glass-popover app-scrollbar absolute left-0 z-[90] w-72 max-h-80 overflow-auto p-2 ${
            menuSide === "top" ? "bottom-[calc(100%+0.5rem)]" : "top-[calc(100%+0.5rem)]"
          }`}
        >
          <div className="space-y-2">
            <div>
              <p className="px-2 pb-1 text-[11px] font-medium text-[var(--ec-faint)]">Mode</p>
              <div className="grid grid-cols-3 gap-1">
                {modeOptions.map((option) => {
                  const selected = option.value === selectedMode;
                  return (
                    <button
                      key={option.value}
                      type="button"
                      className={`rounded-lg px-2 py-1.5 text-xs transition ${
                        selected
                          ? "bg-[var(--ec-control)] text-[var(--ec-text)]"
                          : "text-[var(--ec-muted)] hover:bg-[var(--ec-hover)] hover:text-[var(--ec-text)]"
                      }`}
                      onClick={() => {
                        onModeChange(option.value as RunMode);
                      }}
                    >
                      {option.label}
                    </button>
                  );
                })}
              </div>
            </div>

            {selectedWorkspaceType && onWorkspaceTypeChange ? (
              <div>
                <p className="px-2 pb-1 text-[11px] font-medium text-[var(--ec-faint)]">Workspace</p>
                <div className="grid grid-cols-2 gap-1">
                  {workspaceOptions.map((option) => {
                    const selected = option.value === selectedWorkspaceType;
                    return (
                      <button
                        key={option.value}
                        type="button"
                        className={`rounded-lg px-2 py-1.5 text-xs transition ${
                          selected
                            ? "bg-[var(--ec-control)] text-[var(--ec-text)]"
                            : "text-[var(--ec-muted)] hover:bg-[var(--ec-hover)] hover:text-[var(--ec-text)]"
                        }`}
                        onClick={() => {
                          onWorkspaceTypeChange(option.value);
                        }}
                      >
                        {option.label}
                      </button>
                    );
                  })}
                </div>
              </div>
            ) : null}

            {selectedBranch != null && branchOptions?.length && onBranchChange ? (
              <div>
                <p className="px-2 pb-1 text-[11px] font-medium text-[var(--ec-faint)]">Branch</p>
                <div className="max-h-36 overflow-auto pr-0.5">
                  {branchOptions.map((option) => {
                    const selected = option.value === selectedBranch;
                    return (
                      <button
                        key={option.value}
                        type="button"
                        className={`flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs transition ${
                          selected
                            ? "bg-[var(--ec-control)] text-[var(--ec-text)]"
                            : "text-[var(--ec-muted)] hover:bg-[var(--ec-hover)] hover:text-[var(--ec-text)]"
                        } ${branchDisabled ? "pointer-events-none opacity-60" : ""}`}
                        onClick={() => {
                          onBranchChange(option.value);
                          setOpen(false);
                        }}
                        disabled={branchDisabled}
                      >
                        <GitBranch className="h-3.5 w-3.5 shrink-0 text-[var(--ec-faint)]" />
                        <span className="truncate">{option.label}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  );
};

const eventToKeyString = (e: KeyboardEvent<HTMLTextAreaElement>): string => {
  const parts: string[] = [];
  if (e.ctrlKey || e.metaKey) parts.push("ctrl");
  if (e.altKey) parts.push("alt");
  if (e.shiftKey) parts.push("shift");
  const key = e.key.toLowerCase();
  if (key === " ") parts.push("space");
  else if (!["control", "meta", "alt", "shift"].includes(key)) parts.push(key);
  return parts.join("+");
};

interface RunComposerProps {
  skillSession?: SkillControlsProps["session"];
  skillSelection?: string[] | null;
  onSkillSelectionChange?: (ids: string[] | null) => void;
  /** Chat variants hide run settings; launch variants use the compact creation form. */
  variant?: "default" | "chat" | "launch" | "chat-launch";
  commandContext?: ComposerCommandContext;
  projectId?: string;
  /** Renders in the footer row to the left of Cancel / Send (e.g. file attachments). */
  attachments?: ReactNode;
  /** A line of its own above the footer row, for the state of the draft or a failed submission. */
  notice?: ReactNode;
  prompt: string;
  onPromptChange: (value: string) => void;
  selectedMode: RunMode;
  onModeChange: (mode: RunMode) => void;
  selectedModelId: string;
  modelOptions: ComposerSelectOption[];
  onModelChange: (modelId: string) => void;
  /** Worktree runs: allow multiple models (one run + worktree per model). */
  modelSelectionMode?: "single" | "multi";
  selectedModelIds?: string[];
  onModelIdsChange?: (modelIds: string[]) => void;
  modelConfigurations?: Record<string, RunModelConfiguration>;
  onModelConfigurationsChange?: (configurations: Record<string, RunModelConfiguration>) => void;
  selectedBranch?: string;
  branchOptions?: ComposerSelectOption[];
  onBranchChange?: (branch: string) => void;
  branchDisabled?: boolean;
  selectedWorkspaceType?: RunWorkspaceType;
  onWorkspaceTypeChange?: (value: RunWorkspaceType) => void;
  workspaceTypeOptions?: RunWorkspaceType[];
  workspaceLabels?: Partial<Record<RunWorkspaceType, string>>;
  busy: boolean;
  readOnly?: boolean;
  isRunActive?: boolean;
  /** Keeps the prompt editable while the agent works; submitting then queues the follow-up. */
  allowInputWhileActive?: boolean;
  /** What the primary send does while the agent works; `onSubmit` performs it. */
  activeDelivery?: FollowUpDelivery;
  /** Sends the prompt the other way while the agent works. Only passed when the turn can be steered. */
  onAlternateSubmit?: () => void;
  alternateShortcut?: string;
  onCancel?: () => void;
  onSubmit: () => void;
  submitLabel?: string;
  submitIcon?: ReactNode;
  placeholder?: string;
  dropdownSide?: "top" | "bottom";
  submitDisabled?: boolean;
  sticky?: boolean;
  /** Tighter padding and shorter default textarea min-height (e.g. agent run footer). */
  dense?: boolean;
  submitShortcut?: string;
  onPromptKeyDown?: (event: KeyboardEvent<HTMLTextAreaElement>) => void;
  /** Pasted or dropped files are added like Attach; parent should merge with `appendChatAttachmentFiles` from `@buildwarden/shared`. */
  onAddAttachmentFiles?: (files: File[]) => void;
  attachmentInputDisabled?: boolean;
  textareaClassName?: string;
  autoFocus?: boolean;
  promptInputRef?: RefObject<HTMLTextAreaElement | null>;
  contextHistoryText?: string;
  contextAttachmentFiles?: File[];
  showContextBadge?: boolean;
  tokenUsage?: Partial<RunTokenUsage> | null;
  reasoningEffort?: string;
  anthropicEffort?: string;
  onReasoningEffortChange?: (value: string) => void;
  onAnthropicEffortChange?: (value: string) => void;
  executionMode?: string;
  onExecutionModeChange?: (value: string) => void;
  yoloMode?: boolean;
  onYoloModeChange?: (value: boolean) => void;
  delegationEnabled?: boolean;
  delegationAvailable?: boolean;
  onDelegationEnabledChange?: (value: boolean) => void;
}

export const RunComposer = ({
  skillSession, skillSelection, onSkillSelectionChange,
  variant = "default",
  commandContext = "run",
  projectId,
  attachments,
  notice,
  prompt,
  onPromptChange,
  selectedMode,
  onModeChange,
  selectedModelId,
  modelOptions,
  onModelChange,
  modelSelectionMode = "single",
  selectedModelIds = [],
  onModelIdsChange,
  modelConfigurations = {},
  onModelConfigurationsChange,
  selectedBranch,
  branchOptions,
  onBranchChange,
  branchDisabled = false,
  selectedWorkspaceType,
  onWorkspaceTypeChange,
  workspaceTypeOptions,
  workspaceLabels,
  busy: operationBusy,
  readOnly = false,
  isRunActive = false,
  allowInputWhileActive = false,
  activeDelivery = "queue",
  onAlternateSubmit,
  alternateShortcut,
  onCancel,
  onSubmit,
  submitLabel = "Send",
  submitIcon = <Play data-icon="inline-end" />,
  placeholder = "Ask BuildWarden to continue this run, refine the diff, fix a bug, or explain a change.",
  dropdownSide = "top",
  submitDisabled,
  sticky = true,
  dense = false,
  submitShortcut,
  onPromptKeyDown,
  onAddAttachmentFiles,
  attachmentInputDisabled = false,
  textareaClassName = "",
  autoFocus = false,
  promptInputRef,
  contextHistoryText,
  contextAttachmentFiles,
  showContextBadge = true,
  tokenUsage,
  reasoningEffort = "",
  anthropicEffort = "",
  onReasoningEffortChange,
  onAnthropicEffortChange,
  executionMode = "auto",
  onExecutionModeChange,
  yoloMode = false,
  onYoloModeChange,
  delegationEnabled = false,
  delegationAvailable = false,
  onDelegationEnabledChange,
}: RunComposerProps) => {
  const busy = operationBusy || readOnly;
  const queuesWhileActive = isRunActive && allowInputWhileActive;
  /** The prompt is locked only while a turn runs and follow-ups cannot queue. */
  const inputLocked = isRunActive && !allowInputWhileActive;
  const buildwarden = useBuildWardenClient();
  const isChat = variant === "chat" || variant === "chat-launch";
  const isLaunch = variant === "launch" || variant === "chat-launch";
  const internalTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const textareaRef = promptInputRef ?? internalTextareaRef;
  const pastedTextAttachmentThreshold = usePastedTextAttachmentThreshold();
  const modelSelectOptions = modelOptions;
  const multiModelChange = onModelIdsChange;
  const useMultiModel = !isChat && modelSelectionMode === "multi" && typeof multiModelChange === "function";
  const selectedContextModelIds = useMemo(() => {
    if (useMultiModel) {
      return modelSelectOptions
        .filter((option) => selectedModelIds.includes(option.value))
        .map((option) => option.contextModelId ?? option.value);
    }
    if (!selectedModelId) {
      return [];
    }
    const selectedOption = modelSelectOptions.find((option) => option.value === selectedModelId);
    return [selectedOption?.contextModelId ?? selectedModelId];
  }, [modelSelectOptions, selectedModelId, selectedModelIds, useMultiModel]);
  const activeModelOption = useMemo(() => {
    if (!useMultiModel) {
      return modelSelectOptions.find((option) => option.value === selectedModelId) ?? null;
    }
    const selectedOptions = modelSelectOptions.filter((option) => selectedModelIds.includes(option.value));
    if (selectedOptions.length === 0) {
      return null;
    }
    const first = selectedOptions[0]!;
    const uniform = selectedOptions.every(
      (option) => option.providerType === first.providerType && option.providerFamily === first.providerFamily,
    );
    return uniform ? first : null;
  }, [modelSelectOptions, selectedModelId, selectedModelIds, useMultiModel]);
  const effectiveCommandContext: ComposerCommandContext = isChat ? "chat" : commandContext;
  const leadingComposerCommand = useMemo(() => parseLeadingComposerCommand(prompt), [prompt]);
  const slashCommandQuery = useMemo(() => {
    const trimmedStart = prompt.trimStart();
    if (!trimmedStart.startsWith("/")) {
      return null;
    }
    const token = trimmedStart.split(/\s/, 1)[0] ?? "/";
    return token.toLowerCase();
  }, [prompt]);
  const commandModelId = useMemo(() => {
    if (useMultiModel) {
      return activeModelOption?.value ?? "";
    }
    return selectedModelId;
  }, [activeModelOption?.value, selectedModelId, useMultiModel]);
  const [availableComposerCommands, setAvailableComposerCommands] = useState<ComposerCommandDescriptor[]>([]);
  const [composerCommandsLoading, setComposerCommandsLoading] = useState(false);
  const [showAllComposerCommands, setShowAllComposerCommands] = useState(false);
  const composerCommandRequestRef = useRef(0);
  const composerCommandCacheRef = useRef(new Map<string, ComposerCommandDescriptor[]>());
  const canLoadComposerCommands =
    Boolean(slashCommandQuery) && !busy && !inputLocked && Boolean(commandModelId) && effectiveCommandContext !== "chat";

  useEffect(() => {
    setShowAllComposerCommands(false);
  }, [commandModelId, effectiveCommandContext, slashCommandQuery]);

  useEffect(() => {
    if (!canLoadComposerCommands || !slashCommandQuery) {
      composerCommandRequestRef.current += 1;
      setAvailableComposerCommands([]);
      setComposerCommandsLoading(false);
      return;
    }

    const cacheKey = [commandModelId, projectId ?? "", effectiveCommandContext, slashCommandQuery].join("|");
    const cached = composerCommandCacheRef.current.get(cacheKey);
    if (cached) {
      setAvailableComposerCommands(cached);
      setComposerCommandsLoading(false);
      return;
    }

    const requestId = composerCommandRequestRef.current + 1;
    composerCommandRequestRef.current = requestId;
    setComposerCommandsLoading(true);

    const timerId = window.setTimeout(() => {
      void buildwarden
        .listComposerCommands({
          modelId: commandModelId,
          projectId,
          context: effectiveCommandContext,
          query: slashCommandQuery,
        })
        .then((commands) => {
          composerCommandCacheRef.current.set(cacheKey, commands);
          if (composerCommandRequestRef.current === requestId) {
            setAvailableComposerCommands(commands);
          }
        })
        .catch(() => {
          if (composerCommandRequestRef.current === requestId) {
            setAvailableComposerCommands([]);
          }
        })
        .finally(() => {
          if (composerCommandRequestRef.current === requestId) {
            setComposerCommandsLoading(false);
          }
        });
    }, 80);

    return () => window.clearTimeout(timerId);
  }, [buildwarden, canLoadComposerCommands, commandModelId, effectiveCommandContext, projectId, slashCommandQuery]);

  let visibleComposerCommands: ComposerCommandDescriptor[] = [];
  if (canLoadComposerCommands) {
    visibleComposerCommands = showAllComposerCommands
      ? availableComposerCommands
      : availableComposerCommands.slice(0, MAX_VISIBLE_COMPOSER_COMMANDS);
  }
  const hasMoreComposerCommands =
    canLoadComposerCommands && !showAllComposerCommands && availableComposerCommands.length > MAX_VISIBLE_COMPOSER_COMMANDS;
  const hasSupportedLeadingCommand = Boolean(
    leadingComposerCommand && availableComposerCommands.some((command) => command.command === leadingComposerCommand.command),
  );
  const showUnsupportedSlashCommand =
    Boolean(slashCommandQuery && slashCommandQuery.length > 1) &&
    visibleComposerCommands.length === 0 &&
    !hasSupportedLeadingCommand &&
    prompt.trimStart().startsWith("/") &&
    !busy &&
    !inputLocked &&
    !composerCommandsLoading;
  const selectComposerCommand = (command: ComposerCommandDescriptor) => {
    const parsed = parseLeadingComposerCommand(prompt);
    if (command.effect === "set-run-mode") {
      if (command.runMode) {
        onModeChange(command.runMode);
      }
      onPromptChange(parsed?.argument ?? "");
      textareaRef.current?.focus();
      return;
    }

    const argument = parsed?.argument ?? "";
    const argumentSuffix = argument ? ` ${argument}` : " ";
    onPromptChange(`${command.command}${argumentSuffix}`);
    setShowAllComposerCommands(false);
    textareaRef.current?.focus();
  };
  const selectedModelOptions = useMemo(() => {
    if (!useMultiModel) return modelSelectOptions.filter((option) => option.value === selectedModelId);
    const byId = new Map(modelSelectOptions.map((option) => [option.value, option]));
    return selectedModelIds.flatMap((id) => {
      const optionEntry = byId.get(id);
      return optionEntry ? [optionEntry] : [];
    });
  }, [modelSelectOptions, selectedModelId, selectedModelIds, useMultiModel]);
  const isAnthropicOption = (optionEntry: ComposerSelectOption) =>
    optionEntry.providerType === "claude-code" || (optionEntry.providerType === "ai-sdk" && optionEntry.providerFamily === "anthropic");
  const configurationForModel = (optionEntry: ComposerSelectOption): RunModelConfiguration => normalizedModelConfiguration(
    optionEntry,
    (useMultiModel ? modelConfigurations[optionEntry.value] : undefined) ?? {
      effort: isAnthropicOption(optionEntry) ? anthropicEffort : reasoningEffort,
      executionMode,
    },
  );
  const applySingleModelConfiguration = (modelId: string, next: RunModelConfiguration) => {
    const optionEntry = modelSelectOptions.find((entry) => entry.value === modelId);
    if (optionEntry && isAnthropicOption(optionEntry)) onAnthropicEffortChange?.(next.effort);
    else onReasoningEffortChange?.(next.effort);
    onExecutionModeChange?.(next.executionMode);
  };
  const changeModelConfiguration = (modelId: string, next: RunModelConfiguration) => {
    if (!useMultiModel) {
      applySingleModelConfiguration(modelId, next);
      return;
    }
    onModelConfigurationsChange?.({ ...modelConfigurations, [modelId]: next });
  };
  const replaceSelectedModel = (currentId: string, nextId: string, nextConfiguration: RunModelConfiguration) => {
    if (!useMultiModel) {
      onModelChange(nextId);
      applySingleModelConfiguration(nextId, nextConfiguration);
      return;
    }
    multiModelChange(selectedModelIds.map((id) => id === currentId ? nextId : id));
    const nextConfigurations = { ...modelConfigurations };
    delete nextConfigurations[currentId];
    nextConfigurations[nextId] = nextConfiguration;
    onModelConfigurationsChange?.(nextConfigurations);
  };
  const addSelectedModel = (modelId: string) => {
    if (!useMultiModel || selectedModelIds.includes(modelId)) return;
    multiModelChange([...selectedModelIds, modelId]);
    onModelConfigurationsChange?.({
      ...modelConfigurations,
      [modelId]: { effort: "auto", executionMode: "auto" },
    });
  };
  const removeSelectedModel = (modelId: string) => {
    if (!useMultiModel || selectedModelIds.length <= 1) return;
    multiModelChange(selectedModelIds.filter((id) => id !== modelId));
    const nextConfigurations = { ...modelConfigurations };
    delete nextConfigurations[modelId];
    onModelConfigurationsChange?.(nextConfigurations);
  };
  const branchSelectOptions = branchOptions?.map((option) => ({
    value: option.value,
    label: option.label,
  }));
  const modelOk = selectedModelOptions.length > 0;
  const isSubmitDisabled = readOnly || (submitDisabled ?? (busy || inputLocked || !prompt.trim() || !modelOk));
  const alternateAvailable = queuesWhileActive && Boolean(onAlternateSubmit);
  const primaryDelivery = queuesWhileActive ? activeDelivery : null;
  const alternateDelivery: FollowUpDelivery = activeDelivery === "steer" ? "queue" : "steer";
  const handlePromptKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (readOnly) return;
    // Enter and arrow keys belong to the IME while its candidate window is open.
    // Safari can report the confirmation key with isComposing=false and code 229.
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    onPromptKeyDown?.(event);
    if (event.defaultPrevented) {
      return;
    }
    const pressed = eventToKeyString(event);
    if (alternateAvailable && alternateShortcut && pressed === alternateShortcut) {
      event.preventDefault();
      if (!isSubmitDisabled) onAlternateSubmit?.();
      return;
    }
    if (!submitShortcut || isSubmitDisabled) {
      return;
    }
    if (pressed !== submitShortcut) {
      return;
    }
    event.preventDefault();
    onSubmit();
  };

  const handlePromptPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    if (!onAddAttachmentFiles || attachmentInputDisabled || busy || inputLocked) {
      return;
    }
    const pasted = collectFilesFromDataTransfer(event.clipboardData);
    if (pasted.length === 0) {
      const pastedText = event.clipboardData.getData("text/plain");
      if (!shouldAttachPastedText(pastedText, pastedTextAttachmentThreshold)) {
        return;
      }
      event.preventDefault();
      onAddAttachmentFiles([createPastedTextAttachmentFile(pastedText)]);
      return;
    }
    event.preventDefault();
    onAddAttachmentFiles(pasted);
  };

  const canAttachFiles = Boolean(onAddAttachmentFiles) && !attachmentInputDisabled && !busy && !inputLocked;

  const handleFileDragOver = (event: DragEvent<HTMLDivElement>) => {
    // File contents are protected until drop; the type is available during dragover.
    if (!event.dataTransfer.types.includes("Files")) return;
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = canAttachFiles ? "copy" : "none";
  };

  const handleFileDrop = (event: DragEvent<HTMLDivElement>) => {
    const files = collectFilesFromDataTransfer(event.dataTransfer);
    if (files.length === 0 && !event.dataTransfer.types.includes("Files")) return;
    // Never navigate to a dropped file, including when the composer is locked.
    event.preventDefault();
    event.stopPropagation();
    if (!canAttachFiles || files.length === 0) return;
    onAddAttachmentFiles?.(files);
    textareaRef.current?.focus();
  };

  const restorePastedText = (value: string) => {
    const textarea = textareaRef.current;
    const selectionStart = Math.min(textarea?.selectionStart ?? prompt.length, prompt.length);
    const selectionEnd = Math.min(textarea?.selectionEnd ?? selectionStart, prompt.length);
    const nextPrompt = `${prompt.slice(0, selectionStart)}${value}${prompt.slice(selectionEnd)}`;
    const nextCursorPosition = selectionStart + value.length;
    onPromptChange(nextPrompt);
    window.requestAnimationFrame(() => {
      textareaRef.current?.focus();
      textareaRef.current?.setSelectionRange(nextCursorPosition, nextCursorPosition);
    });
  };

  const hasStatusBar = useHasStatusBar();
  let textareaMinClass = dense ? "min-h-[var(--bw-composer-height,3.5rem)]" : "min-h-[var(--bw-composer-height,5rem)]";
  if (isChat) {
    textareaMinClass = dense ? "min-h-[var(--bw-composer-height,4rem)]" : "min-h-[var(--bw-composer-height,6rem)]";
  }

  useEffect(() => {
    if (!autoFocus || operationBusy || inputLocked) {
      return;
    }
    const frameId = window.requestAnimationFrame(() => {
      textareaRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(frameId);
  }, [autoFocus, operationBusy, inputLocked, textareaRef]);

  return (
    <div
      className={
        sticky
          ? "sticky bottom-0 z-10 pb-1"
          : /* In-flow composer: lift above following cards so dropdowns aren’t covered by later siblings (e.g. Chat search). */
            "relative z-20"
      }
    >
      <div className={isLaunch ? "" : dense ? "p-1" : "p-1.5"}>
        <div data-ui="composer" className={isLaunch ? "app-run-launch-shell" : "app-composer-shell"}
          onDragOver={handleFileDragOver} onDrop={handleFileDrop}>
          {isLaunch ? <div className="px-3 pt-2.5 text-[11px] text-[var(--ec-faint)]">{isChat ? "New chat" : "New run"}</div> : null}
          <Textarea
            ref={textareaRef}
            className={`${isLaunch ? "min-h-[var(--bw-composer-height,5rem)] rounded-none pt-1.5 pb-2" : `${textareaMinClass} rounded-t-[var(--radius-xl)] rounded-b-none pb-1 pt-2.5`} !border-0 !bg-transparent resize-none px-3 text-[13.5px] leading-relaxed placeholder:text-[13.5px] placeholder:font-normal focus:!border-transparent focus:!ring-0 ${textareaClassName}`.trim()}
            aria-label={isLaunch ? (isChat ? "New chat prompt" : "New run prompt") : undefined}
            placeholder={placeholder}
            value={prompt}
            autoFocus={autoFocus}
            onChange={(event) => onPromptChange(event.target.value)}
            onKeyDown={handlePromptKeyDown}
            onPaste={handlePromptPaste}
            disabled={operationBusy || inputLocked}
            readOnly={readOnly}
          />
          {visibleComposerCommands.length > 0 ? (
            <div className="mx-2 mb-1 flex flex-wrap gap-1 px-1 pt-1">
              {visibleComposerCommands.map((command) => {
                const secondaryText = getComposerCommandSecondaryText(command);
                return (
                  <button
                    key={command.id}
                    type="button"
                    className="inline-flex max-w-full min-w-0 items-center gap-1.5 overflow-hidden whitespace-nowrap rounded-md bg-[var(--ec-control)] px-2 py-1 text-left text-xs text-[var(--ec-text)] transition hover:bg-[var(--ec-control-hover)]"
                    onClick={() => selectComposerCommand(command)}
                    title={[command.argumentHint, command.description].filter(Boolean).join(" ")}
                  >
                    <WandSparkles className="h-3.5 w-3.5 shrink-0 text-[var(--ec-accent)]" />
                    <span className="shrink-0 font-mono">{command.command}</span>
                    {secondaryText ? <span className="min-w-0 truncate text-[var(--ec-muted)]">{secondaryText}</span> : null}
                  </button>
                );
              })}
              {hasMoreComposerCommands ? (
                <button
                  type="button"
                  className="inline-flex items-center rounded-md bg-[var(--ec-control)] px-2 py-1 text-xs text-[var(--ec-muted)] transition hover:bg-[var(--ec-control-hover)] hover:text-[var(--ec-text)]"
                  onClick={() => {
                    setShowAllComposerCommands(true);
                    textareaRef.current?.focus();
                  }}
                  title="Show all slash commands"
                >
                  ...
                </button>
              ) : null}
            </div>
          ) : null}
          {visibleComposerCommands.length === 0 && showUnsupportedSlashCommand ? (
            <div className="mx-2 mb-1 px-1 pt-1 text-[11px] text-[var(--ec-danger)]">
              Slash command is not available for the selected model provider.
            </div>
          ) : null}
          {notice}
          <div className={`${isLaunch ? "app-run-launch-toolbar flex-wrap" : "app-composer-toolbar"} flex flex-col gap-1 px-1.5 pb-1.5 pt-0.5 sm:flex-row sm:items-center sm:justify-between`}>
            <div className="flex min-w-0 flex-wrap items-center gap-0.5">
              <ComposerPastedTextRestoreProvider onRestore={restorePastedText}>
                {attachments}
                <SkillControls projectId={projectId} session={skillSession} selection={skillSelection} onSelectionChange={onSkillSelectionChange}
                  disabled={busy || readOnly || isRunActive} onMention={(mention) => onPromptChange(`${prompt}${prompt && !prompt.endsWith("\n") ? "\n" : ""}${mention} `)} />
              </ComposerPastedTextRestoreProvider>
              {!isChat ? (
                <ComposerRunSettingsButton
                  selectedMode={selectedMode}
                  onModeChange={onModeChange}
                  selectedWorkspaceType={selectedWorkspaceType}
                  onWorkspaceTypeChange={onWorkspaceTypeChange}
                  selectedBranch={selectedBranch}
                  branchOptions={branchSelectOptions}
                  onBranchChange={onBranchChange}
                  branchDisabled={branchDisabled}
                  workspaceTypeOptions={workspaceTypeOptions}
                  workspaceLabels={workspaceLabels}
                  disabled={busy}
                  menuSide={dropdownSide}
                />
              ) : null}
              {!isChat && onYoloModeChange ? (
                <button
                  type="button"
                  aria-label="Full access"
                  aria-pressed={yoloMode}
                  title={
                    yoloMode
                      ? "Full access on: BuildWarden will not ask before tools or shell commands."
                      : "Full access off: BuildWarden will ask before untrusted tools or shell commands."
                  }
                  disabled={busy}
                  onClick={() => onYoloModeChange(!yoloMode)}
                  data-tone={yoloMode ? "danger" : undefined}
                  className="app-composer-control"
                >
                  {yoloMode ? <ShieldOff className="size-3.5 shrink-0" aria-hidden /> : <ShieldCheck className="size-3.5 shrink-0" aria-hidden />}
                  <span aria-hidden>{yoloMode ? "Full access" : "Ask first"}</span>
                </button>
              ) : null}
              {!isChat && onDelegationEnabledChange ? (
                <button
                  type="button"
                  aria-label="Orchestration"
                  aria-pressed={delegationEnabled}
                  title={
                    delegationAvailable
                      ? "Allow this run to coordinate durable, isolated child runs across the configured orchestration team."
                      : "Configure at least one valid role in Settings > Orchestration before enabling orchestration."
                  }
                  disabled={busy || !delegationAvailable}
                  onClick={() => onDelegationEnabledChange(!delegationEnabled)}
                  data-tone={delegationEnabled ? "accent" : undefined}
                  className="app-composer-control"
                >
                  <Workflow className="size-3.5 shrink-0" aria-hidden />
                  {delegationEnabled ? <span aria-hidden>Team</span> : null}
                </button>
              ) : null}
            </div>
            <div className="flex min-w-0 items-center justify-end gap-1">
              {useMultiModel ? (
                <ComposerMultiModelControl
                  selectedOptions={selectedModelOptions}
                  options={modelSelectOptions}
                  configurationForModel={configurationForModel}
                  disabled={busy}
                  menuSide={dropdownSide}
                  onReplace={replaceSelectedModel}
                  onConfigurationChange={changeModelConfiguration}
                  onAdd={addSelectedModel}
                  onRemove={removeSelectedModel}
                />
              ) : selectedModelOptions.length > 0 ? selectedModelOptions.map((optionEntry) => (
                  <ComposerModelChip
                    key="model-chip"
                    selectedId={optionEntry.value}
                    selectedIds={[selectedModelId]}
                    optionEntry={optionEntry}
                    options={modelSelectOptions}
                    configuration={configurationForModel(optionEntry)}
                    allowRemove={false}
                    disabled={busy}
                    menuSide={dropdownSide}
                    onReplace={(nextModelId, nextConfiguration) => replaceSelectedModel(optionEntry.value, nextModelId, nextConfiguration)}
                    onConfigurationChange={(next) => changeModelConfiguration(optionEntry.value, next)}
                    onRemove={() => removeSelectedModel(optionEntry.value)}
                  />
                )) : (
                  <ComposerSelect
                    value={selectedModelId}
                    icon={Bot}
                    iconClassName="text-[var(--ec-muted)]"
                    options={modelSelectOptions}
                    onChange={onModelChange}
                    disabled={busy}
                    menuWidthPx={352}
                    menuSide={dropdownSide}
                    selectedIconClassName="text-[var(--ec-accent)]"
                  />
                )}
              {showContextBadge ? (
                <StatusBarPortal slot="session">
                  <ContextWindowBadge
                    modelIds={selectedContextModelIds}
                    prompt={prompt}
                    historyText={contextHistoryText}
                    attachmentFiles={contextAttachmentFiles}
                    isRun={!isChat}
                    tokenUsage={tokenUsage}
                    variant={hasStatusBar ? "statusbar" : "ring"}
                  />
                </StatusBarPortal>
              ) : null}
              {isRunActive ? (
                <Button variant="danger" size="sm" className="h-7 rounded-md px-2.5 text-xs" onClick={onCancel}>
                  Cancel run
                </Button>
              ) : null}
              {alternateAvailable ? (
                <Button
                  variant="secondary"
                  size="sm"
                  className="h-7 w-7 shrink-0 rounded-full p-0 [&_svg]:m-0 [&_svg]:h-3.5 [&_svg]:w-3.5"
                  disabled={isSubmitDisabled}
                  onClick={onAlternateSubmit}
                  title={withShortcut(FOLLOW_UP_DELIVERY_TITLES[alternateDelivery], alternateShortcut)}
                  aria-label={FOLLOW_UP_DELIVERY_LABELS[alternateDelivery]}
                >
                  {alternateDelivery === "steer" ? <Zap aria-hidden /> : <ListPlus aria-hidden />}
                </Button>
              ) : null}
              <Button
                size="sm"
                className={isLaunch
                  ? "h-7 shrink-0 rounded-md px-2.5 text-xs shadow-none [&_svg]:size-3.5"
                  : "app-composer-send h-7 w-7 shrink-0 rounded-full p-0 text-sm [&_svg]:m-0 [&_svg]:h-4 [&_svg]:w-4"}
                disabled={isSubmitDisabled}
                onClick={onSubmit}
                title={primaryDelivery ? withShortcut(FOLLOW_UP_DELIVERY_TITLES[primaryDelivery], submitShortcut) : submitLabel}
                aria-label={primaryDelivery ? FOLLOW_UP_DELIVERY_LABELS[primaryDelivery] : submitLabel}
              >
                {primaryDelivery === "steer" ? <Zap data-icon="inline-end" /> : null}
                {primaryDelivery === "queue" ? <ListPlus data-icon="inline-end" /> : null}
                {primaryDelivery ? null : submitIcon}
                <span className={isLaunch ? "" : "sr-only"}>{primaryDelivery ? FOLLOW_UP_DELIVERY_LABELS[primaryDelivery] : submitLabel}</span>
              </Button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
