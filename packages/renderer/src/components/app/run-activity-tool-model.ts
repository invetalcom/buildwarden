import { looksLikeGitDiff } from "./git-diff-detect";
import { describeActivityDetail, describeToolTarget, type RunActivityRun, type SingleActivityEntry } from "./run-activity-model";
const TOOL_BATCH_MERGE_BY_PATH = new Set(["read_file"]);
const FILE_LINK_TOOL_NAMES = new Set(["read_file", "write_file", "edit_file", "delete_file", "list_files", "search_repo"]);

// Exported for focused renderer behavior tests.
export const isOpenableToolPath = (toolName: string, path: string | null | undefined): boolean =>
  FILE_LINK_TOOL_NAMES.has(toolName) && Boolean(path?.trim());

export type ToolBatchSummarizedRow = {
  toolName: string;
  detail: string | null;
  toolCallId?: string | null;
  command?: string | null;
  paths?: string[];
  count: number;
  failed: boolean;
  shellStreaming?: boolean;
  preview: string | null;
  writeFileDiff: string | null;
  createdAt: string;
  images?: unknown;
  displayTitle?: string;
  durationMs?: number;
  /** The output in `preview` is a head-and-tail preview of this step; `withFullOutput` rebuilds it from the full text. */
  omittedOutput?: { stepId: string; omittedChars: number; withFullOutput: (fullContent: string) => string | null };
};

export const canCancelToolBatchShell = (
  item: ToolBatchSummarizedRow,
  run: RunActivityRun,
  readOnly: boolean,
  onCancelRunShell: ((run: RunActivityRun, toolCallId: string) => void) | undefined,
) =>
  !readOnly &&
  item.toolName === "run_shell" &&
  item.shellStreaming === true &&
  typeof item.toolCallId === "string" &&
  ["queued", "preparing", "running"].includes(run.status) &&
  Boolean(onCancelRunShell);

export const summarizeToolBatchItems = (
  items: Extract<SingleActivityEntry, { kind: "tool" }>[],
): ToolBatchSummarizedRow[] =>
  items.reduce<ToolBatchSummarizedRow[]>((rows, item) => {
    const callMetadata = item.callMetadata ?? {};
    const resultMetadata = item.resultMetadata ?? {};
    // A file-change call can begin as write_file and resolve as delete_file
    // after Codex compares the before/after snapshots. Prefer the result name.
    const toolName = String(resultMetadata.toolName ?? callMetadata.toolName ?? "tool");
    const displayTitle = firstMetadataString(resultMetadata.toolDisplayTitle, callMetadata.toolDisplayTitle) ?? undefined;
    const rawDetail = callMetadata.isMcpTool || resultMetadata.isMcpTool
      ? describeToolTarget(callMetadata, resultMetadata)
      : describeActivityDetail(resultMetadata) ?? describeActivityDetail(callMetadata);
    const detail = rawDetail === displayTitle ? null : rawDetail;
    const failed = resultMetadata.ok === false;
    const shellStreaming = resultMetadata.shellStreaming === true || !item.resultStep;
    const toolCallId = firstMetadataString(resultMetadata.callId, callMetadata.callId);
    const command = firstMetadataString(resultMetadata.command, callMetadata.command);
    const preview = summarizeToolPreview(toolName, failed, item);
    const resultStep = item.resultStep;
    const omittedOutput = preview && resultStep?.contentOmittedChars
      ? {
          stepId: resultStep.id,
          omittedChars: resultStep.contentOmittedChars,
          withFullOutput: (fullContent: string) =>
            summarizeToolPreview(toolName, failed, { ...item, resultStep: { ...resultStep, content: fullContent } }),
        }
      : undefined;
    const writeFileDiff =
      !failed &&
      (toolName === "write_file" || toolName === "delete_file") &&
      typeof resultMetadata.writeFileUnifiedDiff === "string"
        ? resultMetadata.writeFileUnifiedDiff
        : null;
    const createdAt = (item.resultStep ?? item.callStep)?.createdAt ?? new Date().toISOString();
    const previousRow = rows[rows.length - 1];
    const pathKey = detail?.trim() ?? "";
    const canMergeSamePath =
      !callMetadata.isMcpTool && !resultMetadata.isMcpTool &&
      toolName !== "write_file" &&
      toolName !== "delete_file" &&
      toolName !== "run_shell" &&
      previousRow &&
      previousRow.toolName === toolName &&
      previousRow.detail === detail &&
      previousRow.failed === failed &&
      !previousRow.paths?.length;
    const canMergeReadFileRun =
      TOOL_BATCH_MERGE_BY_PATH.has(toolName) &&
      pathKey.length > 0 &&
      previousRow &&
      previousRow.toolName === toolName &&
      previousRow.failed === failed;

    if (canMergeSamePath || canMergeReadFileRun) {
      if (canMergeReadFileRun) {
        const existingPaths = previousRow.paths ?? (previousRow.detail ? [previousRow.detail] : []);
        previousRow.paths = [...existingPaths, pathKey];
        previousRow.detail = null;
      }
      previousRow.count += 1;
      previousRow.createdAt = createdAt;
      previousRow.toolCallId = toolCallId ?? previousRow.toolCallId;
      previousRow.command = command ?? previousRow.command;
      previousRow.shellStreaming = shellStreaming || previousRow.shellStreaming;
      if (preview) {
        previousRow.preview = preview;
        previousRow.omittedOutput = omittedOutput;
      }
      previousRow.writeFileDiff = writeFileDiff ?? previousRow.writeFileDiff;
      return rows;
    }

    rows.push({
      toolName,
      displayTitle,
      durationMs: typeof resultMetadata.durationMs === "number" ? resultMetadata.durationMs : undefined,
      images: resultMetadata.toolResultImages,
      detail: pathKey ? detail : null,
      toolCallId,
      count: 1,
      failed,
      command,
      shellStreaming,
      preview,
      writeFileDiff,
      createdAt,
      ...(omittedOutput ? { omittedOutput } : {}),
    });
    return rows;
  }, []);

export const APPROVAL_DECISION_LABELS: Record<string, string> = {
  deny: "Denied",
  "allow-for-run": "Allowed for run",
  "allow-always": "Always allowed",
  "allow-once": "Allowed once",
};

export const firstMetadataString = (...candidates: unknown[]): string | null => {
  for (const candidate of candidates) {
    if (typeof candidate === "string") {
      return candidate;
    }
  }
  return null;
};



const summarizeToolPreview = (
  toolName: string,
  failed: boolean,
  item: Extract<SingleActivityEntry, { kind: "tool" }>,
): string | null => {
  if (item.callMetadata?.isMcpTool || item.resultMetadata?.isMcpTool) {
    const args = item.callMetadata?.arguments ?? item.resultMetadata?.arguments;
    return [args ? `Input\n${JSON.stringify(args, null, 2)}` : item.callStep?.content, item.resultStep ? `Output\n${item.resultStep.content}` : "Running…"].filter(Boolean).join("\n\n");
  }
  if (failed) {
    return item.resultStep?.content ?? item.callStep?.content ?? null;
  }
  if (toolName === "run_shell") {
    return (item.resultStep?.content ?? "").trim() || null;
  }
  if (item.resultStep?.content && looksLikeGitDiff(item.resultStep.content)) {
    return item.resultStep.content;
  }
  return null;
};

