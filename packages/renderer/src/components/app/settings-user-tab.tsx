import { APP_LOCALE } from "@buildwarden/shared";
import { useLatestRef } from "../../lib/use-latest-ref";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import {
  IDE_KIND_LABELS,
  type IdePathConfig,
  ATTENTION_KIND_LABELS,
  type AttentionKind,
  KEYBOARD_SHORTCUT_IDS,
  MAX_SIDEBAR_CONTRAST_STRENGTH,
  MIN_SIDEBAR_CONTRAST_STRENGTH,
  SUPPORTED_IDE_KINDS,
  type AttentionInboxSettings,
  type AppLogDirectorySizeInfo,
  type DataBackupExportResult,
  type DataBackupImportInput,
  type DataBackupImportSelection,
  type DatabaseCompactResult,
  type DatabaseStorageInfo,
  type FollowUpDelivery,
  type KeyboardShortcutId,
  type SidebarRunEntrySize,
  type SupportedIdeKind,
} from "@buildwarden/shared";
import { Keyboard } from "lucide-react";
import { Spinner } from "../ui/motion";
import { IdeBrandIcon } from "./ide-brand-icons";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";
import { Slider } from "../ui/slider";
import { SegmentedControl } from "../ui/segmented-control";

const FOLLOW_UP_DELIVERY_OPTIONS: ReadonlyArray<{ value: FollowUpDelivery; label: string }> = [
  { value: "queue", label: "Queue" },
  { value: "steer", label: "Steer" },
];
import { DataBackupControls } from "./DataBackupControls";
import { DatabaseCompactControl } from "./DatabaseCompactControl";
import { formatByteSize } from "../../lib/format-byte-size";
import { SettingsRow, SettingsSection } from "./settings-layout";
import { TerminalSettingsRow } from "./TerminalSettingsRow";

const SHORTCUT_LABELS: Record<KeyboardShortcutId, string> = {
  goHome: "Go to starting page",
  toggleSidebar: "Toggle sidebar",
  openCommandPalette: "Open command palette",
  submitComposer: "Submit run/chat from composer (queues while the agent works)",
  alternateFollowUpDelivery: "Send a follow-up the other way while the agent works (queue ↔ steer)",
  newAgentRun: "New agent run (same project; only while viewing a run)",
  switchToRecentRun1: "Recent run #1 (newest by activity across all projects)",
  switchToRecentRun2: "Recent run #2 across all projects",
  switchToRecentRun3: "Recent run #3 across all projects",
  switchToRecentRun4: "Recent run #4 across all projects",
  switchToRecentRun5: "Recent run #5 across all projects",
  deleteRun: "Delete run",
  cancelRun: "Cancel active run",
  backToProject: "Back to project",
  openSettings: "Open settings",
  closeSettings: "Close settings",
};

const SIDEBAR_RUN_ENTRY_SIZE_OPTIONS: Array<{ value: SidebarRunEntrySize; label: string; hint: string }> = [
  { value: "small", label: "Small", hint: "More runs" },
  { value: "medium", label: "Medium", hint: "Balanced" },
  { value: "large", label: "Large", hint: "More space" },
];

const rowControlClass = "w-full md:max-w-[54rem]";

const idePathPlaceholder = (kind: SupportedIdeKind): string => {
  if (kind === "vscode") {
    return "Code.exe or Visual Studio Code.app";
  }
  if (kind === "cursor") {
    return "Cursor.exe or Cursor.app";
  }
  return "idea64.exe or IntelliJ IDEA.app";
};

const formatLogDirectorySize = ({ totalBytes, fileCount, unreadableEntryCount }: AppLogDirectorySizeInfo): string => {
  const fileLabel = fileCount === 1 ? "file" : "files";
  const partialLabel = unreadableEntryCount > 0 ? " - partial" : "";
  return `${formatByteSize(totalBytes)} - ${fileCount.toLocaleString(APP_LOCALE)} ${fileLabel}${partialLabel}`;
};

