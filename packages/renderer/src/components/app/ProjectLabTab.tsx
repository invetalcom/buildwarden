import { APP_LOCALE } from "@buildwarden/shared";
import { branchSelectOptions } from "../../lib/branch-options";
import type { ProjectLabEventRecord, ProjectLabMode, ProjectLabSettings, ProjectSnapshot, ProviderType, UnifiedProviderFamily } from "@buildwarden/shared";
import { Bot, ChevronDown, ChevronRight, ExternalLink, FileText, Rocket, ShieldCheck, Sparkles, Trash2 } from "lucide-react";
import { Spinner } from "../ui/motion";
import type { ReactNode } from "react";
import { useCallback, useMemo, useState } from "react";
import { useLazyResource } from "../../lib/use-lazy-resource";
import { useBuildWardenClient } from "../../lib/buildwarden-client";
import { Button } from "../ui/button";
import { Card } from "../ui/card";
import { Input } from "../ui/input";
import { Select } from "../ui/select";

type ModelOption = {
  id: string;
  label: string;
  modelId: string;
  providerType: ProviderType;
  providerFamily: UnifiedProviderFamily | null;
};

export type ProjectLabTabProps = {
  project: ProjectSnapshot;
  modelOptions: ModelOption[];
  settings: ProjectLabSettings;
  busy: boolean;
  branchOptions: string[];
  selectedBaseBranch: string;
  onBaseBranchChange: (value: string) => void;
  onSettingsChange: (settings: ProjectLabSettings) => void | Promise<void>;
  onRunProjectLab: (input: { mode: ProjectLabMode; baseBranch: string; implementationModelId: string; reviewModelId: string }) => void | Promise<void>;
  onDeleteThread: (threadId: string) => void | Promise<void>;
  onOpenImplementationRun: (runId: string) => void;
};

const PROJECT_LAB_MODE_OPTIONS: Array<{ mode: ProjectLabMode; label: string; description: string }> = [
  {
    mode: "new-feature",
    label: "New feature",
    description: "Find one useful product capability and implement the smallest reviewable slice.",
  },
  {
    mode: "bugfix",
    label: "Bugfix",
    description: "Find one likely defect or sharp edge and implement a focused fix.",
  },
  {
    mode: "refactoring",
    label: "Refactoring",
    description: "Find one bounded cleanup that improves maintainability without changing behavior.",
  },
  {
    mode: "rfc-only",
    label: "RFC only",
    description: "Find a larger opportunity and write an RFC instead of changing code.",
  },
];

const modeLabel = (mode: ProjectLabMode) => PROJECT_LAB_MODE_OPTIONS.find((option) => option.mode === mode)?.label ?? "Project Lab";

const eventToneClass = (role: ProjectLabEventRecord["role"]) => {
  if (role === "implementation") {
    return "border-[var(--ec-info-ring)] bg-[var(--ec-info-soft)]";
  }
  if (role === "review") {
    return "border-[var(--ec-success-ring)] bg-[var(--ec-success-soft)]";
  }
  if (role === "rfc") {
    return "border-[var(--ec-secondary-ring)] bg-[var(--ec-secondary-soft)]";
  }
  return "border-[var(--ec-border)] bg-[var(--ec-panel)]";
};

const renderLabText = (text: string, className = ""): ReactNode => (
  <span className={`whitespace-pre-wrap break-words ${className}`}>{text}</span>
);

const implementationStatusLabel = (status: NonNullable<ProjectSnapshot["labThreads"][number]["implementationRun"]>["status"]) => {
  if (status === "completed") {
    return "Implementation completed";
  }
  if (status === "failed") {
    return "Implementation failed";
  }
  if (status === "cancelled") {
    return "Implementation cancelled";
  }
  return "Implementation running";
};

