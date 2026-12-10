import { APP_LOCALE } from "@buildwarden/shared";
import { toolLabel } from "../../lib/tool-labels";
import { useEffect, useState, type ReactNode } from "react";
import { Bot, ChevronDown } from "lucide-react";
import { Spinner } from "../ui/motion";
import type { RunSubagentInfo } from "@buildwarden/shared";
import { ActivityMarkdownOrGitDiff } from "./activity-message-body";
import { AgentLogRow, AgentPanel } from "./agent-worklog";
import { Badge } from "../ui/badge";
import type { ActivityEntry, SubagentActivityEntry } from "./run-activity-model";

const ExpandChevron = ({ expanded }: Readonly<{ expanded: boolean }>) =>
  expanded ? <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--ec-muted)]" /> : null;
const formatSubagentDurationLabel = (info: RunSubagentInfo): string | null => {
  const durationMs =
    info.usage?.durationMs ??
    (info.startedAtMs !== undefined && info.endedAtMs !== undefined && info.endedAtMs > info.startedAtMs
      ? info.endedAtMs - info.startedAtMs
      : undefined);
  if (durationMs === undefined || durationMs <= 0) {
    return null;
  }
  if (durationMs < 1_000) {
    return "<1s";
  }
  const totalSeconds = Math.round(durationMs / 1_000);
  if (totalSeconds < 60) {
    return `${String(totalSeconds)}s`;
  }
  return `${String(Math.floor(totalSeconds / 60))}m ${String(totalSeconds % 60)}s`;
};

const subagentStatusBadge = (status: RunSubagentInfo["status"]): { label: string; className: string } => {
  if (status === "completed") return { label: "done", className: "bg-[var(--ec-success-soft)] text-[var(--ec-success)] ring-[var(--ec-success-ring)]" };
  if (status === "failed") return { label: "failed", className: "bg-[var(--ec-danger-soft)] text-[var(--ec-danger)] ring-[var(--ec-danger-ring)]" };
  if (status === "cancelled") return { label: "cancelled", className: "bg-[var(--ec-warning-soft)] text-[var(--ec-warning)] ring-[var(--ec-warning-ring)]" };
  if (status === "running") return { label: "running", className: "bg-[var(--ec-accent-soft)] text-[var(--ec-accent)] ring-[var(--ec-accent-ring)]" };
  return { label: "pending", className: "bg-[var(--ec-muted-soft)] text-[var(--ec-text)] ring-[var(--ec-border)]" };
};

const buildSubagentStats = (info: RunSubagentInfo, durationLabel: string | null) => {
  const stats: string[] = [];
  if (durationLabel) stats.push(durationLabel);
  if (info.usage?.totalTokens) stats.push(`${info.usage.totalTokens.toLocaleString(APP_LOCALE)} tok`);
  if (info.usage?.toolUses) stats.push(`${String(info.usage.toolUses)} ${info.usage.toolUses === 1 ? "tool" : "tools"}`);
  if (info.model) stats.push(info.model);
  if (info.isBackground) stats.push("background");
  return stats;
};

const SubagentExpandedContent = ({
  entry,
  heading,
  compactContent,
  onOpenWorkspaceFile,
  renderEntry,
}: Readonly<{
  entry: SubagentActivityEntry;
  heading: string;
  compactContent: boolean;
  onOpenWorkspaceFile?: (path: string) => void;
  renderEntry: (nested: ActivityEntry, index: number) => ReactNode;
}>) => (
  <div className="mt-1.5 space-y-1.5 border-l border-[var(--ec-border)] pl-2">
    {entry.info.prompt?.trim() && entry.info.prompt.trim() !== heading ? (
      <p className="whitespace-pre-wrap text-[10px] leading-snug text-[var(--ec-muted)]">{entry.info.prompt.trim()}</p>
    ) : null}
    {entry.entries.length > 0 ? (
      <div className="agent-worklog agent-worklog--nested">
        {entry.entries.map((nested, index) => renderEntry(nested, index))}
      </div>
    ) : null}
    {entry.info.summary?.trim() ? (
      <div className="agent-panel agent-panel--answer px-2 py-1.5">
        <ActivityMarkdownOrGitDiff
          content={entry.info.summary.trim()}
          compact={compactContent}
          className="agent-response-text"
          onOpenWorkspaceFile={onOpenWorkspaceFile}
        />
      </div>
    ) : null}
  </div>
);