const eventToKeyString = (event: KeyboardEvent): string => {
  const parts: string[] = [];
  if (event.ctrlKey || event.metaKey) parts.push("ctrl");
  if (event.altKey) parts.push("alt");
  if (event.shiftKey) parts.push("shift");
  const key = event.key.toLowerCase();
  if (key === " ") parts.push("space");
  else if (!["control", "meta", "alt", "shift"].includes(key)) parts.push(key);
  return parts.join("+");
};

const ShortcutRow = ({ label, value, onChange }: { label: string; value: string; onChange: (value: string) => void }) => {
  const [recording, setRecording] = useState(false);
  const onChangeRef = useLatestRef(onChange);

  const handleKeyDown = useCallback((event: KeyboardEvent) => {
    event.preventDefault();
    event.stopPropagation();
    const keyStr = eventToKeyString(event);
    if (keyStr === "escape") {
      setRecording(false);
      return;
    }
    onChangeRef.current(keyStr);
    setRecording(false);
  }, [onChangeRef]);

  useEffect(() => {
    if (!recording) {
      return;
    }
    window.addEventListener("keydown", handleKeyDown, { capture: true });
    return () => window.removeEventListener("keydown", handleKeyDown, { capture: true });
  }, [recording, handleKeyDown]);

  return (
    <div className="flex items-center justify-between gap-3 border-b border-[var(--ec-border)] bg-[var(--ec-panel-soft)] px-3 py-2 last:border-b-0">
      <div className="min-w-0 flex-1">
        <p className="truncate text-[13px] font-medium text-[var(--ec-text)]">{label}</p>
      </div>
      <button
        type="button"
        className="flex min-w-[128px] shrink-0 items-center gap-2 rounded-md border border-[var(--ec-border)] bg-[var(--ec-control)] px-2.5 py-1.5 text-left text-xs text-[var(--ec-text)] transition hover:bg-[var(--ec-control-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--ec-ring)]"
        onClick={() => setRecording(true)}
      >
        <Keyboard className="h-3 w-3 shrink-0 text-[var(--ec-muted)]" />
        <span className="truncate">{recording ? "Press keys..." : value || "-"}</span>
      </button>
    </div>
  );
};

const EditorPathCard = ({
  kind,
  value,
  detectedPath,
  saving,
  onValueChange,
  onPickExecutable,
  canBrowseHostPaths,
}: {
  kind: SupportedIdeKind;
  value: string;
  /** Where this editor was found on its own; null when it was not. */
  detectedPath: string | null;
  saving: boolean;
  onValueChange: (value: string) => void;
  onPickExecutable: () => void | Promise<void>;
  canBrowseHostPaths: boolean;
}) => {
  const custom = value.trim().length > 0;
  const available = custom || detectedPath !== null;
  let state = "Not found";
  if (custom) state = "Your path";
  else if (detectedPath) state = "Found";

  return (
    <div className="rounded-md border border-[var(--ec-border)] bg-[var(--ec-panel-soft)] p-3 transition hover:bg-[var(--ec-hover)]">
      <div className="flex items-start gap-3">
        <div className="flex size-10 shrink-0 items-center justify-center rounded-md border border-[var(--ec-border)] bg-[var(--ec-panel)] shadow-sm">
          <IdeBrandIcon kind={kind} className="h-7 w-7" />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center justify-between gap-2">
            <p className="truncate text-sm font-semibold text-[var(--ec-text)]">{IDE_KIND_LABELS[kind]}</p>
            <span
              className={`shrink-0 rounded-full border px-2 py-0.5 text-[10px] font-medium ${
                available
                  ? "border-[var(--ec-success-ring)] bg-[var(--ec-success-soft)] text-[var(--ec-success)]"
                  : "border-[var(--ec-border)] bg-[var(--ec-control)] text-[var(--ec-muted)]"
              }`}
            >
              {state}
            </span>
          </div>
          <p className="mt-0.5 text-[11px] text-[var(--ec-muted)]">{detectedPath && !custom ? "Installed on this computer. Enter a path to use another copy." : "Executable or app bundle"}</p>
        </div>
      </div>
      <Input
        className="mt-3 h-9 font-mono text-xs"
        value={value}
        onChange={(event) => onValueChange(event.target.value)}
        placeholder={detectedPath ?? idePathPlaceholder(kind)}
        aria-label={`Path to ${IDE_KIND_LABELS[kind]}`}
        spellCheck={false}
      />
      {canBrowseHostPaths ? <Button type="button" variant="secondary" size="sm" className="mt-2 h-8 w-full" disabled={saving} onClick={() => void onPickExecutable()}>
        Browse...
      </Button> : null}
    </div>
  );
};