const implementationStatusToneClass = (status: NonNullable<ProjectSnapshot["labThreads"][number]["implementationRun"]>["status"]) => {
  if (status === "completed") {
    return {
      panel: "border-[var(--ec-success-ring)] bg-[var(--ec-success-soft)]",
      pill: "border-[var(--ec-success-ring)] bg-[var(--ec-success-soft)] text-[var(--ec-success)]",
    };
  }
  if (status === "failed") {
    return {
      panel: "border-[var(--ec-danger-ring)] bg-[var(--ec-danger-soft)]",
      pill: "border-[var(--ec-danger-ring)] bg-[var(--ec-danger-soft)] text-[var(--ec-danger)]",
    };
  }
  if (status === "cancelled") {
    return {
      panel: "border-[var(--ec-border)] bg-[var(--ec-muted-soft)]",
      pill: "border-[var(--ec-border)] bg-[var(--ec-muted-soft)] text-[var(--ec-muted)]",
    };
  }
  return {
    panel: "border-[var(--ec-info-ring)] bg-[var(--ec-info-soft)]",
    pill: "border-[var(--ec-info-ring)] bg-[var(--ec-info-soft)] text-[var(--ec-info)]",
  };
};

const implementationWorkspaceLabel = (run: ProjectSnapshot["labThreads"][number]["implementationRun"]): string => {
  if (!run) return "";
  if (run.workspaceVcs !== "folder") return run.branchName;
  return run.workspaceType === "copy" ? "Folder copy" : "Project folder";
};

