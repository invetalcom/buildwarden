import type { RunDetail } from "@buildwarden/shared";

export type RunWorkspaceChangeState = "unknown" | "clean" | "dirty";

/**
 * Whether a loaded patch has changes. A patch too large to show arrives with files left out, and
 * can then be empty although the workspace changed; reviews and commits still read the full patch.
 */
export const loadedDiffHasChanges = (runDetail: Pick<RunDetail, "diff" | "diffOmittedFiles">): boolean =>
  Boolean(runDetail.diff.trim()) || Boolean(runDetail.diffOmittedFiles?.length);

export const resolveRunWorkspaceChangeState = (
  runDetail: Pick<RunDetail, "diff" | "diffOmittedFiles" | "diffLoaded" | "diffSummary" | "diffSummaryPending"> | null,
): RunWorkspaceChangeState => {
  if (!runDetail || runDetail.diffSummaryPending === true) return "unknown";
  if (runDetail.diffSummary) return runDetail.diffSummary.totalFiles > 0 ? "dirty" : "clean";
  if (runDetail.diffLoaded === true) return loadedDiffHasChanges(runDetail) ? "dirty" : "clean";
  return "unknown";
};

export const deriveRunChangeActionAvailability = ({
  changeState,
  hasCommit,
  canManageChanges,
}: Readonly<{
  changeState: RunWorkspaceChangeState;
  hasCommit: boolean;
  canManageChanges: boolean;
}>) => ({
  canCommit: canManageChanges && changeState === "dirty",
  canPublishRequest: canManageChanges && (changeState === "dirty" || (changeState === "clean" && hasCommit)),
  canPublishBranch: canManageChanges && changeState === "clean" && hasCommit,
  canCreateLocalBranch: canManageChanges && changeState !== "unknown" && (changeState === "dirty" || hasCommit),
});
