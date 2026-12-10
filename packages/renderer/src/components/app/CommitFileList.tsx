import { useEffect, useState } from "react";
import type { RunWorktreeDiffFileStat, RunWorktreeDiffSummary, RunWorktreeDiffSummaryResult, RunWorkspaceType } from "@buildwarden/shared";
import { Spinner } from "../ui/motion";

type LoadState = { runId: string; summary: RunWorktreeDiffSummary | null; error: string | null };

const loadError = (caught: unknown) => caught instanceof Error ? caught.message : "Could not list the changed files.";

const FileStats = ({ file }: { file: RunWorktreeDiffFileStat }) =>
  file.additions === null || file.deletions === null
    ? <span className="shrink-0 text-[10px] text-[var(--ec-muted)]" title="A binary file, or one too large to count">no line count</span>
    : <span className="shrink-0 font-mono text-[10px] tabular-nums">
        <span className="text-[var(--ec-success)]">+{file.additions}</span> <span className="text-[var(--ec-danger)]">-{file.deletions}</span>
      </span>;

/** What a commit of this run will contain. A commit takes every uncommitted change in the run's folder. */
export const CommitFileList = ({ runId, workspaceType, client }: {
  runId: string;
  workspaceType: RunWorkspaceType;
  client: { getRunWorktreeDiffSummary: (runId: string) => Promise<RunWorktreeDiffSummaryResult> };
}) => {
  const [state, setState] = useState<LoadState | null>(null);

  useEffect(() => {
    let cancelled = false;
    void client.getRunWorktreeDiffSummary(runId).then(
      (result) => {
        if (cancelled) return;
        setState(result.worktreeUnavailable
          ? { runId, summary: null, error: result.diffUnavailableReason ?? "Could not list the changed files." }
          : { runId, summary: result.summary, error: null });
      },
      (caught: unknown) => { if (!cancelled) setState({ runId, summary: null, error: loadError(caught) }); },
    );
    return () => { cancelled = true; };
  }, [client, runId]);

  const loaded = state?.runId === runId ? state : null;
  if (loaded?.error) return <p role="alert" className="text-xs text-[var(--ec-danger)]">{loaded.error}</p>;
  const summary = loaded?.summary;
  if (!summary) {
    return <p role="status" className="flex items-center gap-2 text-xs text-[var(--ec-muted)]"><Spinner className="h-3.5 w-3.5" aria-hidden />Checking changed files…</p>;
  }
  if (summary.totalFiles === 0) return <p className="text-xs text-[var(--ec-muted)]">There are no uncommitted changes.</p>;

  return (
    <section aria-label="Files in this commit" className="app-inset overflow-hidden">
      <div className="px-3 py-2 text-xs">
        <p className="flex items-center justify-between gap-3 font-medium text-[var(--ec-text)]">
          <span>{summary.totalFiles === 1 ? "1 file" : `${String(summary.totalFiles)} files`} in this commit</span>
          <span className="font-mono text-[11px] tabular-nums">
            <span className="text-[var(--ec-success)]">+{summary.totalAdditions}</span> <span className="text-[var(--ec-danger)]">-{summary.totalDeletions}</span>
          </span>
        </p>
        {workspaceType === "local" ? (
          <p className="mt-0.5 text-[11px] leading-4 text-[var(--ec-warning)]">This run works in your project folder, so your own uncommitted changes are included too.</p>
        ) : null}
      </div>
      <ul className="app-scrollbar max-h-40 overflow-y-auto border-t border-[var(--ec-border)] px-3 py-1">
        {summary.files.map((file) => (
          <li key={file.path} className="flex items-center justify-between gap-4 py-0.5" title={file.path}>
            <span className="min-w-0 truncate font-mono text-[11px] text-[var(--ec-text)]">{file.path}</span>
            <FileStats file={file} />
          </li>
        ))}
      </ul>
    </section>
  );
};
