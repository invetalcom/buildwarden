import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from "react";
import { Check, Copy, FileText, RefreshCw } from "lucide-react";
import { Spinner } from "../ui/motion";
import type { RunWorktreeDiffSummary, RunWorkspaceFileReference, RunWorkspaceFileResult } from "@buildwarden/shared";
import { useBuildWardenClient } from "../../lib/buildwarden-client";
import { Button } from "../ui/button";
import { SegmentedControl } from "../ui/segmented-control";
import { RunDiffLoadError } from "./RunDiffLoadError";
import { diffTextHasFilePath, summarizeDiffStats } from "./git-diff-detect";
import { writeClipboardText } from "../../lib/clipboard";

const CodeMirrorFileViewer = lazy(async () => {
  const module = await import("./CodeMirrorFileViewer");
  return { default: module.CodeMirrorFileViewer };
});

const GitDiffPreview = lazy(async () => {
  const module = await import("./git-diff-preview");
  return { default: module.GitDiffPreview };
});

const PanelModuleFallback = ({ label }: { label: string }) => (
  <div className="flex min-h-0 flex-1 items-center justify-center gap-2 text-xs text-[var(--ec-muted)]" role="status">
    <Spinner className="h-4 w-4 text-[var(--ec-accent)]" aria-hidden />
    {label}
  </div>
);

export type FilePanelView = "file" | "diff";

const FILE_PANEL_VIEWS: ReadonlyArray<{ value: FilePanelView; label: string }> = [
  { value: "diff", label: "Diff" },
  { value: "file", label: "File" },
];

const normalizeFilePath = (value: string) => value.replace(/\\/g, "/").replace(/^a\//, "").replace(/^b\//, "").replace(/^\.\//, "");

// Exported for focused renderer behavior tests.
// eslint-disable-next-line react-refresh/only-export-components
export const filePathMatches = (left: string, right: string) => {
  const a = normalizeFilePath(left);
  const b = normalizeFilePath(right);
  return a === b || a.endsWith(`/${b}`) || b.endsWith(`/${a}`);
};

// Exported for focused renderer behavior tests.
// eslint-disable-next-line react-refresh/only-export-components
export const loadedDiffHasFile = (diffText: string, targetPath: string): boolean => {
  try {
    return diffTextHasFilePath(diffText, targetPath);
  } catch {
    return false;
  }
};

const formatBytes = (value: number | null) => {
  if (value == null) {
    return "";
  }
  if (value < 1024) {
    return `${String(value)} B`;
  }
  if (value < 1024 * 1024) {
    return `${(value / 1024).toFixed(1)} KB`;
  }
  return `${(value / (1024 * 1024)).toFixed(1)} MB`;
};

const referenceToInputPath = (target: RunWorkspaceFileReference) => {
  if (!target.line) {
    return target.path;
  }
  const columnSuffix = target.column ? `:${String(target.column)}` : "";
  return `${target.path}:${String(target.line)}${columnSuffix}`;
};

const truncatedPreviewBytes = (sizeBytes: number | null) =>
  sizeBytes == null ? null : Math.min(sizeBytes, 1_000_000);

const unavailableMessage = (result: RunWorkspaceFileResult | null, loading: boolean, error: string | null) => {
  if (loading) {
    return null;
  }
  if (error) {
    return error;
  }
  if (!result?.unavailableReason) {
    return null;
  }
  switch (result.unavailableReason) {
    case "outside-workspace":
      return "That path is outside this run workspace.";
    case "workspace-unavailable":
      return "This run workspace is no longer available.";
    case "not-found":
      return "File does not exist in this run workspace.";
    case "directory":
      return "This path points to a directory.";
    case "binary":
      return result.error ?? "Binary files are not shown in the inline viewer.";
    case "read-error":
      return result.error ?? "Could not read this file.";
    case "empty-path":
      return "No file path was provided.";
    default:
      return "Could not open this file.";
  }
};

const FilePreviewContent = ({
  loading,
  message,
  result,
}: {
  loading: boolean;
  message: string | null;
  result: RunWorkspaceFileResult | null;
}) => {
  if (loading) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center gap-2 text-xs text-[var(--ec-muted)]" role="status">
        <Spinner className="h-4 w-4 text-[var(--ec-accent)]" aria-hidden />
        Opening file...
      </div>
    );
  }
  if (message) {
    return <div className="flex min-h-0 flex-1 items-center justify-center px-4 text-center text-xs text-[var(--ec-muted)]">{message}</div>;
  }
  if (result?.content == null) {
    return null;
  }
  return (
    <>
      {result.truncated ? (
        <div className="shrink-0 border-b border-[var(--ec-warning-ring)] bg-[var(--ec-warning-soft)] px-3 py-1.5 text-[11px] text-[var(--ec-warning)]">
          Preview truncated at {formatBytes(truncatedPreviewBytes(result.sizeBytes))} of {formatBytes(result.sizeBytes)}.
        </div>
      ) : null}
      <Suspense fallback={<PanelModuleFallback label="Loading file viewer..." />}>
        <CodeMirrorFileViewer
          className="min-h-0 flex-1 overflow-hidden"
          content={result.content}
          filePath={result.path}
          line={result.line}
          column={result.column}
        />
      </Suspense>
    </>
  );
};