export type UserSettingsTabProps = {
  busy: boolean;
  sidebarContrastStrength: number;
  sidebarRunEntrySize: SidebarRunEntrySize;
  sidebarGroupRunsByProject: boolean;
  sidebarHideActiveRuns: boolean;
  sidebarUncategorizedFirst: boolean;
  sidebarUncategorizedSection: boolean;
  attentionInboxSettings: AttentionInboxSettings;
  onAttentionInboxSettingsChange: (value: AttentionInboxSettings) => void;
  /** The Home page section, shown after the sidebar settings. */
  homeSettings?: ReactNode;
  recentRunDaysDraft: string;
  recentRunDaysInvalid: boolean;
  recentRunDaysMin: number;
  recentRunDaysMax: number;
  recentRunDaysDefault: number;
  enableDevMode: boolean;
  appLogDirPath: string;
  appLogDirectorySize: AppLogDirectorySizeInfo;
  ideDraft: Partial<Record<SupportedIdeKind, string>>;
  detectedIdePaths: IdePathConfig;
  idePathsDirty: boolean;
  idePathsSaving: boolean;
  keyboardShortcuts: Record<KeyboardShortcutId, string>;
  followUpDelivery: FollowUpDelivery;
  onFollowUpDeliveryChange: (value: FollowUpDelivery) => void;
  onSidebarContrastStrengthChange: (value: number) => void;
  onSidebarContrastStrengthCommit: (value: number) => void;
  onSidebarRunEntrySizeChange: (value: SidebarRunEntrySize) => void;
  onSidebarGroupRunsByProjectChange: (value: boolean) => void;
  onSidebarHideActiveRunsChange: (value: boolean) => void;
  onSidebarUncategorizedFirstChange: (value: boolean) => void;
  onSidebarUncategorizedSectionChange: (value: boolean) => void;
  onRecentRunDaysDraftChange: (value: string) => void;
  onEnableDevModeChange: (value: boolean) => void;
  onKeyboardShortcutChange: (id: KeyboardShortcutId, value: string) => void;
  onOpenAppLogDirectory: () => void | Promise<void>;
  onExportDataBackup: (password: string) => Promise<DataBackupExportResult>;
  onSelectDataBackupForImport: () => Promise<DataBackupImportSelection | null>;
  onImportDataBackup: (input: DataBackupImportInput) => Promise<void>;
  onResetDatabase: () => void | Promise<void>;
  onLoadDatabaseStorageInfo: () => Promise<DatabaseStorageInfo>;
  onCompactDatabase: () => Promise<DatabaseCompactResult>;
  onIdeDraftChange: (next: Partial<Record<SupportedIdeKind, string>>) => void;
  onSaveIdePaths: () => void | Promise<void>;
  onResetIdeDraft: () => void;
  onPickIdeExecutable: (kind: SupportedIdeKind) => void | Promise<void>;
  nativeActions: boolean;
};

