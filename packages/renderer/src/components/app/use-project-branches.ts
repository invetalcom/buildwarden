import { useLatestRef } from "../../lib/use-latest-ref";
import {
  GIT_PROJECT_NOT_ON_NAMED_BRANCH_MESSAGE,
  isDetachedHeadProjectErrorMessage,
  type DesktopApi,
  type ProjectSnapshot,
} from "@buildwarden/shared";
import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { reportRendererError } from "../../lib/report-renderer-error";
import { pickProjectBranch } from "./app-model";

interface UseProjectBranchesInput {
  buildwarden: DesktopApi | undefined;
  selectedProject: ProjectSnapshot | null;
  setError: Dispatch<SetStateAction<string | null>>;
  /** Changing this value reloads branches for the current project. */
  refreshToken?: number;
  /** Defers Git branch subprocesses until needed (e.g. after startup settles or when a project view is active). */
  enabled?: boolean;
}

export type CurrentProjectBranchStatus = "not-applicable" | "loading" | "attached" | "detached" | "unavailable";

interface CurrentProjectBranchState {
  projectId: string | null;
  branch: string;
  status: CurrentProjectBranchStatus;
}

const readCurrentProjectBranch = async (buildwarden: DesktopApi, projectId: string): Promise<string | null> => {
  try {
    return await buildwarden.getProjectCurrentBranch(projectId);
  } catch (caught) {
    const message = caught instanceof Error ? caught.message : String(caught);
    if (isDetachedHeadProjectErrorMessage(message)) {
      return null;
    }
    throw caught;
  }
};

const errorMessage = (caught: unknown): string => caught instanceof Error ? caught.message : String(caught) || "Unexpected error";