const ProjectLabRunCard = ({ detail, expanded, canDelete, onToggle, onDelete, onOpenImplementationRun }: {
  detail: ProjectSnapshot["labThreads"][number];
  expanded: boolean;
  canDelete: boolean;
  onToggle: () => void;
  onDelete: () => void;
  onOpenImplementationRun: ProjectLabTabProps["onOpenImplementationRun"];
}) => {
  const client = useBuildWardenClient();
  const threadId = detail.thread.id;
  const load = useCallback(() => client.getProjectLabThreadDetail(threadId), [client, threadId]);
  const resource = useLazyResource(`${threadId}:${detail.thread.updatedAt}:${detail.eventCount ?? 0}`, load, expanded && !detail.events, threadId);
  const implementationRun = detail.implementationRun ?? (expanded ? resource.data?.implementationRun ?? null : null);
  const summary = expanded && resource.data ? resource.data.thread.summary : detail.thread.summary;
  const workspaceLabel = implementationWorkspaceLabel(implementationRun);
  const implementationStatus = implementationRun ? implementationStatusLabel(implementationRun.status) : null;
  const implementationTone = implementationRun ? implementationStatusToneClass(implementationRun.status) : null;
  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      onToggle();
    }
  };
  return (
    <div className="rounded-xl border border-[var(--ec-border)] bg-[var(--ec-panel)] p-3">
      <div className="flex cursor-pointer flex-wrap items-start justify-between gap-3" role="button" tabIndex={0} onClick={onToggle} onKeyDown={handleKeyDown}>
        <div className="min-w-0 flex-1 text-left">
          <div className="flex flex-wrap items-center gap-2">
            <span className="rounded-full border border-[var(--ec-accent-ring)] bg-[var(--ec-accent-soft)] px-2.5 py-1 text-[11px] text-[var(--ec-accent)]">{modeLabel(detail.thread.mode)}</span>
            <span className="rounded-full border border-[var(--ec-border)] bg-[var(--ec-panel)] px-2.5 py-1 text-[11px] text-[var(--ec-text)]">{detail.thread.status}</span>
            {detail.thread.baseBranch && <span className="rounded-full border border-[var(--ec-border)] bg-[var(--ec-panel)] px-2.5 py-1 font-mono text-[11px] text-[var(--ec-text)]">{detail.thread.baseBranch}</span>}
            <span className="ml-1 text-[var(--ec-muted)]">{expanded ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}</span>
          </div>
          <h4 className="mt-2 text-sm font-medium text-[var(--ec-text)]">{detail.thread.title}</h4>
          <p className="mt-1 text-xs text-[var(--ec-muted)]">{renderLabText(summary)}</p>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {implementationRun && (
            <Button type="button" size="sm" variant="ghost" className="h-8 w-8 px-0 text-[var(--ec-muted)] hover:text-[var(--ec-accent-strong)]" title="Open implementation run" aria-label="Open implementation run" onClick={(event) => { event.stopPropagation(); onOpenImplementationRun(implementationRun.id); }}>
              <ExternalLink className="h-3.5 w-3.5" />
            </Button>
          )}
          {canDelete ? <Button type="button" size="sm" variant="ghost" className="text-[var(--ec-muted)] hover:text-[var(--ec-danger-strong)]" onClick={(event) => { event.stopPropagation(); onDelete(); }}><Trash2 className="mr-2 h-3.5 w-3.5" />Delete</Button> : null}
        </div>
      </div>
      {expanded && (
        <div className="mt-3 space-y-2">
          {implementationStatus && (
            <div className={`rounded-lg border px-3 py-2 ${implementationTone?.panel ?? ""}`}>
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="min-w-0">
                  <span className={`rounded-full border px-2.5 py-1 text-[11px] ${implementationTone?.pill ?? ""}`}>{implementationStatus}</span>
                  {implementationRun && <span className="ml-2 font-mono text-xs text-[var(--ec-muted)]">{workspaceLabel}</span>}
                  {implementationRun?.errorMessage && <p className="mt-2 text-xs text-[var(--ec-danger)]">{renderLabText(implementationRun.errorMessage)}</p>}
                </div>
                {implementationRun && <Button type="button" size="sm" variant="secondary" onClick={() => onOpenImplementationRun(implementationRun.id)}><ExternalLink className="mr-2 h-3.5 w-3.5" />Open run</Button>}
              </div>
            </div>
          )}
          {resource.error ? <p role="alert" className="text-xs text-[var(--ec-danger)]">{resource.error} <Button size="sm" variant="ghost" onClick={resource.retry}>Retry</Button></p> : null}
          {!detail.events && !resource.data && !resource.error ? <p className="text-xs text-[var(--ec-muted)]">Loading conversation…</p> : null}
          {(detail.events ?? resource.data?.events ?? []).map((event) => (
            <div key={event.id} className={`rounded-lg border px-3 py-2 text-sm leading-relaxed ${eventToneClass(event.role)}`}>
              <div className="mb-1 flex items-center justify-between gap-3 text-[11px] text-[var(--ec-muted)]">
                <span className="flex min-w-0 items-center gap-1.5">
                  {event.role === "rfc" && <FileText className="h-3.5 w-3.5 text-[var(--ec-secondary)]" />}
                  {event.role === "review" && <ShieldCheck className="h-3.5 w-3.5 text-[var(--ec-success)]" />}
                  {event.role === "implementation" && <Rocket className="h-3.5 w-3.5 text-[var(--ec-info)]" />}
                  <span className="truncate">{event.label}</span>
                </span>
                <span className="shrink-0 font-normal normal-case tracking-normal text-[var(--ec-faint)]">{new Date(event.createdAt).toLocaleString(APP_LOCALE)}</span>
              </div>
              <div className="text-[var(--ec-text)]">{renderLabText(event.content)}</div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};

export const ProjectLabTab = ({
  project,
  modelOptions,
  settings,
  busy,
  branchOptions,
  selectedBaseBranch,
  onBaseBranchChange,
  onSettingsChange,
  onRunProjectLab,
  onDeleteThread,
  onOpenImplementationRun,
}: ProjectLabTabProps) => {
  const canManageLab = useBuildWardenClient().capabilities.projectLabMutations;
  const [selectedMode, setSelectedMode] = useState<ProjectLabMode>("new-feature");
  const [expandedThreadIds, setExpandedThreadIds] = useState<Record<string, boolean>>({});
  const isFolderProject = project.project.kind === "folder";

  const sortedThreads = useMemo(
    () => [...project.labThreads].sort((left, right) => right.thread.createdAt.localeCompare(left.thread.createdAt)),
    [project.labThreads],
  );
  const selectedModeOption = PROJECT_LAB_MODE_OPTIONS.find((option) => option.mode === selectedMode) ?? PROJECT_LAB_MODE_OPTIONS[0];
  const normalizedBranchOptions = branchOptions.filter(Boolean);
  const fallbackModelId = modelOptions[0]?.id ?? "";
  const implementationModelId = settings.implementationModelId && modelOptions.some((option) => option.id === settings.implementationModelId)
    ? settings.implementationModelId
    : fallbackModelId;
  const reviewModelId = settings.reviewModelId && modelOptions.some((option) => option.id === settings.reviewModelId)
    ? settings.reviewModelId
    : fallbackModelId;
  const canRun = settings.enabled && (isFolderProject || Boolean(selectedBaseBranch)) && Boolean(implementationModelId) && Boolean(reviewModelId);

  return (
    <div className="space-y-4 pb-2">
      {canManageLab ? <Card className="overflow-hidden p-0">
        <div className="border-b border-[var(--ec-border)] px-4 py-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex min-w-0 items-center gap-3">
              <Sparkles className="h-4 w-4 text-[var(--ec-accent)]" />
              <div className="min-w-0">
                <h3 className="text-sm font-medium text-[var(--ec-text)]">Project Lab</h3>
                <p className="mt-0.5 text-xs text-[var(--ec-muted)]">
                  Let AI find one useful change, implement it, then have a second agent review the result.
                </p>
              </div>
            </div>
            <label className="flex h-8 items-center gap-2 rounded-lg border border-[var(--ec-border)] bg-[var(--ec-panel)] px-2.5 text-xs text-[var(--ec-text)]">
              <input
                type="checkbox"
                className="h-4 w-4 accent-[var(--ec-accent)]"
                checked={settings.enabled}
                onChange={(event) => void onSettingsChange({ ...settings, enabled: event.target.checked })}
              />
              Enabled
            </label>
          </div>
        </div>

        <div className="grid gap-0 xl:grid-cols-[minmax(0,1fr)_360px]">
          <div className="px-4 py-4">
            <div className="grid gap-3 lg:grid-cols-2">
              <label className="space-y-1.5">
                <span className="text-xs text-[var(--ec-muted)]">Mode</span>
                <Select
                  value={selectedMode}
                  onValueChange={(value) => setSelectedMode(value as ProjectLabMode)}
                  options={PROJECT_LAB_MODE_OPTIONS.map((option) => ({
                    value: option.mode,
                    label: option.label,
                    description: option.description,
                  }))}
                />
              </label>
              {!isFolderProject ? (
                <label className="space-y-1.5">
                  <span className="text-xs text-[var(--ec-muted)]">Base branch</span>
                  <Select
                    value={selectedBaseBranch}
                    onValueChange={onBaseBranchChange}
                    options={branchSelectOptions(normalizedBranchOptions, selectedBaseBranch)}
                    searchable
                    searchPlaceholder="Filter branches"
                    maxMenuHeightPx={280}
                  />
                </label>
              ) : null}
              <label className="space-y-1.5">
                <span className="text-xs text-[var(--ec-muted)]">Implementation model</span>
                <Select
                  value={implementationModelId}
                  onValueChange={(value) => void onSettingsChange({ ...settings, implementationModelId: value || null })}
                  options={[
                    { value: "", label: "No model selected" },
                    ...modelOptions.map((option) => ({ value: option.id, label: option.label })),
                  ]}
                />
              </label>
              <label className="space-y-1.5">
                <span className="text-xs text-[var(--ec-muted)]">Review model</span>
                <Select
                  value={reviewModelId}
                  onValueChange={(value) => void onSettingsChange({ ...settings, reviewModelId: value || null })}
                  options={[
                    { value: "", label: "No model selected" },
                    ...modelOptions.map((option) => ({ value: option.id, label: option.label })),
                  ]}
                />
              </label>
            </div>

            <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
              <p className="min-w-0 flex-1 text-xs text-[var(--ec-muted)]">{selectedModeOption.description}</p>
              <Button
                type="button"
                className="h-10"
                disabled={busy || !canRun}
                onClick={() =>
                  void onRunProjectLab({
                    mode: selectedMode,
                    baseBranch: isFolderProject ? "" : selectedBaseBranch,
                    implementationModelId,
                    reviewModelId,
                  })
                }
              >
                {busy ? <Spinner className="mr-2 h-4 w-4" /> : <Rocket className="mr-2 h-4 w-4" />}
                Start Project Lab
              </Button>
            </div>
          </div>

          <div className="border-t border-[var(--ec-border)] bg-[var(--ec-panel)] px-4 py-4 xl:border-l xl:border-t-0">
            <div className="flex items-center gap-2 text-sm font-medium text-[var(--ec-text)]">
              <ShieldCheck className="h-4 w-4 text-[var(--ec-success)]" />
              Limits
            </div>
            <p className="mt-1 text-xs text-[var(--ec-muted)]">Keep proactive lab work bounded per project.</p>
            <div className="mt-3 grid gap-2 sm:grid-cols-2 xl:grid-cols-1">
              <label className="rounded-lg border border-[var(--ec-border)] bg-[var(--ec-panel)] px-3 py-2">
                <span className="text-[10px] text-[var(--ec-muted)]">Daily cap</span>
                <Input
                  className="mt-1 h-8"
                  type="number"
                  min={1}
                  max={20}
                  value={String(settings.maxThreadsPerDay)}
                  onChange={(event) =>
                    void onSettingsChange({ ...settings, maxThreadsPerDay: Math.min(20, Math.max(1, Number(event.target.value) || 1)) })
                  }
                />
              </label>
              <label className="rounded-lg border border-[var(--ec-border)] bg-[var(--ec-panel)] px-3 py-2">
                <span className="text-[10px] text-[var(--ec-muted)]">Concurrent</span>
                <Input
                  className="mt-1 h-8"
                  type="number"
                  min={1}
                  max={6}
                  value={String(settings.maxConcurrentThreads)}
                  onChange={(event) =>
                    void onSettingsChange({ ...settings, maxConcurrentThreads: Math.min(6, Math.max(1, Number(event.target.value) || 1)) })
                  }
                />
              </label>
            </div>
          </div>
        </div>
      </Card> : null}

      <Card className="p-4">
        <div className="flex items-center gap-2">
          <Bot className="h-4 w-4 text-[var(--ec-accent)]" />
          <h3 className="text-sm font-medium text-[var(--ec-text)]">Lab Runs</h3>
        </div>
        <p className="mt-1 text-xs text-[var(--ec-muted)]">
          Each run starts one implementation or RFC agent and records the follow-up review here.
        </p>

        <div className="mt-4 space-y-3">
          {sortedThreads.length === 0 ? (
            <div className="rounded-xl border border-dashed border-[var(--ec-border)] bg-[var(--ec-panel)] px-4 py-10 text-center text-sm text-[var(--ec-muted)]">
              {canManageLab ? "No Project Lab runs yet. Enable the lab, choose implementation and review models, then start one." : "No Project Lab runs are available on the host."}
            </div>
          ) : sortedThreads.map((detail) => (
            <ProjectLabRunCard
              key={detail.thread.id}
              detail={detail}
              expanded={expandedThreadIds[detail.thread.id] ?? false}
              canDelete={canManageLab}
              onToggle={() => setExpandedThreadIds((current) => ({ ...current, [detail.thread.id]: !(current[detail.thread.id] ?? false) }))}
              onDelete={() => void onDeleteThread(detail.thread.id)}
              onOpenImplementationRun={onOpenImplementationRun}
            />
          ))}
        </div>
      </Card>
    </div>
  );
};