export const UserSettingsTab = ({
  busy,
  sidebarContrastStrength,
  sidebarRunEntrySize,
  sidebarGroupRunsByProject,
  sidebarHideActiveRuns,
  sidebarUncategorizedFirst,
  sidebarUncategorizedSection,
  attentionInboxSettings,
  onAttentionInboxSettingsChange,
  homeSettings,
  recentRunDaysDraft,
  recentRunDaysInvalid,
  recentRunDaysMin,
  recentRunDaysMax,
  recentRunDaysDefault,
  enableDevMode,
  appLogDirPath,
  appLogDirectorySize,
  ideDraft,
  detectedIdePaths,
  idePathsDirty,
  idePathsSaving,
  keyboardShortcuts,
  followUpDelivery,
  onFollowUpDeliveryChange,
  onSidebarContrastStrengthChange,
  onSidebarContrastStrengthCommit,
  onSidebarRunEntrySizeChange,
  onSidebarGroupRunsByProjectChange,
  onSidebarHideActiveRunsChange,
  onSidebarUncategorizedFirstChange,
  onSidebarUncategorizedSectionChange,
  onRecentRunDaysDraftChange,
  onEnableDevModeChange,
  onKeyboardShortcutChange,
  onOpenAppLogDirectory,
  onExportDataBackup,
  onSelectDataBackupForImport,
  onImportDataBackup,
  onResetDatabase,
  onLoadDatabaseStorageInfo,
  onCompactDatabase,
  onIdeDraftChange,
  onSaveIdePaths,
  onResetIdeDraft,
  onPickIdeExecutable,
  nativeActions,
}: UserSettingsTabProps) => (
  <div className="space-y-5">
    <SettingsSection title="Sidebar" scope="browser">
      <SettingsRow
        title="Run entry size"
        description="Adjust the height of Recent Runs entries to fit more or fewer runs in the sidebar."
        align="start"
      >
        <div className={`${rowControlClass} grid gap-2 sm:grid-cols-3`} role="radiogroup" aria-label="Sidebar run entry size">
          {SIDEBAR_RUN_ENTRY_SIZE_OPTIONS.map((option) => {
            const selected = sidebarRunEntrySize === option.value;
            return (
              <label
                key={option.value}
                className={`relative cursor-pointer rounded-md border px-3 py-2.5 transition ${
                  selected
                    ? "border-[var(--ec-accent-ring)] bg-[var(--ec-accent-soft)] shadow-[var(--ec-action-shadow)]"
                    : "border-[var(--ec-border)] bg-[var(--ec-panel-soft)] hover:bg-[var(--ec-hover)]"
                }`}
              >
                <input
                  className="sr-only"
                  type="radio"
                  name="buildwarden-sidebar-run-entry-size"
                  value={option.value}
                  checked={selected}
                  disabled={busy}
                  onChange={() => onSidebarRunEntrySizeChange(option.value)}
                />
                <p className="text-sm font-medium text-[var(--ec-text)]">{option.label}</p>
                <p className="mt-1 text-xs leading-snug text-[var(--ec-muted)]">{option.hint}</p>
              </label>
            );
          })}
        </div>
      </SettingsRow>
      <SettingsRow
        title="Contrast"
        description="Blend the normal sidebar toward Primary in dark mode or Secondary in light mode. Zero keeps the standard sidebar color."
      >
        <div className={`${rowControlClass} flex items-center gap-3`}>
          <Slider
            id="sidebar-contrast-strength"
            min={MIN_SIDEBAR_CONTRAST_STRENGTH}
            max={MAX_SIDEBAR_CONTRAST_STRENGTH}
            step={1}
            value={sidebarContrastStrength}
            allowManualInput
            valueSuffix="%"
            valueInputAriaLabel="Sidebar contrast percentage"
            onValueChange={onSidebarContrastStrengthChange}
            onValueCommit={onSidebarContrastStrengthCommit}
            disabled={busy}
            aria-label="Sidebar contrast color strength"
          />
        </div>
      </SettingsRow>
      <SettingsRow
        title="Group entries by project"
        description="Show collapsible project groups. When off, runs are sorted together and each entry displays its project name."
      >
        <div className={`${rowControlClass} flex items-center justify-end gap-3`}>
          <span className="text-xs font-medium text-[var(--ec-muted)]">{sidebarGroupRunsByProject ? "Grouped" : "Flat list"}</span>
          <Switch
            checked={sidebarGroupRunsByProject}
            onCheckedChange={onSidebarGroupRunsByProjectChange}
            disabled={busy}
            aria-label="Group sidebar runs by project"
          />
        </div>
      </SettingsRow>
      <SettingsRow
        title="Hide active runs"
        description="Hide queued, preparing, and running runs from the sidebar. They remain visible in project run lists and All Runs. Off by default."
      >
        <div className={`${rowControlClass} flex items-center justify-end gap-3`}>
          <Switch
            checked={sidebarHideActiveRuns}
            onCheckedChange={onSidebarHideActiveRunsChange}
            disabled={busy}
            aria-label="Hide active runs from sidebar"
          />
        </div>
      </SettingsRow>
      <SettingsRow
        title="Show Uncategorized as a section"
        description="Use a collapsible section for uncategorized runs. When off, these runs appear directly in the sidebar."
      >
        <div className={`${rowControlClass} flex items-center justify-end gap-3`}>
          <Switch
            checked={sidebarUncategorizedSection}
            onCheckedChange={onSidebarUncategorizedSectionChange}
            disabled={busy}
            aria-label="Show Uncategorized as a section"
          />
        </div>
      </SettingsRow>
      <SettingsRow
        title="Uncategorized position"
        description="Place uncategorized runs above or below your custom run sections."
      >
        <div className={`${rowControlClass} flex items-center justify-end gap-3`}>
          <span className="text-xs font-medium text-[var(--ec-muted)]">{sidebarUncategorizedFirst ? "Above" : "Below"}</span>
          <Switch
            checked={sidebarUncategorizedFirst}
            onCheckedChange={onSidebarUncategorizedFirstChange}
            disabled={busy}
            aria-label="Show Uncategorized above custom sections"
          />
        </div>
      </SettingsRow>
      <SettingsRow
        title="Uncategorized runs window"
        description={`Show uncategorized runs with user input within this many days. Active runs and runs in custom sections stay visible regardless of age. Older runs are hidden, never deleted. Default is ${recentRunDaysDefault} days.`}
      >
        <div className={`${rowControlClass} space-y-2`}>
          <div className="flex flex-wrap items-center justify-start gap-2 md:justify-end">
            <label className="flex h-9 w-36 items-center overflow-hidden rounded-md border border-[var(--ec-border)] bg-[var(--ec-input)]">
              <input
                className="h-full min-w-0 flex-1 bg-transparent px-3 text-sm text-[var(--ec-text)] outline-none"
                type="number"
                min={recentRunDaysMin}
                max={recentRunDaysMax}
                step={1}
                value={recentRunDaysDraft}
                onChange={(event) => onRecentRunDaysDraftChange(event.target.value)}
                aria-label="Uncategorized runs days"
              />
              <span className="inline-flex h-full items-center border-l border-[var(--ec-border)] px-2 text-[11px] text-[var(--ec-muted)]">
                days
              </span>
            </label>
          </div>
          {recentRunDaysInvalid ? (
            <p className="text-xs text-[var(--ec-danger)] md:text-right">
              Enter a whole number between {recentRunDaysMin} and {recentRunDaysMax}.
            </p>
          ) : null}
        </div>
      </SettingsRow>
    </SettingsSection>

    {homeSettings}

    <SettingsSection title="Attention inbox">
      <SettingsRow title="Enable attention inbox" description="Show the inbox in navigation and publish the event types selected below. Events that occur while disabled will not appear later.">
        <div className="flex justify-end">
          <Switch aria-label="Enable attention inbox" checked={attentionInboxSettings.enabled} disabled={busy} onCheckedChange={(enabled) => onAttentionInboxSettingsChange({ ...attentionInboxSettings, enabled })} />
        </div>
      </SettingsRow>
      <SettingsRow title="Event types" description="Choose which events appear in the inbox. Approval and question prompts remain available in their runs." align="start">
        <div className="grid gap-x-5 gap-y-3 sm:grid-cols-2">
          {(Object.entries(ATTENTION_KIND_LABELS) as [AttentionKind, string][]).map(([kind, label]) => (
            <label key={kind} className="flex items-center justify-between gap-3 text-xs text-[var(--ec-text)]">
              {label}
              <Switch aria-label={label} checked={attentionInboxSettings.kinds[kind]} disabled={busy || !attentionInboxSettings.enabled} onCheckedChange={(enabled) => onAttentionInboxSettingsChange({ ...attentionInboxSettings, kinds: { ...attentionInboxSettings.kinds, [kind]: enabled } })} />
            </label>
          ))}
        </div>
      </SettingsRow>
    </SettingsSection>

    <SettingsSection title="Other" scope="mixed">
      <SettingsRow
        title="Follow-up Prompts"
        description={`Queue waits for the current turn to finish. Steer sends the message into the running turn when its provider supports it (Codex), and queues otherwise. ${keyboardShortcuts.alternateFollowUpDelivery || "The alternate shortcut"} does the opposite for one message.`}
      >
        <div className="flex justify-end">
          <SegmentedControl
            label="Follow-up delivery while the agent works"
            variant="outlined"
            options={FOLLOW_UP_DELIVERY_OPTIONS}
            value={followUpDelivery}
            disabled={busy}
            onChange={onFollowUpDeliveryChange}
          />
        </div>
      </SettingsRow>
      <TerminalSettingsRow disabled={busy} />
    </SettingsSection>

    {nativeActions ? <SettingsSection title="External editors">
      <SettingsRow
        title="Editors"
        description={
          <>
            Installed editors are found on their own and offered where you open a project or run. Set a path for one that was not found: the{" "}
            <code className="rounded bg-[var(--ec-control)] px-1 py-0.5 font-mono text-[var(--ec-text)]">.exe</code> on Windows, the{" "}
            <code className="rounded bg-[var(--ec-control)] px-1 py-0.5 font-mono text-[var(--ec-text)]">.app</code> bundle on macOS.
          </>
        }
        align="start"
      >
        <div className={`${rowControlClass} space-y-3`}>
          <div className="grid gap-3">
            {SUPPORTED_IDE_KINDS.map((kind) => {
              const value = ideDraft[kind] ?? "";
              return (
                <EditorPathCard
                  key={kind}
                  kind={kind}
                  value={value}
                  detectedPath={detectedIdePaths[kind] ?? null}
                  saving={idePathsSaving}
                  onValueChange={(nextValue) => {
                    const next = { ...ideDraft };
                    if (!nextValue.trim()) {
                      delete next[kind];
                    } else {
                      next[kind] = nextValue;
                    }
                    onIdeDraftChange(next);
                  }}
                  onPickExecutable={() => onPickIdeExecutable(kind)}
                  canBrowseHostPaths={nativeActions}
                />
              );
            })}
          </div>
          <div className="flex flex-wrap items-center justify-start gap-2 md:justify-end">
            <Button type="button" variant="secondary" size="sm" disabled={!idePathsDirty || idePathsSaving} onClick={onResetIdeDraft}>
              Reset
            </Button>
            <Button type="button" size="sm" disabled={!idePathsDirty || idePathsSaving} onClick={() => void onSaveIdePaths()}>
              {idePathsSaving ? (
                <>
                  <Spinner className="mr-2 h-4 w-4" />
                  Saving...
                </>
              ) : (
                "Save IDE paths"
              )}
            </Button>
          </div>
        </div>
      </SettingsRow>
    </SettingsSection> : null}

    <SettingsSection title="Keyboard shortcuts" scope="browser">
      <SettingsRow
        title="Shortcut bindings"
        description="Customize key combinations for common actions. Click a field and press the desired keys. Shortcuts that apply only on certain screens are noted in the label."
        align="start"
      >
        <div className={`${rowControlClass} overflow-hidden rounded-md border border-[var(--ec-border)]`}>
          {KEYBOARD_SHORTCUT_IDS.map((id) => (
            <ShortcutRow key={id} label={SHORTCUT_LABELS[id]} value={keyboardShortcuts[id]} onChange={(value) => onKeyboardShortcutChange(id, value)} />
          ))}
        </div>
      </SettingsRow>
    </SettingsSection>

    <SettingsSection title="Diagnostics">
      <SettingsRow
        title="Provider request logging"
        description="Disabled by default. When enabled, BuildWarden writes provider API requests and responses to local log files for debugging."
        align="start"
      >
        <div className={rowControlClass}>
          <div className="rounded-md border border-[var(--ec-border)] bg-[var(--ec-panel-soft)] p-3">
            <div className="flex items-center justify-between gap-3">
              <div className="min-w-0">
                <p className="text-sm font-medium text-[var(--ec-text)]">Write request/response logs</p>
                <p className="mt-1 text-xs text-[var(--ec-muted)]">
                  Logs are stored locally and can become verbose. Turn this on only when you need debugging details.
                </p>
              </div>
              <Switch checked={enableDevMode} onCheckedChange={onEnableDevModeChange} aria-label="Write request and response logs" />
            </div>
            <div className="mt-3 flex min-w-0 flex-col gap-2 border-t border-[var(--ec-border)] pt-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <p className="text-xs font-medium text-[var(--ec-text)]">Log folder</p>
                  <span className="rounded bg-[var(--ec-control)] px-2 py-0.5 text-[11px] font-medium text-[var(--ec-muted)]">
                    {formatLogDirectorySize(appLogDirectorySize)}
                  </span>
                </div>
                {appLogDirPath ? (
                  <code className="mt-1 block max-w-full truncate rounded bg-[var(--ec-control)] px-2 py-1 text-xs text-[var(--ec-muted)]">{appLogDirPath}</code>
                ) : (
                  <span className="mt-1 block text-xs text-[var(--ec-muted)]">Log folder unavailable</span>
                )}
              </div>
              {nativeActions ? <Button
                type="button"
                variant="secondary"
                size="sm"
                className="shrink-0 self-start sm:self-auto"
                disabled={!appLogDirPath}
                onClick={() => void onOpenAppLogDirectory()}
              >
                Open log folder
              </Button> : null}
            </div>
          </div>
        </div>
      </SettingsRow>
    </SettingsSection>

    {nativeActions ? <SettingsSection title="Data">
      <SettingsRow
        title="Backup and restore"
        description="Export all BuildWarden-managed data, including chats, agent runs, settings, attachments, API keys, and Git hosting tokens, to a password-encrypted backup. Source repositories and worktrees remain in their existing locations. Import replaces the current data and restarts the app."
        align="start"
      >
        <DataBackupControls
          disabled={busy}
          onExport={onExportDataBackup}
          onSelectImport={onSelectDataBackupForImport}
          onImport={onImportDataBackup}
        />
      </SettingsRow>
      <SettingsRow
        title="Reclaim database space"
        description="Deleted runs and chats leave empty space inside the database file. Compacting rewrites the file to release it and can need free disk space of up to twice the database size. Available while no runs or chats are working; BuildWarden pauses until it finishes, which can take several seconds for a large database."
      >
        <DatabaseCompactControl disabled={busy} onLoadInfo={onLoadDatabaseStorageInfo} onCompact={onCompactDatabase} />
      </SettingsRow>
      <SettingsRow
        title="Clear database"
        description="Permanently delete all projects, runs, bookmarks, providers, models, and settings. The app will restart with a fresh database. This cannot be undone."
      >
        <div className={`${rowControlClass} flex justify-start md:justify-end`}>
          <Button
            variant="danger"
            size="sm"
            disabled={busy}
            onClick={() => void onResetDatabase()}
          >
            Clear database and restart
          </Button>
        </div>
      </SettingsRow>
    </SettingsSection> : null}
  </div>
);