const FilePanelBody = ({
  view,
  loading,
  message,
  result,
  diffPending,
  diffText,
  displayPath,
}: {
  view: FilePanelView;
  loading: boolean;
  message: string | null;
  result: RunWorkspaceFileResult | null;
  diffPending: boolean;
  diffText: string;
  displayPath: string;
}) => {
  if (view === "file") {
    return (
      <div className="flex h-full min-h-0 flex-col overflow-hidden rounded-lg border border-[var(--ec-border)] bg-[var(--ec-panel)]">
        <FilePreviewContent loading={loading} message={message} result={result} />
      </div>
    );
  }
  if (diffPending) {
    return (
      <div className="flex h-full items-center justify-center gap-2 rounded-lg border border-[var(--ec-border)] bg-[var(--ec-panel)] text-xs text-[var(--ec-muted)]">
        <Spinner className="h-4 w-4 text-[var(--ec-accent)]" aria-hidden />
        Computing file diff...
      </div>
    );
  }
  return (
    <Suspense fallback={<PanelModuleFallback label="Loading diff viewer..." />}>
      <GitDiffPreview
        diffText={diffText}
        activeFilePath={displayPath}
        emptyMessage="No diff is available for this file."
        activityEmphasis
        defaultCollapsedFileSections={false}
        alwaysExpandedFileSections
        fillContainer
      />
    </Suspense>
  );
};

export interface RunFilePanelProps {
  runId: string;
  target: RunWorkspaceFileReference;
  /** What opens first; a new `target` opens it again. */
  initialView?: FilePanelView;
  diffText: string;
  diffPending: boolean;
  diffLoaded: boolean;
  diffLoadError?: string | null;
  diffSummary?: RunWorktreeDiffSummary;
  onRequestDiff: (runId: string) => void;
}

