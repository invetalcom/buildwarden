import type { RunForgeRequestSummary } from "@buildwarden/shared";
import { GitPullRequest } from "lucide-react";
import { cn } from "../../lib/cn";
import { formatDate } from "../../lib/locale-format";
import { runForgeReadinessColor, runForgeReadinessLabel } from "./run-forge-ui";

export const RunForgeRequestBadge = ({
  summary,
  onOpen,
  className,
}: {
  summary: RunForgeRequestSummary;
  onOpen: () => void;
  className?: string;
}) => (
  <button
    type="button"
    onClick={onOpen}
    className={cn("flex h-8 max-w-[19rem] items-center gap-1.5 px-2.5 text-[12px] font-medium text-[var(--ec-text)] outline-none transition hover:bg-[var(--ec-hover)] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--ec-ring)]", className)}
    title={`${summary.title} · refreshed ${summary.lastSyncedAt ? formatDate(summary.lastSyncedAt, { dateStyle: "medium", timeStyle: "short" }) : "Unknown"}`}
  >
    <GitPullRequest
      className={cn("h-3.5 w-3.5 shrink-0", runForgeReadinessColor[summary.readiness])}
      aria-label={`${summary.provider === "github" ? "Pull request" : "Merge request"} #${String(summary.number)}: ${runForgeReadinessLabel[summary.readiness]}`}
    />
    <span className="shrink-0">{summary.provider === "github" ? "PR" : "MR"} #{summary.number}</span>
    <span className="text-[var(--ec-faint)]">·</span>
    <span className="truncate text-[var(--ec-muted)]">
      {summary.checks.total > 0 ? `${String(summary.checks.completed)}/${String(summary.checks.total)} complete` : runForgeReadinessLabel[summary.readiness]}
    </span>
  </button>
);
