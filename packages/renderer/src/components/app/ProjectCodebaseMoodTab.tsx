import { notifyError } from "../../lib/app-dialogs";
import type { ProjectInsightKind, ProjectSnapshot, ProviderType, UnifiedProviderFamily } from "@buildwarden/shared";
import { Bot } from "lucide-react";
import { Spinner } from "../ui/motion";
import { useEffect, useState } from "react";
import { useBuildWardenClient } from "../../lib/buildwarden-client";
import { Button } from "../ui/button";
import { Card } from "../ui/card";
import { Select } from "../ui/select";
import {
  formatGeneratedAt,
  getProjectInsight,
  parseProjectInsightData,
  type CodebaseMoodInsightData,
} from "./project-insight-utils";

interface ProjectCodebaseMoodTabProps {
  project: ProjectSnapshot;
  modelOptions: Array<{ id: string; label: string; modelId: string; providerType: ProviderType; providerFamily: UnifiedProviderFamily | null }>;
  defaultModelId: string;
  onGenerateInsight: (kind: ProjectInsightKind, modelId?: string) => Promise<void>;
}

export const ProjectCodebaseMoodTab = ({ project, modelOptions, defaultModelId, onGenerateInsight }: ProjectCodebaseMoodTabProps) => {
  const canGenerateInsights = useBuildWardenClient().capabilities.insightMutations;
  const firstModelId = modelOptions[0]?.id ?? "";
  const [modelId, setModelId] = useState(defaultModelId || firstModelId);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const fallback = defaultModelId || firstModelId;
    setModelId((current) => (modelOptions.some((option) => option.id === current) ? current : fallback));
  }, [defaultModelId, firstModelId, modelOptions]);

  const record = getProjectInsight(project, "codebase-mood");
  const mood = parseProjectInsightData<CodebaseMoodInsightData>(record);

  const handleRefresh = async () => {
    if (!modelId) {
      notifyError("Add a model in Settings first.");
      return;
    }
    setBusy(true);
    try {
      await onGenerateInsight("codebase-mood", modelId);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card className="p-4">
      <div className="mb-3 flex flex-wrap items-start justify-between gap-3">
        <div className="flex items-center gap-2">
          <Bot className="h-4 w-4 text-[var(--ec-accent)]" />
          <div className="min-w-0">
            <h3 className="text-sm font-medium text-[var(--ec-text)]">Codebase mood</h3>
            <p className="text-xs text-[var(--ec-muted)]">{record?.summary ?? "Get a structured read on brittleness, inconsistency, and abstraction debt."}</p>
          </div>
        </div>
        {canGenerateInsights ? <div className="flex flex-wrap items-center gap-2">
          <Select
            value={modelId}
            onValueChange={setModelId}
            options={modelOptions.map((option) => ({ value: option.id, label: option.label }))}
            className="min-w-[14rem]"
            triggerClassName="h-8 text-xs"
          />
          <Button type="button" size="sm" variant="secondary" onClick={() => void handleRefresh()} disabled={busy}>
            {busy ? <Spinner className="h-3.5 w-3.5" /> : "Refresh"}
          </Button>
        </div> : null}
      </div>
      <p className="mb-3 text-xs text-[var(--ec-muted)]">Updated {formatGeneratedAt(record?.generatedAt)}</p>

      {mood ? (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center gap-2 text-sm text-[var(--ec-text)]">
            <span className="rounded-full border border-[var(--ec-accent-ring)] bg-[var(--ec-accent-soft)] px-2.5 py-1 text-[var(--ec-accent)]">Score {mood.overallScore}</span>
            <span>{mood.posture}</span>
          </div>
          <div className="grid gap-2 lg:grid-cols-3">
            {mood.sections.map((section) => (
              <div key={section.label} className="rounded-xl border border-[var(--ec-border)] bg-[var(--ec-panel)] p-3">
                <p className="text-sm font-medium text-[var(--ec-text)]">{section.label}</p>
                <p className="mt-1 text-xs text-[var(--ec-accent)]">Score {section.score}</p>
                <p className="mt-2 text-sm leading-relaxed text-[var(--ec-text)]">{section.summary}</p>
              </div>
            ))}
          </div>
          <div className="space-y-2">
            {mood.findings.map((finding) => (
              <div key={`${finding.title}-${finding.filePath ?? ""}`} className="rounded-xl border border-[var(--ec-border)] bg-[var(--ec-panel)] p-3">
                <p className="text-sm font-medium text-[var(--ec-text)]">{finding.title}</p>
                {finding.filePath ? <p className="mt-1 text-xs text-[var(--ec-muted)]">{finding.filePath}</p> : null}
                <p className="mt-2 text-sm leading-relaxed text-[var(--ec-text)]">{finding.detail}</p>
              </div>
            ))}
          </div>
        </div>
      ) : (
        <div className="rounded-xl border border-dashed border-[var(--ec-border)] bg-[var(--ec-panel)] px-4 py-10 text-center text-sm text-[var(--ec-muted)]">
          {canGenerateInsights ? "Generate a codebase mood report to see structural weak spots and likely maintenance pressure." : "No saved codebase mood report is available on the host."}
        </div>
      )}
    </Card>
  );
};