export const ActivitySubagentCard = ({
  entry,
  compactContent,
  focusNonce = 0,
  onOpenWorkspaceFile,
  renderEntry,
  rowTime,
}: {
  entry: SubagentActivityEntry;
  compactContent: boolean;
  focusNonce?: number;
  onOpenWorkspaceFile?: (path: string) => void;
  renderEntry: (nested: ActivityEntry, index: number) => ReactNode;
  rowTime: (time: string | null | undefined) => string | null | undefined;
}) => {
  const [expanded, setExpanded] = useState(false);
  useEffect(() => {
    if (focusNonce > 0) {
      setExpanded(true);
    }
  }, [focusNonce]);
  const { info } = entry;
  const isRunning = info.status === "running";
  const badge = subagentStatusBadge(info.status);
  const durationLabel = formatSubagentDurationLabel(info);
  const heading = info.description?.trim() || info.prompt?.trim().split("\n")[0] || "Delegated task";
  const lastToolActivity = info.lastToolName ? `Using ${toolLabel(info.lastToolName)}` : null;
  const liveActivity = isRunning ? info.activity ?? lastToolActivity : null;
  const hasExpandableContent = entry.entries.length > 0 || Boolean(info.summary?.trim()) || Boolean(info.prompt?.trim());
  const stats = buildSubagentStats(info, durationLabel);

  return (
    <div data-subagent-id={info.id}>
      <AgentLogRow tone="tools" label="Subagent" time={rowTime(new Date(entry.step.createdAt).toLocaleTimeString(APP_LOCALE))}>
        <AgentPanel tone="tools" className="px-2.5 py-1.5">
        <button
          type="button"
          className="flex w-full min-w-0 items-center gap-1.5 text-left"
          onClick={() => setExpanded((current) => !current)}
          disabled={!hasExpandableContent}
          aria-expanded={expanded}
        >
          {isRunning ? (
            <Spinner className="h-3.5 w-3.5 shrink-0 text-[var(--ec-accent)]" />
          ) : (
            <Bot className="h-3.5 w-3.5 shrink-0 text-[color:var(--ec-muted)]" />
          )}
          <span className="shrink-0 text-[11px] font-medium text-[var(--ec-text)]">{info.name ?? "agent"}</span>
          <Badge tone="queued" className={`shrink-0 px-1.5 py-0 text-[10px] ${badge.className}`}>
            {badge.label}
          </Badge>
          <span className="min-w-0 flex-1 truncate text-[11px] text-[var(--ec-muted)]" title={heading}>
            {heading}
          </span>
          {stats.length > 0 ? (
            <span className="agent-density-meta shrink-0 text-[10px] text-[var(--ec-muted)] tabular-nums">{stats.join(" · ")}</span>
          ) : null}
          {hasExpandableContent ? <ExpandChevron expanded={expanded} /> : null}
        </button>
        {liveActivity ? (
          <p className="mt-1 truncate pl-5 text-[10px] text-[var(--ec-accent)]" title={liveActivity}>
            {liveActivity}
          </p>
        ) : null}
        {expanded ? (
          <SubagentExpandedContent
            entry={entry}
            heading={heading}
            compactContent={compactContent}
            onOpenWorkspaceFile={onOpenWorkspaceFile}
            renderEntry={renderEntry}
          />
        ) : null}
        </AgentPanel>
      </AgentLogRow>
    </div>
  );
};