export const RunFilePanel = ({
  runId,
  target,
  initialView = "file",
  diffText,
  diffPending,
  diffLoaded,
  diffLoadError,
  diffSummary,
  onRequestDiff,
}: RunFilePanelProps) => {
  const buildwarden = useBuildWardenClient();
  const [selectedView, setSelectedView] = useState<FilePanelView>(initialView);
  // A new target, run or initial view opens the initial view again. This happens while rendering, not
  // in an effect: a mount effect could run after a quick click and undo the view the user picked.
  const [viewOpenedFor, setViewOpenedFor] = useState({ initialView, runId, target });
  if (viewOpenedFor.initialView !== initialView || viewOpenedFor.runId !== runId || viewOpenedFor.target !== target) {
    setViewOpenedFor({ initialView, runId, target });
    setSelectedView(initialView);
  }
  const [reloadKey, setReloadKey] = useState(0);
  const [result, setResult] = useState<RunWorkspaceFileResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const inputPath = useMemo(() => referenceToInputPath(target), [target]);
  const displayPath = result?.path || target.path;
  const hasFileDiff = useMemo(() => {
    if (diffSummary) {
      return diffSummary.files.some(
        (file) => filePathMatches(file.path, displayPath) || Boolean(file.previousPath && filePathMatches(file.previousPath, displayPath)),
      );
    }
    return diffLoaded && loadedDiffHasFile(diffText, displayPath);
  }, [diffLoaded, diffSummary, diffText, displayPath]);
  // A deleted file has nothing but its diff to show. Only its exact path counts: a reference to a file
  // that does not exist may merely end like a changed one.
  const deleted = result?.unavailableReason === "not-found" && (diffSummary ?? summarizeDiffStats(diffLoaded ? diffText : "")).files
    .some((file) => file.path.replace(/\\/g, "/") === displayPath.replace(/\\/g, "/"));
  const view: FilePanelView = hasFileDiff && (deleted || selectedView === "diff") ? "diff" : "file";
  const message = unavailableMessage(result, loading, error);

  useEffect(() => {
    setResult(null);
    setError(null);
    setCopied(false);
  }, [runId, inputPath]);

  useEffect(() => {
    if (view === "diff" && !diffLoaded && !diffPending) onRequestDiff(runId);
  }, [diffLoaded, diffPending, onRequestDiff, runId, view]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    void buildwarden
      .getRunWorkspaceFile({ runId, path: inputPath })
      .then((next) => {
        if (cancelled) {
          return;
        }
        setResult(next);
      })
      .catch((caught: unknown) => {
        if (cancelled) {
          return;
        }
        setError(caught instanceof Error ? caught.message : "Could not open this file.");
        setResult(null);
      })
      .finally(() => {
        if (!cancelled) {
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [buildwarden, inputPath, reloadKey, runId]);

  const copyPath = useCallback(() => {
    setCopied(false);
    void writeClipboardText(displayPath).then((copied) => {
      if (!copied) return;
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1200);
    });
  }, [displayPath]);

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden">
      <div className="flex min-h-0 shrink-0 items-center gap-2 px-3 py-2">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <FileText className="h-3.5 w-3.5 shrink-0 text-[var(--ec-accent)]" aria-hidden />
          <div className="min-w-0">
            <p className="truncate font-mono text-[11px] font-medium text-[var(--ec-text)]" title={displayPath}>
              {displayPath}
            </p>
            <p className="truncate text-[10px] text-[var(--ec-muted)]">
              {deleted ? "Deleted" : result?.sizeBytes != null ? formatBytes(result.sizeBytes) : "Run workspace file"}
              {view === "file" && result?.line ? ` - line ${String(result.line)}` : ""}
            </p>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {hasFileDiff && !deleted ? <SegmentedControl label="File view" options={FILE_PANEL_VIEWS} value={view} onChange={setSelectedView} className="mr-1" /> : null}
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-7 w-7 p-0 text-[var(--ec-muted)] hover:text-[var(--ec-text)]"
            onClick={copyPath}
            title={copied ? "Copied" : "Copy path"}
            aria-label="Copy path"
          >
            {copied ? <Check className="h-3.5 w-3.5 text-[var(--ec-success)]" /> : <Copy className="h-3.5 w-3.5" />}
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-7 w-7 p-0 text-[var(--ec-muted)] hover:text-[var(--ec-text)]"
            onClick={() => setReloadKey((current) => current + 1)}
            disabled={loading}
            title="Reload file"
            aria-label="Reload file"
          >
            <Spinner icon={RefreshCw} spinning={Boolean(loading)} className="h-3.5 w-3.5" />
          </Button>
        </div>
      </div>

      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {view === "diff" ? <RunDiffLoadError error={diffLoadError} hasPatch={Boolean(diffText.trim())} pending={diffPending}
          onRetry={() => onRequestDiff(runId)} /> : null}
        <div className="min-h-0 flex-1 overflow-hidden px-2 pb-2">
          <FilePanelBody
            view={view}
            loading={loading}
            message={message}
            result={result}
            diffPending={diffPending || !diffLoaded}
            diffText={diffText}
            displayPath={displayPath}
          />
        </div>
      </div>
    </div>
  );
};