export const useProjectBranches = ({ buildwarden, selectedProject, setError, refreshToken = 0, enabled = true }: UseProjectBranchesInput) => {
  const [availableRunBranches, setAvailableRunBranches] = useState<string[]>([]);
  const [currentProjectBranchState, setCurrentProjectBranchState] = useState<CurrentProjectBranchState>({
    projectId: null,
    branch: "",
    status: "not-applicable",
  });
  const [detachedCheckoutBranch, setDetachedCheckoutBranch] = useState("");
  const [projectCheckoutBusy, setProjectCheckoutBusy] = useState(false);
  const [runBaseBranch, setRunBaseBranch] = useState("");
  const selectedProjectId = selectedProject?.project.id ?? null;
  // Snapshot refreshes recreate the project object; depend on the fields that
  // matter so Git branch lookups rerun only when the project actually changes.
  const selectedProjectKind = selectedProject?.project.kind ?? null;
  const selectedProjectBaseBranch = selectedProject?.project.baseBranch ?? "";
  const selectedProjectIdRef = useLatestRef(selectedProjectId);
  const runBaseBranchProjectIdRef = useRef<string | null>(null);
  const branchLoadRequestRef = useRef(0);
  const currentProjectBranchMatchesSelection = currentProjectBranchState.projectId === selectedProjectId;
  const currentProjectBranch = currentProjectBranchMatchesSelection ? currentProjectBranchState.branch : "";
  let currentProjectBranchStatus: CurrentProjectBranchStatus = currentProjectBranchState.status;
  if (!currentProjectBranchMatchesSelection) {
    currentProjectBranchStatus = selectedProjectKind === "git" ? "loading" : "not-applicable";
  }

  const loadProjectBranches = useCallback(async () => {
    const requestId = ++branchLoadRequestRef.current;
    const requestedProjectId = selectedProjectId;
    const isLatestRequest = () =>
      requestId === branchLoadRequestRef.current && requestedProjectId === selectedProjectIdRef.current;

    if (!buildwarden || !selectedProjectId) {
      setAvailableRunBranches([]);
      setRunBaseBranch("");
      runBaseBranchProjectIdRef.current = null;
      setCurrentProjectBranchState({ projectId: null, branch: "", status: "not-applicable" });
      setDetachedCheckoutBranch("");
      return;
    }
    if (selectedProjectKind === "folder") {
      setAvailableRunBranches([]);
      setRunBaseBranch("");
      runBaseBranchProjectIdRef.current = selectedProjectId;
      setCurrentProjectBranchState({ projectId: selectedProjectId, branch: "", status: "not-applicable" });
      setDetachedCheckoutBranch("");
      setError((previous) => (previous && isDetachedHeadProjectErrorMessage(previous) ? null : previous));
      return;
    }

    const projectId = selectedProjectId;
    const baseBranch = selectedProjectBaseBranch;
    setCurrentProjectBranchState((current) =>
      current.projectId === projectId
        ? { ...current, status: "loading" }
        : { projectId, branch: "", status: "loading" },
    );
    const selectRunBaseBranch = (branches: string[]) => {
      setRunBaseBranch((current) => {
        const previous = runBaseBranchProjectIdRef.current === projectId ? current : undefined;
        runBaseBranchProjectIdRef.current = projectId;
        return pickProjectBranch(branches, baseBranch, previous);
      });
    };
    const applyDetachedHeadState = (branches: string[]) => {
      setAvailableRunBranches(branches);
      selectRunBaseBranch(branches);
      setCurrentProjectBranchState({ projectId, branch: "", status: "detached" });
      setError(GIT_PROJECT_NOT_ON_NAMED_BRANCH_MESSAGE);
      setDetachedCheckoutBranch(pickProjectBranch(branches, baseBranch));
    };

    try {
      const [branches, currentBranch] = await Promise.all([
        buildwarden.getProjectBranches(projectId),
        readCurrentProjectBranch(buildwarden, projectId),
      ]);
      if (!isLatestRequest()) {
        return;
      }
      const nextBranches = branches.length > 0 ? branches : [baseBranch];
      if (!currentBranch) {
        applyDetachedHeadState(nextBranches);
        return;
      }
      setDetachedCheckoutBranch("");
      setCurrentProjectBranchState({ projectId, branch: currentBranch, status: "attached" });
      setAvailableRunBranches(nextBranches);
      selectRunBaseBranch(nextBranches);
      setError((previous) => (previous && isDetachedHeadProjectErrorMessage(previous) ? null : previous));
    } catch (caught) {
      if (!isLatestRequest()) {
        return;
      }
      reportRendererError("renderer.project-branches.load", caught, { projectId });
      setDetachedCheckoutBranch("");
      setAvailableRunBranches([baseBranch]);
      setRunBaseBranch(baseBranch);
      runBaseBranchProjectIdRef.current = projectId;
      setCurrentProjectBranchState({ projectId, branch: "", status: "unavailable" });
      setError(errorMessage(caught));
    }
  }, [buildwarden, selectedProjectBaseBranch, selectedProjectId, selectedProjectIdRef, selectedProjectKind, setError]);

  useEffect(() => {
    if (!enabled) return;
    void loadProjectBranches();
  }, [enabled, loadProjectBranches, refreshToken]);

  const submitCheckoutDetachedProjectBranch = useCallback(async () => {
    if (!buildwarden || !selectedProjectId || !detachedCheckoutBranch.trim()) {
      return;
    }
    setProjectCheckoutBusy(true);
    try {
      await buildwarden.checkoutProjectBranch(selectedProjectId, detachedCheckoutBranch.trim());
      await loadProjectBranches();
    } catch (caught) {
      reportRendererError("renderer.project-branch.checkout", caught, {
        projectId: selectedProjectId,
        branchName: detachedCheckoutBranch.trim(),
      });
      setError(caught instanceof Error ? caught.message : "Checkout failed");
    } finally {
      setProjectCheckoutBusy(false);
    }
  }, [buildwarden, detachedCheckoutBranch, loadProjectBranches, selectedProjectId, setError]);

  return {
    availableRunBranches,
    currentProjectBranch,
    currentProjectBranchStatus,
    detachedCheckoutBranch,
    loadProjectBranches,
    projectCheckoutBusy,
    runBaseBranch,
    setDetachedCheckoutBranch,
    setRunBaseBranch,
    submitCheckoutDetachedProjectBranch,
  };
};
